import { existsSync, readFileSync, writeFileSync } from 'node:fs'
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
    if (mode?.startsWith('auth-state:')) {
      const stateFile = mode.slice('auth-state:'.length)
      const authed = existsSync(stateFile) && readFileSync(stateFile, 'utf8').trim() === 'authenticated'
      reply(
        authed
          ? {
              account: {
                type: 'chatgpt',
                email: 'fake@example.test',
                planType: 'plus',
                workspaceName: 'FakeWorkspace',
              },
              requiresOpenaiAuth: false,
            }
          : { account: null, requiresOpenaiAuth: true },
      )
    } else if (mode === 'logged-out' || mode === 'unauth' || mode === 'logout-ok' || mode?.startsWith('login-')) reply({ account: null })
    else if (mode === 'non-chatgpt') reply({ account: { type: 'apiKey' } })
    else if (mode === 'unauth-error') emit({ id, error: { code: -32000, message: 'unauthorized', codexErrorInfo: 'unauthorized' } })
    else if (mode === 'account-error') emit({ id, error: { code: -32000, message: 'account read failed' } })
    else if (mode === 'account-keyring-error') emit({ id, error: { code: -32000, message: 'OS keyring locked' } })
    else reply({ account: { type: 'chatgpt', email: 'fake@example.test', workspaceName: 'FakeWorkspace' } })
  } else if (method === 'account/login/start') {
    if (p?.type !== 'chatgpt') process.exit(12)
    if (mode?.startsWith('auth-state:')) {
      const stateFile = mode.slice('auth-state:'.length)
      reply({
        type: 'chatgpt',
        loginId: 'login-stateful',
        authUrl: 'https://auth.openai.com/oauth/authorize?client_id=fake&state=stateful',
      })
      setTimeout(() => {
        writeFileSync(stateFile, 'authenticated')
        emit({ method: 'account/login/completed', params: { loginId: 'login-stateful', success: true, error: null } })
      }, 40)
    } else if (mode === 'login-success') {
      reply({
        type: 'chatgpt',
        loginId: 'login-123',
        authUrl: 'https://auth.openai.com/oauth/authorize?client_id=test&state=fake-state',
      })
      setTimeout(() => {
        emit({ method: 'account/login/completed', params: { loginId: 'login-123', success: true, error: null } })
      }, 40)
    } else if (mode === 'login-device') {
      reply({
        type: 'chatgpt',
        loginId: 'login-device-1',
        authUrl: 'https://auth.openai.com/codex/device?user_code=FAKE-CODE',
      })
      setTimeout(() => {
        emit({ method: 'account/login/completed', params: { loginId: 'login-device-1', success: true, error: null } })
      }, 40)
    } else if (mode === 'login-untrusted-url') {
      reply({
        type: 'chatgpt',
        loginId: 'login-bad',
        authUrl: 'https://evil.example.test/oauth/authorize?token=nope',
      })
    } else if (mode === 'login-start-error') {
      emit({ id, error: { code: -32000, message: 'secret upstream failure detail' } })
    } else if (mode === 'login-start-unauth') {
      emit({ id, error: { code: -32000, message: 'unauthorized', codexErrorInfo: 'unauthorized' } })
    } else if (mode === 'login-complete-error') {
      reply({
        type: 'chatgpt',
        loginId: 'login-err',
        authUrl: 'https://auth.openai.com/oauth/authorize?state=fake-err',
      })
      setTimeout(() => {
        emit({ method: 'account/login/completed', params: { loginId: 'login-err', success: false, error: 'raw upstream secret message' } })
      }, 40)
    } else if (mode === 'login-complete-keyring') {
      reply({
        type: 'chatgpt',
        loginId: 'login-kr',
        authUrl: 'https://auth.openai.com/oauth/authorize?state=fake-kr',
      })
      setTimeout(() => {
        emit({ method: 'account/login/completed', params: { loginId: 'login-kr', success: false, error: 'system keychain is unavailable' } })
      }, 40)
    } else if (mode === 'login-pending') {
      reply({
        type: 'chatgpt',
        loginId: 'login-pending-1',
        authUrl: 'https://auth.openai.com/oauth/authorize?state=fake-pending',
      })
    } else if (mode === 'login-pending-hung-cancel' || mode?.startsWith('login-pending-hung-cancel:')) {
      if (mode.startsWith('login-pending-hung-cancel:')) {
        const rest = mode.slice('login-pending-hung-cancel:'.length)
        const pidIdx = rest.indexOf('|')
        const pidFile = pidIdx === -1 ? '' : rest.slice(pidIdx + 1)
        if (pidFile) writeFileSync(pidFile, String(process.pid))
      }
      reply({
        type: 'chatgpt',
        loginId: 'login-hung-1',
        authUrl: 'https://auth.openai.com/oauth/authorize?state=fake-hung',
      })
    } else if (mode?.startsWith('login-complete-linger:')) {
      const pidFile = mode.slice('login-complete-linger:'.length)
      if (pidFile) writeFileSync(pidFile, String(process.pid))
      reply({
        type: 'chatgpt',
        loginId: 'login-linger-1',
        authUrl: 'https://auth.openai.com/oauth/authorize?state=fake-linger',
      })
      setTimeout(() => {
        emit({ method: 'account/login/completed', params: { loginId: 'login-linger-1', success: true, error: null } })
      }, 20)
    } else if (mode === 'login-eof-early') {
      reply({
        type: 'chatgpt',
        loginId: 'login-eof-1',
        authUrl: 'https://auth.openai.com/oauth/authorize?state=fake-eof',
      })
      setTimeout(() => {
        process.exit(0)
      }, 20)
    } else {
      emit({ id, error: { code: -32000, message: 'unexpected login mode' } })
    }
  } else if (method === 'account/login/cancel') {
    if (mode === 'login-pending') {
      reply({ status: 'canceled' })
      emit({ method: 'account/login/completed', params: { loginId: p?.loginId ?? 'login-pending-1', success: false, error: 'cancelled' } })
      process.exit(0)
    } else if (mode === 'login-pending-hung-cancel' || mode?.startsWith('login-pending-hung-cancel:')) {
      if (mode.startsWith('login-pending-hung-cancel:')) {
        const rest = mode.slice('login-pending-hung-cancel:'.length)
        const pidIdx = rest.indexOf('|')
        const cancelFile = pidIdx === -1 ? rest : rest.slice(0, pidIdx)
        writeFileSync(cancelFile, 'cancel-called')
      }
      // Intentionally hang without replying or exiting to verify unconditional SIGKILL cleanup.
    } else {
      reply({ status: 'notFound' })
    }
  } else if (method === 'account/logout') {
    if (mode?.startsWith('auth-state:')) {
      writeFileSync(mode.slice('auth-state:'.length), 'unauthenticated')
      reply({})
    } else if (mode === 'logout-fail') {
      emit({ id, error: { code: -32000, message: 'upstream logout detail' } })
    } else {
      reply({})
    }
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
