import type { ReactNode } from 'react'
import type { SavedSchemaDefinition } from 'extraction/schema'
import { ChatStep, StepChoice } from '../../studio/src/ChatStep'
import SchemaView from '../../studio/src/SchemaView'
import { Button, EmptyState, Pill } from '../../studio/src/ui'
import { OCR_MODEL_LABELS, type OcrModel } from '../src/models.ts'
import type { WorkspaceState } from '../src/workspace.ts'
import { destination, providers, useSession } from './session.ts'

type Props = {
  schema?: WorkspaceState['schemas'][number]
  source?: WorkspaceState['sources'][number]
  select: (id: string) => void
  create: () => void
  edit: (definition: SavedSchemaDefinition) => void
  chat: () => void
  approve: (id: string) => ReactNode
  admit: (mode: 'sample' | 'single' | 'batch') => void
  reprocess: (id: string, ocr: boolean, ocrModel?: OcrModel) => void
  unavailable: (id: string) => boolean
}

const reasons: Record<string, string> = {
  cpu_only: 'No compatible GPU was available.',
  unsupported_device: 'The GPU was unavailable. The CPU was used instead.',
  gpu_oom: 'The GPU ran out of memory. This step ran again on the CPU.',
}

export default function Template({ schema, source, select, create, edit, chat, approve, admit, reprocess, unavailable }: Props) {
  const { data, busy, connect } = useSession()
  const { schemas, sources, roles } = data
  const definition = schema?.definition as SavedSchemaDefinition | undefined
  const target = roles.extract
  const connection = !target ? 'Choose an extraction model.'
    : !destination(data, 'extract') ? 'Reconnect the extraction model.' : undefined
  const blocked = source && unavailable(source.id) ? 'Resume or stop the open extraction for this PDF first.'
    : !definition ? 'Create a template first.'
    : !definition.recordScope ? 'Edit the template to choose one record or many.' : undefined
  const reason = connection ?? blocked
  const ready = !busy && !reason
  const batch = source && schema?.approved && sources.length > 1
  const batchBlock = batch && !blocked && sources.some(s => unavailable(s.id))
    ? 'Resume or stop the open extractions before running all PDFs.' : undefined
  const actions = <>
    <Button variant={definition ? 'secondary' : 'positive'} onClick={create}>Create template</Button>
    {!source && <Button onClick={chat}>Project chat</Button>}
    {definition && <Button onClick={() => edit(definition)}>Edit template</Button>}
  </>

  return (
    <div className="template-pane min-w-0 space-y-3 py-3 text-secondary text-ink [overflow-wrap:anywhere]">
      <fieldset disabled={!!busy} className="min-w-0 space-y-3 px-4">
        {schema && definition ? <>
          <div className="flex items-center gap-2">
            <select aria-label="Template revision" value={schema.id} onChange={event => select(event.target.value)}
              className="h-8 min-w-0 flex-1 truncate rounded-control border border-line-strong bg-surface px-2 text-secondary">
              {schemas.map((s, i) => <option key={s.id} value={s.id}>v{i + 1} · {(s.definition as SavedSchemaDefinition).recordDescription}</option>)}
            </select>
            <Pill tone={schema.approved ? 'success' : 'neutral'}>{schema.approved ? 'Approved' : 'Draft'}</Pill>
          </div>
          <div className="flex flex-wrap gap-2">{actions}</div>
          {!schema.approved && approve(schema.id)}
        </> : <EmptyState title="No template yet" description="Define the fields to extract for one record or many records per document.">
          {actions}
        </EmptyState>}
      </fieldset>
      {source && <>
        <div className="space-y-2 border-t border-line px-4 pt-3 text-compact text-ink-muted">
          <details>
            <summary className="cursor-pointer font-semibold text-ink hover:text-accent">PDF reading details</summary>
            <p className="mt-2">Layout and OCR run locally. Saved results can be reviewed and exported offline.</p>
            {(['layout', 'ocr'] as const).map(kind => {
              const phase = source.info[kind]
              return <div key={kind} className="mt-2">
                <b className="text-ink">{kind === 'layout' ? 'Layout' : 'OCR'}</b>
                {phase ? <>
                  <span> · {phase.device} · {phase.model}</span>
                  {phase.version && <p>Version {phase.version}</p>}
                  {phase.fallback && <p>{Object.hasOwn(reasons, phase.fallback) ? reasons[phase.fallback] : phase.fallback}</p>}
                </> : phase === null ? ' · Not used' : ' · Details unavailable'}
              </div>
            })}
          </details>
          {source.info.incompletePages.length > 0 && <div className="space-y-2 rounded-md bg-stale-soft p-2 text-stale-ink">
            <p>Incomplete pages: {source.info.incompletePages.join(', ')}</p>
            <p>For offline OCR ({OCR_MODEL_LABELS[data.preferences.ocrModel]}), prepare the PDF models first.</p>
            <Button disabled={!!busy} onClick={() => reprocess(source.id, true, data.preferences.ocrModel)}>Read with OCR</Button>
          </div>}
        </div>
        <ChatStep title="Extraction model" notice={[connection, blocked ?? batchBlock].filter(Boolean).join(' ')}
          detail={target && [['Provider', providers[target.provider]], ['Model', target.model], ['Destination', target.baseUrl]]}>
          <Button className="self-start" disabled={!!busy} onClick={connect}>Configure models</Button>
          <div className="flex flex-wrap gap-2">
            <StepChoice inline label="Try template" tone={schema?.approved ? 'secondary' : 'positive'}
              description={reason} disabled={!ready} onClick={() => admit('sample')} />
            <StepChoice inline label="Run extraction" tone={schema?.approved ? 'positive' : 'secondary'}
              description={reason ?? (schema?.approved ? undefined : 'Try and approve this template first.')}
              disabled={!ready || !schema?.approved} onClick={() => admit('single')} />
            {batch && <StepChoice inline label={'Run all ' + sources.length + ' PDFs'} tone="secondary"
              description={reason ?? batchBlock} disabled={!ready || !!batchBlock} onClick={() => admit('batch')} />}
          </div>
        </ChatStep>
      </>}
      {schema && definition && <div className="flex min-w-0 flex-col border-t border-line pt-3 [&>div:first-child]:ml-4 [&>div:first-child]:self-start">
        <SchemaView key={schema.id} definition={definition} recordScope={definition.recordScope} />
      </div>}
    </div>
  )
}
