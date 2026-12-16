import { useEffect, useRef, useState } from 'react'
import { ConnectionField, FIELD_CLASS } from '../../studio/src/providerConfig/ConnectionField'
import { Button, Pill } from '../../studio/src/ui'
import type { Role, Spec, Target } from '../src/connections.ts'
import { call } from './native.ts'
import { providers, useSession } from './session.ts'

const roles = { chat: 'Chat', schema: 'Template suggestions', extract: 'Extraction' }
const credentials = { none: 'No API key', session: 'Session only', remembered: 'System keychain', forgotten: 'Removal pending' }
const keyProps = { type: 'password', autoComplete: 'off', spellCheck: false, maxLength: 4096, className: FIELD_CLASS }

function NewConnection() {
  const { work } = useSession()
  const [provider, setProvider] = useState<Spec['provider']>('codex-cli')
  const [ring, setRing] = useState('checking'), [attempt, retry] = useState(0)
  const password = useRef<HTMLInputElement>(null), remember = useRef<HTMLInputElement>(null)
  function clear() {
    if (password.current) password.current.value = ''
    if (remember.current) remember.current.checked = false
  }
  useEffect(() => {
    if (provider === 'codex-cli') return
    let current = true
    void call<string>('keyring').catch(() => 'missing').then(value => { if (current) setRing(value) })
    return () => { current = false }
  }, [provider, attempt])

  return <form className="space-y-2.5" autoComplete="off" onInvalid={clear} onSubmit={event => {
    event.preventDefault()
    const form = event.currentTarget
    const apiKey = password.current?.value || undefined
    const persist = ring === 'available' && !!remember.current?.checked
    clear()
    const fields = new FormData(form)
    const model = String(fields.get('model')).trim(), baseUrl = fields.get('url') || undefined
    void work('Saving connection…', async () => {
      const target = await call<Target>('addConnection', { provider, model, baseUrl, apiKey, remember: persist })
      // form.reset() also reverts the controlled provider to the first option.
      for (const input of form.querySelectorAll<HTMLInputElement>('input[name=model], input[name=url]')) input.value = ''
      await call('assign', { extract: target.id })
      return 'Connection saved for new extractions.'
    })
  }}>
    <h3 className="text-content font-bold text-ink">New connection</h3>
    <div className="grid gap-2.5 sm:grid-cols-2">
      <ConnectionField label="Provider">
        <select className={FIELD_CLASS} name="provider" value={provider} onChange={event => {
          clear()
          setRing('checking')
          setProvider(event.target.value as Spec['provider'])
        }}>
          {Object.entries(providers).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </ConnectionField>
      <ConnectionField label="Model">
        <input key={provider} className={FIELD_CLASS} name="model" placeholder="Model ID" required spellCheck={false} maxLength={256} onChange={clear} />
      </ConnectionField>
    </div>
    {provider === 'codex-cli' ?
      <p>Codex uses your ChatGPT account. To sign in, run <code>codex login</code>.</p> :
      <div key={provider} className="space-y-2.5">
        {provider === 'openai-compatible' ?
          <ConnectionField label="Base URL">
            <input name="url" type="url" className={FIELD_CLASS} placeholder="https://…/v1" spellCheck={false} maxLength={2048} required onChange={clear} />
          </ConnectionField> :
          <p>OpenAI · <code>https://api.openai.com/v1/chat/completions</code></p>}
        <ConnectionField label={provider === 'openai' ? 'API key' : 'API key (optional)'}>
          <input {...keyProps} ref={password} name="key" required={provider === 'openai'} data-1p-ignore />
        </ConnectionField>
        <label className="flex items-center gap-2 font-semibold text-ink">
          <input ref={remember} name="remember" type="checkbox" className="accent-accent" disabled={ring !== 'available'} />
          Remember in system keychain
        </label>
        <p>By default, the key stays in memory for this session only.</p>
        {ring === 'checking' && <p role="status">Checking the system keychain…</p>}
        {(ring === 'locked' || ring === 'missing') && <div role="status" className="flex flex-wrap items-center gap-2 text-stale-ink">
          {ring === 'locked' ? 'Unlock your system keychain and try again.' : 'The system keychain is unavailable.'}
          <Button onClick={() => { setRing('checking'); retry(n => n + 1) }}>Retry</Button>
        </div>}
      </div>}
    <div className="flex flex-wrap items-center gap-2">
      <Button type="submit" variant="positive">Save connection</Button>
      <p>Saving sets this model for new extractions.</p>
    </div>
  </form>
}

export default function Connections() {
  const { data: { connections, roles: assigned, sessionMissing }, work } = useSession()
  const [removing, setRemoving] = useState('')
  const assign = (changes: Partial<Record<Role, string | null>>) =>
    work('Updating models…', () => call('assign', changes))
  return <div className="space-y-4 text-compact text-ink-muted [overflow-wrap:anywhere]">
    <NewConnection />
    {!!connections.length && <>
      <section className="space-y-2 border-t border-line pt-3">
        <h3 className="text-content font-bold text-ink">Models for new work</h3>
        <div className="grid gap-2.5 sm:grid-cols-3">
          {(Object.keys(roles) as Role[]).map(role => <ConnectionField key={role} label={roles[role]}>
            <select className={FIELD_CLASS} aria-label={roles[role]} value={assigned[role]?.id ?? ''}
              onChange={event => assign({ [role]: event.target.value || null })}>
              <option value="">None</option>
              {connections.map((t, i) => t.credential !== 'forgotten' &&
                <option value={t.id} key={t.id}>{i + 1} · {t.model} · {t.baseUrl}</option>)}
            </select>
          </ConnectionField>)}
        </div>
        <p>Existing runs keep their original settings.</p>
      </section>
      <section className="space-y-2 border-t border-line pt-3">
        <h3 className="text-content font-bold text-ink">Saved connections</h3>
        <p>Testing sends “Title: Atlante” and a JSON schema with a random code. FREE saves and reads back the result in memory. PDFs stay on this device.</p>
        {connections.map((target, i) => {
          const { id, model, baseUrl, provider, credential } = target
          const missing = credential === 'session' && sessionMissing.includes(id)
          const identity = JSON.stringify([id, provider, model, baseUrl])
          return <section key={identity} className="space-y-2 rounded-xl border border-line bg-surface p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="font-bold text-ink">{i + 1} · {providers[provider]} · {model}</h4>
              <Pill tone={missing || credential === 'forgotten' ? 'stale' : 'neutral'}>
                {missing ? 'Session key missing' : credentials[credential]}
              </Pill>
            </div>
            <p className="font-mono">{baseUrl}{provider === 'codex-cli' ? ' · ChatGPT account' : '/chat/completions'}</p>
            {missing && removing !== identity && <form className="flex flex-wrap items-end gap-2" autoComplete="off" onSubmit={event => {
              event.preventDefault()
              const apiKey = new FormData(event.currentTarget).get('sessionKey')
              event.currentTarget.reset()
              void work('Restoring session…', async () => {
                await call('reauthorize', { target, apiKey })
                return 'The key is available for this session.'
              })
            }}>
              <ConnectionField label={'Session key for ' + model}>
                <input {...keyProps} name="sessionKey" data-1p-ignore required />
              </ConnectionField>
              <Button type="submit">Restore session</Button>
            </form>}
            <div className="flex flex-wrap items-center gap-2">
              {removing === identity ? <>
                <p>{credential === 'none' ? 'Remove this connection?' : 'Remove this connection and its key?'}</p>
                <Button onClick={() => setRemoving('')}>Cancel</Button>
                <Button variant="danger" onClick={() => work('Removing connection…', () => call('forget', { id }))}>Confirm removal</Button>
              </> : <>
                {credential !== 'forgotten' && <>
                  <Button onClick={() => assign({ chat: id, schema: id, extract: id })}>Use for all</Button>
                  <Button disabled={missing} onClick={() => work('Testing connection…', async () => {
                    await call('probe', { id })
                    return 'Connection tested successfully with ' + model + '.'
                  })}>Test connection</Button>
                </>}
                <Button variant="outline-danger" className="ml-auto" onClick={() => setRemoving(identity)}>Forget</Button>
              </>}
            </div>
          </section>
        })}
      </section>
    </>}
  </div>
}
