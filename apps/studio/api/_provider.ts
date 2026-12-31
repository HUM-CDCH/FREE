import { execFile as execFileCallback, type ExecFileException } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { wrapLanguageModel, type LanguageModel } from 'ai'
import { createOllama } from 'ai-sdk-ollama'
import { claudeCode } from 'ai-sdk-provider-claude-code'
import { createCodexAppServer, type CodexAppServerProvider } from 'ai-sdk-provider-codex-cli'
import type {
  DeploymentModels,
  ModelConfig,
  ModelConnection,
  ProbeResult,
  ProviderDescriptor,
  ProviderKind,
} from '../shared/modelConfig.contract.js'
import { chatRecipients, selectedRoute, usesNuextractProtocol } from '../shared/modelConfig.contract.js'
import {
  connectedCatalog,
  discoverHttpModels,
  observation,
  PROBE_TIMEOUT_MS,
  type DiscoveryObservation,
} from '../shared/providerDiscovery.js'
import { withThinkingOff } from '../shared/providerTransport.js'
import { CLAUDE_STATIC_MODELS, isCliProvider, providerDescriptors } from '../shared/providerCatalog.js'
import { currentDevelopmentProviders } from '../server/developmentProviders.js'
import { deploymentModels } from './_deployment_models.js'
import { ApiError } from './_http.js'
import { requireModelKey, studioProcess, withStepCancellation, type ModelKeyCache } from './_model_keys.js'

export { PROVIDERS } from '../shared/providerCatalog.js'
export { appendProviderResource, readBoundedBody, THINKING_OFF, withThinkingOff } from '../shared/providerTransport.js'

function refuseTruncation(init: RequestInit | undefined): { body?: string } {
  if (typeof init?.body !== 'string') return {}
  return { body: JSON.stringify({ ...JSON.parse(init.body), truncate: false }) }
}

/** Internal adapter capability; routes always select output formatting automatically. */
export type JsonOutputCapability = 'prompt' | 'schema' | 'native'
type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>
type CodexModel = { id: string; displayName?: string; name?: string | null; hidden?: boolean }

export type ProviderProbeDependencies = {
  fetch?: Fetch
  codexListModels?: (signal: AbortSignal) => Promise<readonly CodexModel[]>
  claudeStatus?: (signal: AbortSignal) => Promise<void>
  now?: () => Date
  timeoutMs?: number
}

type DiscoveryContext = Required<Pick<ProviderProbeDependencies, 'fetch' | 'codexListModels' | 'claudeStatus'>> & {
  signal: AbortSignal
}
export type ModelFactory = (connection: ModelConnection, modelId: string, credential: string | null) => LanguageModel

type ProviderEntry = ProviderDescriptor & {
  temperatureSupported: boolean
  discover(connection: ModelConnection, credential: string | null, context: DiscoveryContext): Promise<DiscoveryObservation>
  createModel: ModelFactory
}
export type ProviderTable = { [K in ProviderKind]: ProviderEntry & { kind: K } }

const execFile = promisify(execFileCallback)

function isolatedCodexWorkingDirectory(): string {
  try {
    return mkdtempSync(join(tmpdir(), 'free-codex-sandbox-'))
  } catch (cause) {
    throw new ApiError(500, 'unexpected_failure', 'Could not initialize the Codex CLI provider.', { cause })
  }
}

/**
 * The pinned native binary, resolved like @openai/codex's own launcher. Spawning it
 * directly avoids Node refusing to spawn codex.CMD on Windows (EINVAL) and lets
 * SIGTERM reach the server process instead of an orphaning wrapper.
 */
