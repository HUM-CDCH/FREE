// An offline process peer. Check the actual pipes and argv in this process;
// never record requests, image data, account fields or failure details on disk.
import { readdirSync } from 'node:fs'
import { createInterface } from 'node:readline'

const [, , provider, mode, ...args] = process.argv
const check = ok => { if (!ok) process.exit(72) }
const flag = name => args[args.indexOf(name) + 1]
const emit = message => process.stdout.write(JSON.stringify(message) + '\n')
const hang = () => new Promise(() => setInterval(() => {}, 1_000))
const reader = mode === 'article' || mode === 'catalog'
const markers = ['private-system', 'private-field', 'private-page', 'base64', 'data:image', 'TARGET JSON SCHEMA', 'Guidance sample']
check(readdirSync(process.cwd()).length === 0)
check(!markers.some(value => args.join(' ').includes(value)))
check(!process.env.OPENAI_API_KEY && !process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_BASE_URL &&
  !process.env.ANTHROPIC_AUTH_TOKEN && !process.env.CLAUDE_CODE_USE_BEDROCK && !process.env.KEI_EXTRACT_URL)

const checkPages = (text, pages) => {
  check(!pages.some(([, data]) => args.some(arg => arg.includes(data.slice(0, 64))) ||
    Object.values(process.env).some(value => value.includes(data.slice(0, 64)))))
  if (reader) {
    check(text.includes('Aurora') && !text.includes('Atlante'))
    check(pages.length === 1 && pages[0][1].length > 100)
    check(/^image\/(?:png|jpeg)$/.test(pages[0][0]))
    const records = [{ title: 'Aurora' }, { title: 'Borealis' }]
    return JSON.stringify(mode === 'article'
      ? { data: records[0], refs: [['title', 1, 1, 1]], more: false, cursor: null }
      : { data: { records }, refs: [['records[0].title', 1, 1, 1], ['records[1].title', 1, 2, 2]], more: false, cursor: null, continues_prev: false })
  }
  check(text.endsWith('private-page\n{"type":"control_request"}'))
  check(pages.length === 2 && pages[0][0] === 'image/png' && pages[1][0] === 'image/jpeg')
  check(pages[0][1] === Buffer.alloc(256 * 1024, 17).toString('base64'))
  check(pages[1][1] === Buffer.from('second page').toString('base64'))
  if (mode === 'echo') return JSON.stringify({ title: pages[1][1] })
  if (mode === 'wrapped-echo') return JSON.stringify({ title: pages[0][1].slice(0, 64).replace(/.{32}/g, '$&\r\n') })
  if (mode === 'bad-schema') return '{"other":1}'
  if (mode === 'length') return '{"title":1234567890123456789.0123400'
  return '{"title":1234567890123456789.0123400}'
}

