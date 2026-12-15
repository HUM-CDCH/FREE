import { createInterface } from 'node:readline'
const mode = process.argv[2]
const emit = (message) => process.stdout.write(JSON.stringify(message) + '\n')
const note = (method, params) => emit({ method, params: { threadId: 't', turnId: 'u', ...params } })
const output = { title: 'Atlante' }
if (process.env.OPENAI_API_KEY || process.env.KEI_EXTRACT_URL || process.env.FREE_EXAMPLE_PASSWORD) process.exit(8)
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params: p } = JSON.parse(line)
  const reply = (result) => emit({ id, result })
  if (method === 'initialize') {
    if (mode === 'wait') continue
    reply({ userAgent: 'test' })
  } else if (method === 'config/read')
    reply({
      config: {
        model_provider: 'openai',
        mcp_servers: { example: {} },
        ...(mode === 'wrong-host' ? { openai_base_url: 'https://example.invalid' } : {}),
      },
    })
  else if (method === 'account/read') reply({ account: mode === 'logged-out' ? null : { type: 'chatgpt' } })
  else if (method === 'thread/start') {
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
