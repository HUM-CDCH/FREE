import { useContext } from 'react'
import { ProviderConfigApiContext } from './providerConfigApi'
import { type ExtractionMethodIntent } from 'extraction/extraction-method'
import { methodLines, modelsLine, settingsHeadline } from './methodSummary'
import { pdfModelDefault, textOnlyModel } from './providerConfig/pdfModels'
import type { SavedMethodState } from './savedMethod'

/** Shows the method a start will submit and admission will pin. A
 *  refusal because the account's settings changed opens it with a refresh; nothing is started in between. */
export function SavedMethodSummary({ saved, method, conflict, onRefresh, recipients }: {
  saved: SavedMethodState
  method: ExtractionMethodIntent | null
  conflict: string | null
  onRefresh: () => void
  recipients?: string
}) {
  const host = useContext(ProviderConfigApiContext)?.capabilities?.extractionModelCopy
  const link = 'font-semibold text-accent hover:underline'
  if (saved.status === 'loading') return <p className="text-compact text-ink-muted">Loading extraction settings…</p>
  if (saved.status === 'error' || method === null)
    return (
      <p role="alert" className="text-compact text-danger">
        Extraction settings could not be read. Nothing can start until they load.{' '}
        <button type="button" className={link} onClick={onRefresh}>Retry</button>
      </p>
    )
  const lines = methodLines(method.settings)
  const listing = saved.listing ?? null
  const incompatibleModel = 'reader' in method.settings && (['fields', 'reasoning'] as const).some(role =>
    textOnlyModel(method.models?.[role] ?? pdfModelDefault(listing, role), listing))
  return (
    <div className="space-y-1">
      <p className="m-0 text-compact text-ink-muted [overflow-wrap:anywhere]">{recipients ?? modelsLine(method.models, saved.deployment, listing, host)}</p>
      <details open={conflict !== null || incompatibleModel || undefined} className="text-secondary">
        <summary className="cursor-pointer font-medium text-ink-muted">
          {`Extraction settings: ${settingsHeadline(method.settings)}`}
        </summary>
        <div className="mt-1 rounded-md border border-line bg-surface p-3">
          {incompatibleModel && (
            <p role="alert" className="mb-2 text-compact text-danger">
              A saved extraction model only accepts text. Choose a model that accepts images before starting.
            </p>
          )}
          {conflict && (
            <p role="alert" className="mb-2 text-compact text-danger">
              {conflict}{' '}<button type="button" className={link} onClick={onRefresh}>Refresh summary</button>
            </p>
          )}
          <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-compact">
            {lines.map((line) => [<dt key={`${line.label}-t`} className="text-ink-muted">{line.label}</dt>, <dd key={`${line.label}-d`} className="text-ink">{line.value}</dd>])}
          </dl>
          <p className="mt-1 text-overline text-ink-faint">Choose the model under Model Configuration → Models.</p>
        </div>
      </details>
    </div>
  )
}