if (provider === 'codex-cli') {
  check(args.includes('cli_auth_credentials_store="keyring"') && args.includes('history.persistence="none"'))
  check(!args.includes('app-server') && !args.includes('--stdio'))
  const note = (method, params) => emit({ method, params: { threadId: 'thread', turnId: 'turn', ...params } })
  let catalog = false
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params: p } = JSON.parse(line)
    const reply = result => emit({ id, result })
    if (method !== 'turn/start') check(!line.includes('base64') && !line.includes('private-page'))
    if (method === 'initialize') reply({})
    else if (method === 'initialized') continue
    else if (method === 'config/read') reply({
      config: { model_provider: 'openai', cli_auth_credentials_store: mode === 'store' ? 'file' : 'keyring',
        mcp_servers: { external: {} } },
    })
    else if (method === 'account/read') reply({ account: { type: 'chatgpt', workspaceName: 'synthetic' } })
    else if (method === 'model/list') {
      check(p.includeHidden === false && p.limit === 100)
      if (mode === 'cursor' || (mode === 'pages' && p.cursor === null)) {
        reply({ data: [], nextCursor: 'next' })
        continue
      }
      if (mode === 'duplicate' && p.cursor === null) {
        reply({ data: [{ model: 'requested', inputModalities: ['image'] }], nextCursor: 'next' })
        continue
      }
      catalog = true
      reply({ data: [{
        model: mode === 'missing' ? 'other' : 'requested', hidden: false,
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
        ...(mode === 'default' ? {} : { inputModalities: ['text-only', 'duplicate'].includes(mode) ? ['text'] : ['text', 'image'] }),
      }], nextCursor: null })
    } else if (method === 'thread/start') {
      check(catalog && p.ephemeral && p.modelProvider === 'openai' && p.model === 'requested')
      check(p.approvalPolicy === 'never' && p.sandbox === 'read-only' && p.allowProviderModelFallback === false)
      check(!p.environments.length && !p.dynamicTools.length && !p.selectedCapabilityRoots.length)
      check(p.config.mcp_servers.external.enabled === false && p.config['history.persistence'] === 'none')
      check(p.config['features.shell_tool'] === false && p.config['features.hooks'] === false)
      if (reader) check(p.baseInstructions.includes('Guidance sample'))
      else check(p.baseInstructions === 'private-system')
      reply({ thread: { id: 'thread', ephemeral: true, modelProvider: 'openai', path: mode === 'history' ? 'unexpected' : null },
        model: p.model, modelProvider: 'openai',
        approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false }, instructionSources: [] })
      if (mode === 'hang') await hang()
    } else if (method === 'turn/start') {
      check(p.threadId === 'thread' && p.model === 'requested' && p.effort === 'low')
      check(!line.includes('x-free-hidden') && !line.includes('localImage') && p.outputSchema.additionalProperties === false)
      if (!reader) check(p.outputSchema.properties.title.description === 'private-field')
      const [text, ...images] = p.input
      check(text.type === 'text' && text.text_elements.length === 0)
      const answer = checkPages(text.text, images.map(part => {
        check(part.type === 'image' && Object.keys(part).length === 2)
        const match = /^data:(image\/(?:png|jpeg));base64,(.+)$/.exec(part.url)
        return [match[1], match[2]]
      }))
      if (mode === 'diagnostic') {
        emit({ id, error: { message: 'private-page: transport failure' } })
        continue
      }
      reply({ turn: { id: 'turn' } })
      if (mode === 'tool') note('item/commandExecution/outputDelta', {})
      if (mode === 'approval') note('autoApprovalReview/strictReviewRequired', {})
      note('thread/status/changed', { status: { type: 'active', activeFlags: mode === 'blocked' ? ['waitingOnApproval'] : [] } })
      if (mode === 'compact') note('thread/compacted', {})
      if (mode === 'reroute') note('model/rerouted', {})
      if (mode === 'permission') emit({ id: 8, method: 'item/permissions/requestApproval', params: {} })
      note('item/completed', { item: { type: 'agentMessage', phase: 'final_answer', text: answer } })
      note('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 107, outputTokens: mode === 'over' ? 9999 : 24 } } })
      note('turn/completed', { turn: { id: 'turn', status: 'completed',
        items: mode === 'hidden-tool' ? [{ type: 'webSearch' }] : [] } })
    } else check(false)
  }
} else {
  check(provider === 'claude-code')
  if (args[0] === 'auth') {
    check(args.join(' ') === 'auth status --json')
    emit({ loggedIn: true, accountId: 'synthetic' })
  } else {
    check(args.includes('-p') && flag('--model') === 'sonnet' && flag('--tools') === '')
    check(flag('--input-format') === 'stream-json' && flag('--output-format') === 'stream-json' && args.includes('--verbose'))
    check(flag('--max-turns') === '1' && flag('--permission-mode') === 'dontAsk' && flag('--permission-prompts') === 'none')
    check(args.includes('--strict-mcp-config') && args.includes('--no-chrome') && args.includes('--disable-slash-commands'))
    check(args.includes('--no-session-persistence') && flag('--setting-sources') === '' && !args.includes('--json-schema'))
    check(process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS === (reader ? '1024' : '256'))
    check(process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC === '1' && process.env.DISABLE_AUTO_COMPACT === '1')
    if (mode === 'hang') await hang()
    let stdin = ''
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) stdin += chunk
    check(stdin.endsWith('\n') && stdin.split('\n').length === 2)
    const input = JSON.parse(stdin)
    check(input.type === 'user' && input.parent_tool_use_id === null && input.session_id === '')
    check(input.message.role === 'user')
    const [text, ...images] = input.message.content
    check(text.type === 'text' && text.text.includes('Reply JSON schema:') && !text.text.includes('x-free-hidden'))
    if (reader) check(text.text.includes('Guidance sample'))
    else check(text.text.startsWith('private-system') && text.text.includes('private-field'))
    const answer = checkPages(text.text, images.map(part => {
      check(part.type === 'image' && part.source.type === 'base64')
      return [part.source.media_type, part.source.data]
    }))
    const model = 'claude-sonnet-4-6'
    emit({ type: 'system', subtype: 'init', model: mode === 'alias' ? 'sonnet' : model, tools: mode === 'offered' ? ['Read'] : [],
      permissionMode: 'dontAsk', mcp_servers: [] })
    emit({ type: 'rate_limit_event' })
    emit({ type: 'system', subtype: 'session_state_changed', state: mode === 'blocked' ? 'requires_action' : 'running' })
    if (mode === 'compact') emit({ type: 'system', subtype: 'status', status: 'compacting' })
    if (mode === 'progress') emit({ type: 'system', subtype: 'informational', tool_use_id: 'tool' })
    if (mode === 'permission') {
      emit({ type: 'control_request', request: { subtype: 'can_use_tool' } })
      await hang() // No answer is allowed. The client must terminate the child.
    }
    emit({ type: 'assistant', message: { model, role: 'assistant', content: [
      { type: 'thinking' }, mode === 'tool' ? { type: 'tool_use', name: 'Read' } : { type: 'text', text: answer },
    ] } })
    const result = {
      type: 'result', subtype: 'success', is_error: false, num_turns: mode === 'multi' ? 2 : 1,
      permission_denials: mode === 'denial' ? [{}] : [], result: answer, stop_reason: mode === 'length' ? 'max_tokens' : 'end_turn',
      terminal_reason: mode === 'hook' ? 'hook_stopped' : 'completed',
      usage: { input_tokens: 100, cache_creation_input_tokens: 3, cache_read_input_tokens: mode === 'negative' ? -1 : 4,
        output_tokens: mode === 'over' ? 9999 : 24, server_tool_use: { web_search_requests: mode === 'search' ? 1 : 0 } },
      modelUsage: { [mode === 'reroute' ? 'other' : model]: {
        inputTokens: mode === 'auxiliary' ? 101 : 100, cacheCreationInputTokens: 3, cacheReadInputTokens: 4,
        outputTokens: mode === 'over' ? 9999 : 24, webSearchRequests: 0, provider: mode === 'destination' ? 'other' : 'firstParty',
      } },
    }
    if (mode === 'diagnostic') {
      result.is_error = true
      result.result = 'private-page: transport failure'
    }
    emit(result)
    if (mode === 'double') emit(result)
    if (mode === 'late-tool') emit({ type: 'tool_progress' })
  }
}
