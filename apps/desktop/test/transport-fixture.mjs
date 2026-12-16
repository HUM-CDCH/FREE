import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const mode = process.argv[2]
const emit = (message) => process.stdout.write(JSON.stringify(message) + '\n')
const note = (method, params) => emit({ method, params: { threadId: 't', turnId: 'u', ...params } })
const output = { title: 'Atlante' }
if (process.env.OPENAI_API_KEY || process.env.KEI_EXTRACT_URL || process.env.FREE_EXAMPLE_PASSWORD) process.exit(8)
if (mode === 'check-direct-args') {
  const tail = process.argv.slice(3)
  const hasKeyringFlag = tail.some((arg, i) => arg === '-c' && tail[i + 1] === 'cli_auth_credentials_store="keyring"')
  if (tail.includes('app-server') || tail.includes('--stdio') || !hasKeyringFlag) process.exit(10)
}
if (mode === 'check-cli-args') {
  const tail = process.argv.slice(3)
  const hasKeyringFlag = tail.some((arg, i) => arg === '-c' && tail[i + 1] === 'cli_auth_credentials_store="keyring"')
  if (tail[0] !== 'app-server' || tail[1] !== '--stdio' || !hasKeyringFlag) process.exit(11)
}
if (mode?.startsWith('check-codex-home:')) {
  writeFileSync(mode.slice('check-codex-home:'.length), process.env.CODEX_HOME ?? '<unset>')
}
let seenInitialize = false
let seenInitialized = false
let seenAccount = false
let pageCount = 0
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params: p } = JSON.parse(line)
  const reply = (result) => emit({ id, result })
  if (method === 'initialize') {
    seenInitialize = true
    if (mode === 'wait') continue
    if (mode === 'catalog-paginated') emit({ method: 'account/updated', params: { status: 'checking' } })
    reply({ userAgent: 'test' })
  } else if (method === 'initialized') {
    seenInitialized = true
  } else if (method === 'config/read')
    reply({
      config: {
        model_provider: 'openai',
        cli_auth_credentials_store: mode === 'wrong-store' ? 'file' : 'keyring',
        mcp_servers: { example: {} },
        ...(mode === 'wrong-host' ? { openai_base_url: 'https://example.invalid' } : {}),
      },
    })
  else if (method === 'account/read') {
    seenAccount = true
    if (mode === 'logged-out' || mode === 'unauth') reply({ account: null })
    else if (mode === 'non-chatgpt') reply({ account: { type: 'apiKey' } })
    else if (mode === 'unauth-error') emit({ id, error: { code: -32000, message: 'unauthorized', codexErrorInfo: 'unauthorized' } })
    else if (mode === 'account-error') emit({ id, error: { code: -32000, message: 'account read failed' } })
    else reply({ account: { type: 'chatgpt' } })
  } else if (method === 'model/list') {
    if (!seenInitialize || !seenInitialized || !seenAccount) process.exit(7)
    if (p?.includeHidden !== false || p?.limit !== 100) process.exit(6)
    pageCount += 1
    if (mode === 'catalog-paginated') {
      if (p.cursor === null) {
        emit({ method: 'codex/progress', params: { page: 1 } })
        reply({
          data: [
            {
              id: 'gpt-5.4',
              model: 'gpt-5.4',
              displayName: '  GPT-5.4  ',
              isDefault: true,
              hidden: false,
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }],
            },
            {
              id: 'gpt-hidden',
              model: 'gpt-hidden',
              displayName: 'Hidden Model',
              hidden: true,
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
            },
            {
              id: 'gpt-high-only',
              model: 'gpt-high-only',
              displayName: 'High Effort Only',
              supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
            },
            {
              id: 'bad/slash',
              model: 'bad/slash',
              displayName: 'Slash Invalid',
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
            },
            {
              id: 'bad space',
              displayName: 'Space Invalid',
            },
            {
              id: '.dot-model',
              displayName: 'Leading Dot',
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
            },
            {
              id: ':colon-model',
              displayName: 'Leading Colon',
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
            },
            {
              id: '-dash-model',
              displayName: 'Leading Dash',
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
            },
            {
              id: 'x'.repeat(123),
              displayName: 'Too Long',
            },
          ],
          nextCursor: 'page-2',
        })
      } else if (p.cursor === 'page-2') {
        emit({ method: 'account/rateLimits/updated', params: {} })
        reply({
          data: [
            {
              id: 'gpt-5.4',
              model: 'gpt-5.4',
              displayName: 'Duplicate GPT-5.4',
              isDefault: false,
            },
            {
              id: 'o4-mini',
              name: 'O4 Mini',
              isDefault: false,
            },
            {
              id: 'codex-plain',
              supportedReasoningEfforts: 'not-an-array',
            },
            {
              id: 'gpt-empty-efforts',
              displayName: '   ',
              supportedReasoningEfforts: [],
            },
          ],
          nextCursor: null,
        })
      } else {
        process.exit(9)
      }
    } else if (mode === 'catalog-empty') {
      reply({ data: [], nextCursor: null })
    } else if (mode === 'cursor-loop') {
      if (p.cursor === null) reply({ data: [{ id: 'm1' }], nextCursor: 'loop' })
      else reply({ data: [{ id: 'm2' }], nextCursor: 'loop' })
    } else if (mode === 'page-limit') {
      reply({ data: [{ id: 'm1' }], nextCursor: 'cursor-' + pageCount })
    } else if (mode === 'catalog-malformed') {
      process.stdout.write('{not-json\n')
    } else if (mode === 'catalog-server-request') {
      emit({ id: 99, method: 'item/tool/call', params: {} })
    } else if (mode === 'catalog-unauth-midstream') {
      emit({ id, error: { code: -32000, message: 'unauthorized', data: { codexErrorInfo: 'unauthorized' } } })
    } else if (mode === 'catalog-bad-data') {
      reply({ data: 'not-an-array', nextCursor: null })
    } else if (mode === 'catalog-eof') {
      process.exit(0)
    } else {
      reply({ data: [], nextCursor: null })
    }
  } else if (method === 'thread/start') {
    if (
      !p.ephemeral ||
      p.approvalPolicy !== 'never' ||
      p.sandbox !== 'read-only' ||
      p.modelProvider !== 'openai' ||
      p.model !== 'requested'
    )
      process.exit(4)
    reply({
      thread: { id: 't', ephemeral: true, modelProvider: 'openai' },
      model: mode === 'wrong' ? 'other' : p.model,
      modelProvider: 'openai',
      approvalPolicy: 'never',
      sandbox: { type: 'readOnly', networkAccess: false },
      instructionSources: [],
    })
  } else if (method === 'turn/start') {
    if (!p.outputSchema || !JSON.stringify(p.input).includes('Atlante')) process.exit(5)
    output.check = p.outputSchema.properties.check?.enum?.[0]
    reply({ turn: { id: 'u' } })
    if (mode === 'action') note('item/started', { item: { type: 'commandExecution' } })
    if (mode === 'reroute') note('model/rerouted', {})
    if (mode === 'unexpected') emit({ id: 9, method: 'item/tool/call', params: {} })
    if (mode === 'compact') note('thread/compacted', {})
    if (mode === 'mcp') note('mcpServer/startupStatus/updated', { status: 'ready' })
    note('item/completed', { item: { type: 'agentMessage', text: JSON.stringify(output) } })
    note('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 107, outputTokens: 24 } } })
    note('turn/completed', { turn: { id: mode === 'other-turn' ? 'v' : 'u', status: 'completed' } })
  }
}
