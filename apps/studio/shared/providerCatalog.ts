import { usesNuextractProtocol, type ProviderDescriptor, type ProviderKind } from './modelConfig.contract.js'

/** Public metadata only. CLI access and credential policies belong to the respective host. */
export const providerDescriptors = {
  ollama: {
    kind: 'ollama',
    label: 'Ollama',
    transport: 'http',
    defaultBaseUrl: 'http://127.0.0.1:11434',
    authentication: 'optional',
    supportsNuextract: false,
  },
  openai: {
    kind: 'openai',
    label: 'OpenAI',
    transport: 'http',
    defaultBaseUrl: 'https://api.openai.com/v1',
    authentication: 'managed',
    supportsNuextract: false,
  },
  anthropic: {
    kind: 'anthropic',
    label: 'Anthropic',
    transport: 'http',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    authentication: 'managed',
    supportsNuextract: false,
  },
  google: {
    kind: 'google',
    label: 'Google',
    transport: 'http',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    authentication: 'managed',
    supportsNuextract: false,
  },
  'codex-cli': {
    kind: 'codex-cli',
    label: 'Codex CLI',
    transport: 'cli',
    defaultBaseUrl: null,
    authentication: 'external',
    supportsNuextract: false,
  },
  'claude-code': {
    kind: 'claude-code',
    label: 'Claude Code',
    transport: 'cli',
    defaultBaseUrl: null,
    authentication: 'external',
    supportsNuextract: false,
  },
  'openai-compatible': {
    kind: 'openai-compatible',
    label: 'OpenAI-compatible',
    transport: 'http',
    defaultBaseUrl: null,
    authentication: 'optional',
    supportsNuextract: false,
  },
  vllm: {
    kind: 'vllm',
    label: 'vLLM',
    transport: 'http',
    defaultBaseUrl: null,
    authentication: 'optional',
    supportsNuextract: true,
  },
} as const satisfies { [K in ProviderKind]: ProviderDescriptor & { kind: K } }

export const VLLM_RECOVERY_NOTICE = 'If vLLM repeats only whitespace, FREE can retry once. Both calls may incur charges.'

/** A template extractor cannot choose evidence or arbitrate between candidates. */
export function supportsReasoning(provider: ProviderKind, modelId: string): boolean {
  return !usesNuextractProtocol(providerDescriptors[provider], modelId)
}

// Both PDF roles need the same instruction protocol as Reasoning.
export const supportsPageInstructions = supportsReasoning

export const PROVIDERS: readonly ProviderDescriptor[] = Object.values(providerDescriptors)
export const PROVIDER_LABELS: Record<ProviderKind, string> = Object.fromEntries(
  PROVIDERS.map(p => [p.kind, p.label]),
) as Record<ProviderKind, string>

export const CLAUDE_STATIC_MODELS = ['fable', 'opus', 'sonnet', 'haiku'] as const

type CatalogEntry = typeof providerDescriptors[ProviderKind]
export type HttpProviderKind = Extract<CatalogEntry, { transport: 'http' }>['kind']

export function isCliProvider(provider: ProviderKind): provider is Exclude<ProviderKind, HttpProviderKind> {
  return providerDescriptors[provider]?.transport === 'cli'
}