function nativeCodexExecutable(): string {
  const launcher = createRequire(import.meta.url).resolve('@openai/codex/bin/codex.js')
  const platformPackage = createRequire(launcher).resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`)
  const systems: Record<string, string> = { win32: 'pc-windows-msvc', darwin: 'apple-darwin' }
  const target = `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-${systems[process.platform] ?? 'unknown-linux-musl'}`
  return join(dirname(platformPackage), 'vendor', target, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex')
}

export function createRestrictedCodexProvider(
  cwd: string,
  factory: typeof createCodexAppServer = createCodexAppServer,
): CodexAppServerProvider {
  return factory({
    defaultSettings: {
      approvalPolicy: 'never',
      codexPath: nativeCodexExecutable(),
      cwd,
      effort: 'none',
      sandboxPolicy: 'read-only',
      connectionTimeoutMs: PROBE_TIMEOUT_MS,
      requestTimeoutMs: PROBE_TIMEOUT_MS,
      idleTimeoutMs: 60_000,
      minCodexVersion: '0.144.0',
      logger: false,
      configOverrides: {
        mcp_servers: {},
        'tools.web_search': false,
        'features.apps': false,
        'features.browser_use': false,
        'features.code_mode_host': false,
        'features.computer_use': false,
        // Newer CLIs save this as a table, which the pinned CLI cannot parse; force the boolean.
        'features.context_management': false,
        'features.image_generation': false,
        'features.multi_agent': false,
        'features.shell_snapshot': false,
        'features.shell_tool': false,
        'features.tool_suggest': false,
        'features.unified_exec': false,
      },
    },
  })
}

// The app server owns a process and intentionally survives requests. Models are not cached.
// Bind this SSR generation to the host that loaded it, including after a
// reload. A late workflow must not reopen a provider on a stopped host.
const developmentProviders = currentDevelopmentProviders()
let codexAppServer: CodexAppServerProvider | null = null
let codexSandboxDirectory: string | null = null
function codexProvider(): CodexAppServerProvider {
  if (developmentProviders?.stopping)
    throw new ApiError(503, 'unexpected_failure', 'The development server is shutting down.')
  if (codexAppServer) return codexAppServer
  const workingDirectory = isolatedCodexWorkingDirectory()
  try {
    codexAppServer = createRestrictedCodexProvider(workingDirectory)
    codexSandboxDirectory = workingDirectory
    developmentProviders?.active.add(providerRuntime)
  } catch (cause) {
    try {
      rmSync(workingDirectory, { recursive: true, force: true })
    } catch {
      // Preserve the provider initialization failure.
    }
    throw cause
  }
  return codexAppServer
}

export async function closeProviderRuntime(): Promise<void> {
  developmentProviders?.active.delete(providerRuntime)
  const provider = codexAppServer
  const workingDirectory = codexSandboxDirectory
  codexAppServer = null
  codexSandboxDirectory = null
  try {
    await provider?.close()
  } finally {
    if (workingDirectory) await removeSandboxDirectory(workingDirectory)
  }
}

/** close() only signals the server; Windows keeps its cwd locked until the process exits. */
async function removeSandboxDirectory(directory: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      rmSync(directory, { recursive: true, force: true })
      return
    } catch (error) {
      if (attempt === 19) console.warn('Could not remove the Codex sandbox directory.', directory, error)
      else await sleep(250)
    }
  }
}

export const providerRuntime = { close: closeProviderRuntime }

async function productionCodexListModels(): Promise<readonly CodexModel[]> {
  return (await codexProvider().listModels()).models
}

async function productionClaudeStatus(signal: AbortSignal): Promise<void> {
  await execFile('claude', ['auth', 'status'], { signal })
}


/** One response of a model list: its models, and the query parameters that request the next page, if there is one. */
async function discoverHttp(
  connection: ModelConnection,
  credential: string | null,
  context: DiscoveryContext,
): Promise<DiscoveryObservation> {
  if (isCliProvider(connection.provider) || !connection.baseUrl) {
    return observation('discovery_failed', 'The connection configuration is invalid.')
  }
  return discoverHttpModels(connection.provider, connection.baseUrl, credential, context)
}

async function discoverCodex(
  _connection: ModelConnection,
  _credential: string | null,
  context: DiscoveryContext,
): Promise<DiscoveryObservation> {
  try {
    const models = await context.codexListModels(context.signal)
    return connectedCatalog(
      models.filter((model) => model.hidden !== true).map((model) => ({
        id: model.id,
        label: model.displayName || model.name || model.id,
      })),
    )
  } catch (error) {
    if (context.signal.aborted) throw error
    return cliObservation(error)
  }
}

async function discoverClaude(
  _connection: ModelConnection,
  _credential: string | null,
  context: DiscoveryContext,
): Promise<DiscoveryObservation> {
  try {
    await context.claudeStatus(context.signal)
    return connectedCatalog(CLAUDE_STATIC_MODELS.map((id) => ({ id, label: id })))
  } catch (error) {
    if (context.signal.aborted) throw error
    return cliObservation(error)
  }
}

function cliObservation(error: unknown): DiscoveryObservation {
  const data = typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : {}
  const code = data.code
  if (code === 'ENOENT') return observation('not_installed', 'The provider CLI is not installed.')
  const status = data.statusCode ?? data.exitCode
  const exception = error as ExecFileException
  const diagnostic = `${error instanceof Error ? error.message : ''} ${typeof exception.stderr === 'string' ? exception.stderr : ''}`
  if (status === 401 || /\b(auth(?:entication)?|unauthori[sz]ed|login|sign in)\b/i.test(diagnostic)) {
    return observation('authentication_failed', 'The provider CLI is not authenticated.')
  }
  return observation('discovery_failed', 'The provider CLI could not list models.')
}

export const providerTable = {
  ollama: {
    // The SDK appends api/chat; FREE appends api/tags at its own call site.
    ...providerDescriptors.ollama,
    temperatureSupported: true,
    discover: discoverHttp,
    createModel: (connection, modelId, credential) => {
      // ai-sdk-ollama does not forward call abort signals to client.chat.
      // Scope the HTTP signal to this call so cancellation also stops Ollama.
      // FREE validates output; the adapter must not regenerate or invent fallback values.
      // Without a key, ollama-js adds `OLLAMA_API_KEY` from the environment for ollama.com: drop it, so a keyless
      // connection is anonymous and nobody spends the operator's key.
      const headers = (init: RequestInit | undefined) => {
        if (credential) return {}
        const anonymous = new Headers(init?.headers)
        anonymous.delete('authorization')
        return { headers: anonymous }
      }
      const create = (signal?: AbortSignal) => createOllama({
        baseURL: connection.baseUrl!,
        ...(credential ? { apiKey: credential } : {}),
        // `truncate: false`: Ollama answers a prompt longer than its context with an error instead of silently
        // cutting it (the adapter has no such option), so a model call never claims text it did not read.
        fetch: (input, init) => fetch(input, { ...init, ...headers(init), ...refuseTruncation(init), ...(signal ? {
          signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        } : {}) }),
      })(modelId, { reliableObjectGeneration: false })
      return wrapLanguageModel({
        model: create(),
        middleware: {
          specificationVersion: 'v4',
          wrapGenerate: ({ params }) => create(params.abortSignal).doGenerate(params),
          wrapStream: ({ params }) => create(params.abortSignal).doStream(params),
        },
      })
    },
  },
  openai: {
    ...providerDescriptors.openai,
    temperatureSupported: true,
    discover: discoverHttp,
    createModel: (connection, modelId, credential) =>
      createOpenAI({ baseURL: connection.baseUrl!, apiKey: credential! }).responses(modelId),
  },
  anthropic: {
    ...providerDescriptors.anthropic,
    temperatureSupported: true,
    discover: discoverHttp,
    createModel: (connection, modelId, credential) =>
      createAnthropic({ baseURL: connection.baseUrl!, apiKey: credential! })(modelId),
  },
  google: {
    ...providerDescriptors.google,
    temperatureSupported: true,
    discover: discoverHttp,
    createModel: (connection, modelId, credential) =>
      createGoogleGenerativeAI({ baseURL: connection.baseUrl!, apiKey: credential! })(modelId),
  },
  'codex-cli': {
    ...providerDescriptors['codex-cli'],
    temperatureSupported: false,
    discover: discoverCodex,
    createModel: (_connection, modelId) => codexProvider()(modelId),
  },
  'claude-code': {
    ...providerDescriptors['claude-code'],
    temperatureSupported: false,
    discover: discoverClaude,
    // `persistSession: false`: the CLI would otherwise keep each prompt and reply as a transcript under its own config
    // directory, outside Project deletion and artifact garbage collection. A Claude Code model resumes its previous
    // call's session, which was therefore never saved, so every call runs on a model of its own (`freshPerCall`).
    createModel: (_connection, modelId) =>
      freshPerCall(() => claudeCode(modelId, { tools: [], settingSources: [], persistSession: false })),
  },
  'openai-compatible': {
    ...providerDescriptors['openai-compatible'],
    temperatureSupported: true,
    discover: discoverHttp,
    createModel: (connection, modelId, credential) =>
      createOpenAICompatible({
        name: 'free-openai-compatible',
        baseURL: connection.baseUrl!,
        supportsStructuredOutputs: true,
        ...(credential ? { apiKey: credential } : {}),
      }).chatModel(modelId),
  },
  vllm: {
    // An OpenAI-compatible vLLM server. Thinking is off unless a call asks for
    // it: under greedy decoding Qwen3.x can reason until max_tokens and answer
    // nothing. vLLM passes chat_template_kwargs to the model's chat template.
    ...providerDescriptors.vllm,
    temperatureSupported: true,
    discover: discoverHttp,
    createModel: (connection, modelId, credential) =>
      createOpenAICompatible({
        name: 'free-vllm',
        baseURL: connection.baseUrl!,
        supportsStructuredOutputs: true,
        ...(credential ? { apiKey: credential } : {}),
        transformRequestBody: withThinkingOff,
      }).chatModel(modelId),
  },
} as const satisfies ProviderTable

/** A factory's result as the provider-model interface; the table's factories never return a global model ID. */
function providerModel(model: LanguageModel) {
  if (typeof model === 'string' || model.specificationVersion !== 'v4')
    throw new TypeError('A model factory returned no language model of the current specification.')
  return model
}

/**
 * A model whose every call runs on a new model from `create`, so no call carries state from another: a call never
 * resumes an earlier call's session. The base model supplies metadata only and is never called.
 */
export function freshPerCall(create: () => LanguageModel): LanguageModel {
  return wrapLanguageModel({
    model: providerModel(create()),
    middleware: {
      specificationVersion: 'v4',
      wrapGenerate: async ({ params }) => providerModel(create()).doGenerate(params),
      wrapStream: async ({ params }) => providerModel(create()).doStream(params),
    },
  })
}

/**
 * A route's model for a connection with `hasKey`: the key is read inside each provider attempt and the provider
 * client is built for that attempt alone, as the Ollama adapter already builds its client per call. A replayed step
 * whose call is checkpointed never reaches here, so it never needs a key. The base model supplies metadata only and
 * is never called, so an anonymous request cannot happen.
 */
export function keyedModel(
  createModel: ModelFactory,
  connection: ModelConnection,
  modelId: string,
  key: (signal: AbortSignal | undefined) => Promise<string>,
): LanguageModel {
  const attempt = async (signal: AbortSignal | undefined) => {
    const credential = await key(signal)
    signal?.throwIfAborted()
    return providerModel(createModel(connection, modelId, credential))
  }
  return wrapLanguageModel({
    model: providerModel(createModel(connection, modelId, null)),
    middleware: {
      specificationVersion: 'v4',
      wrapGenerate: async ({ params }) => (await attempt(params.abortSignal)).doGenerate(params),
      wrapStream: async ({ params }) => (await attempt(params.abortSignal)).doStream(params),
    },
  })
}

/**
 * A route's general model as every call uses it: the provider attempt runs with the step's cancel signal composed
 * into `abortSignal` (withStepCancellation), keyed or keyless — deployment vLLM and CLI connections never pass through
 * keyedModel — so a cancelled workflow stops the call about 1 s later. The keyed wrapper inside it waits for its key
 * with that same signal.
 */
export function stepCancellable(model: LanguageModel): LanguageModel {
  return wrapLanguageModel({
    model: providerModel(model),
    middleware: {
      specificationVersion: 'v4',
      transformParams: async ({ params }) => ({ ...params, abortSignal: withStepCancellation(params.abortSignal) }),
    },
  })
}

export async function probeConnection(
  connection: ModelConnection,
  credential: string | null,
  dependencies: ProviderProbeDependencies = {},
): Promise<ProbeResult> {
  const controller = new AbortController()
  const timeoutMs = dependencies.timeoutMs ?? PROBE_TIMEOUT_MS
  const timedOut = Symbol('timed out')
  let didTimeout = false
  const { promise: deadline, resolve: resolveDeadline } = Promise.withResolvers<typeof timedOut>()
  const timeout = setTimeout(() => {
    didTimeout = true
    resolveDeadline(timedOut)
    controller.abort()
  }, timeoutMs)
  const context: DiscoveryContext = {
    fetch: dependencies.fetch ?? fetch,
    codexListModels: dependencies.codexListModels ?? productionCodexListModels,
    claudeStatus: dependencies.claudeStatus ?? productionClaudeStatus,
    signal: controller.signal,
  }
  try {
    const pending = providerTable[connection.provider].discover(connection, credential, context)
    const result = await Promise.race([pending, deadline])
    if (result === timedOut) {
      return {
        checkedAt: (dependencies.now?.() ?? new Date()).toISOString(),
        status: 'timed_out',
        message: 'The provider check timed out.',
        catalog: [],
      }
    }
    return { checkedAt: (dependencies.now?.() ?? new Date()).toISOString(), ...result }
  } catch {
    if (didTimeout) {
      return {
        checkedAt: (dependencies.now?.() ?? new Date()).toISOString(),
        status: 'timed_out',
        message: 'The provider check timed out.',
        catalog: [],
      }
    }
    return {
      checkedAt: (dependencies.now?.() ?? new Date()).toISOString(),
      ...observation('discovery_failed', 'The provider could not list models.'),
    }
  } finally {
    clearTimeout(timeout)
  }
}

export type ModelOperation = 'schema-suggestion' | 'schema-edit'
/**
 * What actually ran, as the persisted result records it. Absent only for a
 * target a caller constructed itself instead of resolving from a route.
 */
export type ModelAttribution = { provider: ProviderKind; modelId: string }
export type GeneralExecutionTarget = {
  /** Automatic capability learning is scoped to the selected endpoint, model and route. */
  automaticOutputKey?: string
  profile: 'general'
  model: LanguageModel
  jsonOutput: JsonOutputCapability
  temperatureSupported: boolean
  attribution?: ModelAttribution
}
/** NuExtract on vLLM, driven by its chat template's own controls. */
export type NuExtractExecutionTarget = {
  profile: 'nuextract'
  modelId: string
  baseUrl: string
  /** The connection's key, read inside each attempt (waiting for a page to resend a missing one); `null`: anonymous. */
  key: (signal: AbortSignal | undefined) => Promise<string | null>
  temperatureSupported: boolean
  attribution?: ModelAttribution
}
export type ExecutionTarget = GeneralExecutionTarget | NuExtractExecutionTarget

export type RouteResolverDependencies = {
  /** Whose configuration and keys the call uses: the Project Context's owner. */
  researcherAccountId: string
  /** The configuration whose routes and connections the call may use: its caller's, never another account's. */
  readConfig: () => Promise<ModelConfig>
  /** The deployment's own model servers; read from the environment when omitted. */
  deployment?: DeploymentModels
  /** Studio's in-memory key cache; the process's own when omitted. */
  keys?: ModelKeyCache
  /** How long an attempt waits for a page to resend a missing key; `MODEL_KEY_WAIT_MS` when omitted. */
  keyWaitMs?: number
  modelFactories?: Partial<Record<ProviderKind, ModelFactory>>
}

/** The page's names for the routes, which a resolution error uses. */
const ROUTE_LABELS = { schemaSuggestion: 'Schema Suggestion', interaction: 'Assistant model' } as const

export async function resolveCapabilityRoute(
  operation: ModelOperation,
  options: { temperature?: number; expectedModels?: string } = {},
  dependencies: RouteResolverDependencies,
): Promise<ExecutionTarget> {
  const config = await dependencies.readConfig()
  const deployment = dependencies.deployment ?? deploymentModels()
  if (options.expectedModels !== undefined) {
    const live = createHash('sha256').update(chatRecipients(config, deployment).binding).digest('hex')
    if (live !== options.expectedModels) {
      throw new ApiError(409, 'model_changed', 'The chat or template destination changed. Refresh and check the models before sending again.')
    }
  }
  const routeKey = operation === 'schema-suggestion' ? 'schemaSuggestion' : 'interaction'
  // An unset Schema Suggestion route follows the Interaction Route; an unset Interaction Route runs on the
  // deployment's instruction model, when it serves one.
  const route = selectedRoute(config.routes, routeKey, deployment.defaultRoute)
  if (!route) {
    throw new ApiError(409, 'invalid_model_config', `No model is configured for the ${ROUTE_LABELS[routeKey]} route.`)
  }
  const connection = [...config.connections, ...deployment.connections].find(({ id }) => id === route.connectionId)
  if (!connection) {
    // Named after the route the researcher set: an unset Schema Suggestion route got it from the Assistant model.
    const supplier = routeKey === 'schemaSuggestion' && config.routes.schemaSuggestion === null ? 'interaction' : routeKey
    throw new ApiError(
      409,
      'invalid_model_config',
      `The ${ROUTE_LABELS[supplier]} route names a Model Connection that does not exist.`,
    )
  }
  const entry = providerTable[connection.provider]
  if (options.temperature !== undefined && !entry.temperatureSupported) {
    throw new ApiError(400, 'unsupported_temperature', `${entry.label} does not support an explicit temperature.`)
  }
  const keys = dependencies.keys ?? studioProcess.keys
  // A connection without `hasKey` calls its server anonymously and one with it never does (no fallback). The key is
  // read inside each provider attempt, so resolving a route never needs one and a replayed step never reads one.
  const key = (signal: AbortSignal | undefined) =>
    requireModelKey(keys, dependencies.researcherAccountId, connection, signal, dependencies.keyWaitMs)

  if (routeKey === 'schemaSuggestion' && usesNuextractProtocol(entry, route.modelId)) {
    if (connection.baseUrl === null) {
      throw new ApiError(409, 'invalid_model_config', 'The NuExtract protocol requires a vLLM Model Connection.')
    }
    return {
      profile: 'nuextract',
      modelId: route.modelId,
      baseUrl: connection.baseUrl,
      key: connection.hasKey ? key : async () => null,
      temperatureSupported: true,
      attribution: { provider: connection.provider, modelId: route.modelId },
    }
  }
  if (connection.baseUrl === null && entry.transport === 'http') {
    throw new ApiError(409, 'invalid_model_config', 'The selected Model Connection has no API base.')
  }
  const createModel = dependencies.modelFactories?.[connection.provider] ?? entry.createModel
  let model: LanguageModel
  try {
    model = stepCancellable(connection.hasKey ? keyedModel(createModel, connection, route.modelId, key) : createModel(connection, route.modelId, null))
  } catch (cause) {
    throw new ApiError(502, 'model_operation_failed', 'The selected provider could not be initialized.', { cause })
  }
  return {
    profile: 'general',
    model,
    jsonOutput: ['anthropic', 'claude-code', 'openai-compatible', 'vllm'].includes(connection.provider) ? 'schema' : 'native',
    automaticOutputKey: JSON.stringify([connection.id, connection.provider, connection.baseUrl, route.modelId, routeKey]),
    temperatureSupported: entry.temperatureSupported,
    attribution: { provider: connection.provider, modelId: route.modelId },
  }
}
