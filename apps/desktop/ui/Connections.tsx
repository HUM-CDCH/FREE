import { useEffect, useRef, useState } from 'react'
import { call } from './native.ts'
import { useSession } from './session.ts'
import type { Role, Spec, Target } from '../src/connections.ts'

export const providers = { 'codex-cli': 'Codex CLI', openai: 'OpenAI', 'openai-compatible': 'Compatibile con OpenAI' }
const functions = { chat: 'Chat', schema: 'Suggerimento schema', extract: 'Estrazione' }
const credentials = { none: 'Senza chiave', session: 'Solo sessione', remembered: 'Portachiavi', forgotten: 'Rimozione in sospeso' }
const columns = { gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 148px), 1fr))' }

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

  return <form className="stack" autoComplete="off" onInvalid={clear} onSubmit={event => {
    event.preventDefault()
    const form = event.currentTarget, values = new FormData(form)
    clear()
    const spec = { provider, model: String(values.get('model')).trim(), baseUrl: values.get('url') || undefined,
      apiKey: values.get('key') || undefined, remember: ring === 'available' && values.has('remember') }
    work('Salvataggio…', async () => {
      const target = await call<Target>('addConnection', spec)
      form.reset()
      await call('assign', { extract: target.id })
      return 'Connessione salvata per le nuove estrazioni.'
    })
  }}>
    <h3>Nuova connessione</h3>
    <div className="pair" style={columns}>
      <label>Provider<select name="provider" value={provider} onChange={event => {
        clear(); setRing('checking'); setProvider(event.target.value as Spec['provider'])
      }}>
        {Object.entries(providers).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      <label>Modello<input key={provider} name="model" required maxLength={256} placeholder="ID del modello" onChange={clear}/></label>
    </div>
    {provider === 'codex-cli' ?
      <p>Codex usa il tuo account ChatGPT. Per accedere, esegui <code>codex login</code>.</p> :
      <section key={provider} className="stack">
        {provider === 'openai-compatible'
          ? <label>URL di base<input name="url" type="url" placeholder="https://…/v1" maxLength={2048} required onChange={clear}/></label>
          : <small>OpenAI · https://api.openai.com/v1/chat/completions</small>}
        <label>Chiave API{provider !== 'openai' && ' (facoltativa)'}
          <input ref={password} name="key" type="password" maxLength={4096} autoComplete="off" required={provider === 'openai'}/>
        </label>
        <div>
          <label className="check"><input ref={remember} name="remember" type="checkbox" disabled={ring !== 'available'}/>Ricorda nel portachiavi di sistema</label>
          <small>Di norma la chiave dura solo per questa sessione.</small>
          {(ring === 'locked' || ring === 'missing') && <div className="actions">
            <small>{ring === 'locked' ? 'Sblocca il portachiavi di sistema e riprova.' : 'Portachiavi non disponibile.'}</small>
            <button type="button" className="link" onClick={() => { setRing('checking'); retry(n => n + 1) }}>Riprova accesso</button>
          </div>}
        </div>
      </section>}
    <div>
      <button className="primary">Salva connessione</button>
      <p>Al salvataggio questo modello diventa quello predefinito per le nuove estrazioni.</p>
    </div>
  </form>
}

export default function Connections() {
  const { data, work } = useSession()
  const [removing, setRemoving] = useState('')
  const missing = data.sessionMissing
  const assign = (changes: Partial<Record<Role, string | null>>) =>
    work('Aggiornamento…', () => call('assign', changes))
  return <>
    <NewConnection/>
    {!!data.connections.length && <section className="stack">
      <hr/>
      <h3>Modelli per le nuove attività</h3>
      <div className="pair" style={columns}>
        {(Object.keys(functions) as Role[]).map(role => <label key={role}>{functions[role]}
          <select aria-label={functions[role]} value={data.roles[role]?.id ?? ''}
            onChange={event => assign({ [role]: event.target.value || null })}>
            <option value="">Nessuno</option>
            {data.connections.map((t, i) => t.credential !== 'forgotten' &&
              <option value={t.id} key={t.id}>{i + 1} · {t.model} · {t.baseUrl}</option>)}
          </select>
        </label>)}
      </div>
      <p>I lavori già avviati mantengono le loro impostazioni.</p>
      <div>
        <h3>Connessioni salvate</h3>
        <p>La prova invia «Title: Atlante» e uno schema JSON con un codice casuale. FREE salva e rilegge il titolo in memoria. Nessun PDF viene inviato.</p>
        {data.connections.map((target, i) => {
          const { id, model, baseUrl, provider, credential } = target
          const needsKey = credential === 'session' && missing.includes(id)
          return <div key={id + baseUrl + model} className="connection">
            <strong>{i + 1} · {providers[provider]} · {model}</strong>
            <small>{baseUrl}{provider === 'codex-cli' ? ' · Account ChatGPT' : '/chat/completions'}</small>
            <small>{needsKey ? 'Chiave di sessione mancante' : credentials[credential]}</small>
            {needsKey && <form className="stack" autoComplete="off" onSubmit={event => {
              event.preventDefault()
              const apiKey = new FormData(event.currentTarget).get('sessionKey')
              event.currentTarget.reset()
              work('Autorizzazione…', async () => {
                await call('reauthorize', { target, apiKey })
                return 'Chiave disponibile per questa sessione.'
              })
            }}>
              <label>Chiave di sessione per {model}<input type="password" name="sessionKey" autoComplete="off" required maxLength={4096}/></label>
              <button>Reinserisci chiave</button>
            </form>}
            <div className="actions">
              {credential !== 'forgotten' && <>
                <button onClick={() => assign({ chat: id, schema: id, extract: id })}>Usa per tutto</button>
                <button disabled={needsKey} onClick={() => work('Verifica in corso…', async () => {
                  await call('probe', { id })
                  return 'Prova riuscita con ' + model + '.'
                })}>Prova connessione</button>
              </>}
              <button className="danger" onClick={() => removing === id
                ? work('Rimozione…', () => call('forget', { id })) : setRemoving(id)}>
                {removing === id ? 'Conferma rimozione' : 'Dimentica'}
              </button>
              {removing === id && <button onClick={() => setRemoving('')}>Annulla</button>}
            </div>
          </div>
        })}
      </div>
    </section>}
  </>
}
