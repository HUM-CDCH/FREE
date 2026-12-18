import { type ReactNode, useContext, useEffect, useId, useRef, useState } from 'react'
import {
  canonicalUnified, extractionMethod, keiMethodOptions, REFERENCE_ARTICLE, UNIFIED_CATALOG_DEFAULTS,
  type ActiveSettings, type ArticleSettings, type ExtractionSettings,
} from 'extraction/extraction-method'
import type { ExtractionModelListing } from '../../shared/extraction.contract'
import { settingsHeadline, UNIFIED_LABELS, unifiedLines } from '../methodSummary'
import type { ModelConfig } from '../../shared/modelConfig.contract'
import {
  ProviderConfigApiContext,
  type ProviderConfigExtractionModelCopy,
  type ProviderConfigExtractionRoutes,
} from '../providerConfigApi'
import { ExplainButton, GuideProvider, HowThisWorksButton } from './AdvancedGuide'
import { SECTION_TOPIC, type GuideTopicId } from './advancedGuide.data'
import {
  ARTICLE_CHOICES, ARTICLE_SECTIONS, CONTROL_HINTS, CONTROL_LABELS,
  changedSections, effectiveSummary, orderedArticle, resolvedExtractionMethod, unavailableReason,
  type AdvancedStrategy, type ArticleKey, type NumberPath,
} from './advancedSettings'
import type { ProviderConfigDraft } from './useProviderConfigDraft'
import { SettingsViews } from './SettingsViews'
import { RECORD_SCOPE_WORDS } from '../../shared/recordScopeWords'

export type AdvancedEditor = Pick<ProviderConfigDraft,
  'customize' | 'useServiceDefaults' | 'setArticle' | 'replaceArticle' |
  'setUnified' | 'setNumber' | 'numberEdits' | 'settingsIssues'>

type Props = {
  draft: ModelConfig
  saved: ModelConfig
  editor: AdvancedEditor
  /** Set by the footer's issue summary: show the first issue's section, focus its control, then report it handled. */
  focusIssue: boolean
  onIssueFocused: () => void
  /** A pending input editor changes only the current Extraction's strategy. */
  extractionStrategy?: AdvancedStrategy
  /** When editing an existing Extraction's pending inputs, preserves its admitted pins in Technical details. */
  previousSettings?: ActiveSettings
  /** Optional host capability predicate for Article settings (falls back to `ProviderConfigApi.capabilities.articleIssue`). */
  articleIssue?: (settings: ExtractionSettings) => string | null
  /** Optional extraction model display formatting (falls back to `ProviderConfigApi.capabilities.extractionModelCopy`). */
  extractionModelCopy?: ProviderConfigExtractionModelCopy
  /** Optional extraction model listing for resolving friendly model labels in Effective settings. */
  extractionListing?: ExtractionModelListing | null
  /** Optional connection-based extraction routes (Desktop) for unambiguous Effective settings labels. */
  extractionRoutes?: ProviderConfigExtractionRoutes
}

/** The starting point last used, and the Article draft (with its number text) that Undo restores. `shown` is the
 *  Article draft the starting point produced, recorded on the first render that has it. */
type Applied = Readonly<{
  name: string; prior: ArticleSettings | undefined; priorEdits: ProviderConfigDraft['numberEdits']
  shown?: Readonly<{ article: ArticleSettings | undefined; edits: string }>
}>

const STRATEGIES: readonly { value: AdvancedStrategy; label: string }[] = [
  { value: 'article', label: RECORD_SCOPE_WORDS.document.long }, { value: 'catalog', label: RECORD_SCOPE_WORDS.records.long },
]
const textButton = 'text-[11.5px] font-semibold transition-colors'
const describedBy = (...ids: readonly (string | false | null)[]) => ids.filter(Boolean).join(' ')
const articleEdits = (edits: ProviderConfigDraft['numberEdits']) =>
  JSON.stringify(Object.entries(edits).filter(([path]) => path.startsWith('article.')))
/** Explain stays outside the controls' fieldset, so it also works while service defaults are in use. */
const explain = (topic: GuideTopicId, subject: string) => (
  <div className="flex justify-end"><ExplainButton topic={topic} subject={subject} /></div>
)

/** Inspect nested request options one value at a time without a long JSON panel. */
function requestEntries(value: unknown, path = ''): [string, unknown][] {
  if (value !== null && typeof value === 'object' && Object.keys(value).length > 0) {
    return Object.entries(value).flatMap(([key, item]) => requestEntries(item, path ? `${path}.${key}` : key))
  }
  return [[path, value]]
}

/** Saved method settings for future Extractions, per strategy, in the page's one draft. Choosing which strategy's
 *  settings to edit never changes any Extraction's strategy. */
export function AdvancedTab({
  draft,
  saved,
  editor,
  focusIssue,
  onIssueFocused,
  extractionStrategy,
  previousSettings,
  articleIssue: articleIssueProp,
  extractionModelCopy: extractionModelCopyProp,
  extractionListing = null,
  extractionRoutes,
}: Props) {
  const providerConfigApi = useContext(ProviderConfigApiContext)
  const articleIssue = articleIssueProp ?? providerConfigApi?.capabilities?.articleIssue
  const extractionModelCopy = extractionModelCopyProp ?? providerConfigApi?.capabilities?.extractionModelCopy
  const [strategy, setStrategy] = useState<AdvancedStrategy>(extractionStrategy ?? 'article')
  const root = useRef<HTMLElement>(null)
  const guideTrigger = useRef<HTMLButtonElement>(null)
  const headingId = useId()
  const [applied, setApplied] = useState<Applied | null>(null)
  // Discard and Apply make the draft the saved document again (the same object): that ends the notice and its Undo.
  if (applied && draft === saved) setApplied(null)
  // It also ends at the first Article edit after it (settings or number text), for good: an Undo
  // shown again later would discard the edits made in between.
  const current = { article: draft.extractionSettings.article, edits: articleEdits(editor.numberEdits) }
  if (applied && !applied.shown) setApplied({ ...applied, shown: current })
  else if (applied?.shown && (applied.shown.article !== current.article || applied.shown.edits !== current.edits)) setApplied(null)
  const notice = applied && (!applied.shown || applied.shown.article === current.article) ? applied : null
  const first = editor.settingsIssues[0]
  const issueStrategy: AdvancedStrategy | null = first ? (first.path.startsWith('catalog.') ? 'catalog' : 'article') : null
  // The footer's request shows the first issue's strategy before anything is committed.
  if (focusIssue && issueStrategy && issueStrategy !== strategy) setStrategy(issueStrategy)
  const unifiedView = strategy === 'catalog'
  const custom = unifiedView ? draft.extractionSettings.catalog?.unified !== undefined : draft.extractionSettings[strategy] !== undefined

  // Committed with that strategy's view, whose issue section is forced open: its control can take focus.
  useEffect(() => {
    if (!focusIssue) return
    if (first) root.current?.querySelector<HTMLElement>(`[data-setting="${first.path}"]`)?.focus()
    onIssueFocused()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per request from the footer
  }, [focusIssue])

  // After "Use these settings" the guide returns focus to its trigger; when that trigger left with the Catalog view,
  // focus stays on "How this works", beside the notice, instead of being lost.
  useEffect(() => {
    if (applied) guideTrigger.current?.focus()
  }, [applied])

  /** Only the Article draft changes: Models, Connections and Catalog stay; Apply still saves. */
  function draftStartingPoint(article: ArticleSettings, name: string): void {
    setApplied({ name, prior: draft.extractionSettings.article, priorEdits: editor.numberEdits })
    editor.replaceArticle(article)
    setStrategy('article')
  }

  function undo(restored: Applied): void {
    editor.replaceArticle(restored.prior, restored.priorEdits)
    setApplied(null)
    guideTrigger.current?.focus()
  }

  return (
    <GuideProvider
      article={draft.extractionSettings.article}
      articleIssue={articleIssue}
      onUseSettings={extractionStrategy === 'catalog' ? undefined : draftStartingPoint}
    >
      <section ref={root} aria-labelledby={headingId} className="configuration-view advanced-settings flex min-w-0 flex-col gap-2 p-3 sm:p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 id={headingId} className="text-[13px] font-bold text-ink">Advanced extraction</h3>
          <HowThisWorksButton triggerRef={guideTrigger} />
        </div>
        <p className="-mt-2 text-[11.5px] text-ink-faint">{extractionStrategy?'Applies to this Extraction when the saved pending inputs are resumed.':'Applies to new Extractions in your Projects.'}</p>
        <div className="flex flex-wrap items-center justify-between gap-2">
        <fieldset className="flex flex-wrap items-center gap-2">
          <legend className="sr-only">Settings for</legend>
          <span aria-hidden="true" className="text-[11.5px] font-semibold text-ink-muted">Settings for:</span>
          {STRATEGIES.filter(option=>!extractionStrategy||option.value===extractionStrategy).map((option) => (
            <label key={option.value} className="flex items-center gap-1.5 rounded-md border border-line px-2 py-1 text-[12px] text-ink">
              <input type="radio" name={`${headingId}-strategy`} checked={strategy === option.value} onChange={() => setStrategy(option.value)} />
              {option.label}
            </label>
          ))}
        </fieldset>
        <div className="flex flex-wrap gap-2">
          <button type="button" aria-pressed={!custom}
            className={`${textButton} rounded-md border border-line px-2.5 py-1 ${custom ? 'text-ink-muted hover:text-ink' : 'bg-surface-muted text-ink'}`}
            onClick={() => editor.useServiceDefaults(strategy)}>Use service defaults</button>
          <button type="button" aria-pressed={custom}
            className={`${textButton} rounded-md border border-line px-2.5 py-1 ${custom ? 'bg-surface-muted text-ink' : 'text-accent hover:underline'}`}
            onClick={() => { if (!custom) editor.customize(strategy) }}>Customize</button>
        </div>
        </div>
        <div>
          {/* Always rendered, so the notice is announced when it appears. */}
          <div role="status">
            {notice && (
              <p className="mt-1.5 flex flex-wrap items-baseline gap-2 text-[11.5px] text-ink [overflow-wrap:anywhere]">
                {`Settings from “${notice.name}” are in your draft. Apply saves them.`}
                <button type="button" className={`${textButton} text-accent hover:underline`} onClick={() => undo(notice)}>Undo</button>
              </p>
            )}
          </div>
        </div>
        {strategy === 'article'
          ? (
            <ArticleSettingsView
              draft={draft}
              saved={saved}
              editor={editor}
              focusIssue={focusIssue}
              previousSettings={previousSettings}
              articleIssue={articleIssue}
              extractionModelCopy={extractionModelCopy}
              extractionListing={extractionListing}
              extractionRoutes={extractionRoutes}
            />
          )
          : <UnifiedCatalogView draft={draft} saved={saved} editor={editor} focusIssue={focusIssue} previousSettings={previousSettings} />}
      </section>
    </GuideProvider>
  )
}

function ArticleSettingsView({
  draft,
  saved,
  editor,
  focusIssue,
  previousSettings,
  articleIssue,
  extractionModelCopy,
  extractionListing,
  extractionRoutes,
}: Pick<Props, 'draft' | 'saved' | 'editor' | 'focusIssue' | 'previousSettings' | 'articleIssue' | 'extractionModelCopy' | 'extractionListing' | 'extractionRoutes'>) {
  const explicit = draft.extractionSettings.article
  const custom = explicit !== undefined
  const article = explicit ?? REFERENCE_ARTICLE
  const changed = changedSections(article, saved.extractionSettings.article)
  const issueAt = (key: ArticleKey) => editor.settingsIssues.find((issue) => issue.path === `article.${key}`)?.message ?? null
  const choice = (key: ArticleChoiceKey) => (
    <ChoiceGroup key={key} settingKey={key} article={article} custom={custom} error={issueAt(key)} articleIssue={articleIssue}
      onChange={(value) => editor.setArticle(key, value)} />
  )
  const controls: Partial<Record<ArticleKey, ReactNode>> = {
    context: choice('context'),
    context_tokens: <NumberField path="article.context_tokens" label={CONTROL_LABELS.context_tokens} hint={CONTROL_HINTS.context_tokens}
      unit="tokens, at least 8,192" value={article.context_tokens} edit={editor.numberEdits['article.context_tokens']}
      disabled={!custom} inactive={article.context === 'full'} error={issueAt('context_tokens')} onText={editor.setNumber} />,
    grouping: choice('grouping'), overlap_passages: choice('overlap_passages'), rendering: choice('rendering'),
    grounding: choice('grounding'), grounding_overflow: choice('grounding_overflow'), evidence_policy: choice('evidence_policy'),
  }
  const issue = focusIssue ? editor.settingsIssues.find((item) => item.path.startsWith('article.')) : undefined
  const issueKey = issue?.path.slice('article.'.length) as ArticleKey | undefined
  const pages = ARTICLE_SECTIONS.flatMap(({ section, title, keys }) => keys.map((key) => ({
    title: `${title}: ${CONTROL_LABELS[key]}`,
    key,
    content: <section key={key} aria-label={title} className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <h4 className="text-[12px] font-semibold text-ink">{title}</h4>
        {changed.has(section) && <span className="text-[10.5px] font-semibold text-accent">Changed</span>}
        {explain(SECTION_TOPIC[section], title)}
      </div>
      <fieldset disabled={!custom}>{controls[key]}</fieldset>
      {key === 'grounding' && <p className="text-[11px] text-ink-faint">The fields of a document read as one record currently remain unverified.</p>}
    </section>,
  })))
  const options = editor.settingsIssues.some((item) => item.path.startsWith('article.')) ? null :  // what admission, or Save of pending inputs, sends
    (() => {
      const preview = resolvedExtractionMethod(
        draft.extractionModels,
        { article: draft.extractionSettings.article },
        'ARTICLE',
        previousSettings,
      )
      return keiMethodOptions(extractionMethod('ARTICLE', preview.models, preview.settings))
    })()
  const entries = options ? requestEntries(options) : []
  const defaultModelLabel = extractionModelCopy?.defaultLabel ?? 'deployment default'
  const formatExtractionModel = (key: string | undefined, role: 'fields' | 'reasoning') =>
    extractionModelCopy?.labelForKey
      ? extractionModelCopy.labelForKey(key, extractionListing ?? null, {
          connections: draft.connections,
          extractionRoutes,
          role,
        })
      : (key ?? defaultModelLabel)
  const fieldsModelLabel = formatExtractionModel(draft.extractionModels.fields, 'fields')
  const hasFields = Boolean(draft.extractionModels.fields) || Boolean(extractionRoutes?.fields)
  const hasReasoning = Boolean(draft.extractionModels.reasoning) || Boolean(extractionRoutes?.reasoning)
  const reasoningModelLabel =
    hasReasoning
      ? formatExtractionModel(draft.extractionModels.reasoning, 'reasoning')
      : extractionModelCopy?.reasoningFollowsFields && hasFields
        ? `follows field values (${fieldsModelLabel})`
        : formatExtractionModel(undefined, 'reasoning')
  return <>
    <SettingsViews label="One-record setting" titles={[...pages.map((page) => page.title), 'Effective settings', 'Technical details']}
      selected={pages.find((page) => page.key === issueKey)?.title}>
      {pages.map((page) => page.content)}
      <section className="flex flex-col gap-2">
        <h4 className="text-[12px] font-semibold text-ink">Effective settings</h4>
        <p className="text-[12px] text-ink">{effectiveSummary(explicit)}</p>
        {!custom && <p className="text-[11.5px] text-ink-muted">Service defaults; resolved for the Extraction using each served model’s context size.</p>}
        <p className="text-[11.5px] text-ink-muted [overflow-wrap:anywhere]">Field and reasoning models follow the Models tab: field values {fieldsModelLabel}, reasoning {reasoningModelLabel}.</p>
      </section>
      <section className="text-[11px] text-ink-muted">
        {!options ? <p>Fix the issues above to preview the request.</p> :
          <SettingsViews label="Request option" titles={entries.map(([key]) => key)}>
            {entries.map(([key, value]) => <div key={key}><h4 className="font-semibold">{key}</h4><pre className="mt-1 whitespace-pre-wrap break-all font-mono">{JSON.stringify(value, null, 2)}</pre></div>)}
          </SettingsViews>}
      </section>
    </SettingsViews>
  </>
}

/** Always rendered, so a message that appears in it is announced. */
function FieldError({ id, message }: { id: string; message: string | null }) {
  return <p id={id} aria-live="polite" className="text-[11px] font-semibold text-danger [overflow-wrap:anywhere]">{message}</p>
}

type ArticleChoiceKey = keyof typeof ARTICLE_CHOICES

function ChoiceGroup<K extends ArticleChoiceKey>({ settingKey, article, custom, error, articleIssue, onChange }: {
  settingKey: K; article: ArticleSettings; custom: boolean; error: string | null
  articleIssue?: (settings: ExtractionSettings) => string | null
  onChange: (value: ArticleSettings[K] | undefined) => void
}) {
  const id = useId()
  // One key's choices; the cast only names the element type the `as const` table already has for this key.
  const options = ARTICLE_CHOICES[settingKey] as readonly Readonly<{ value: ArticleSettings[K] | undefined; label: string }>[]
  return (
    <fieldset className="flex min-w-0 flex-col gap-1">
      <legend className="text-[11px] font-semibold text-ink-muted">{CONTROL_LABELS[settingKey]}</legend>
      <p id={`${id}-hint`} className="text-[10.5px] text-ink-faint">{CONTROL_HINTS[settingKey]}</p>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {options.map((option, index) => {
          const selected = (article[settingKey] ?? undefined) === option.value
          const reason = custom
            ? (unavailableReason(article, settingKey, option.value)
               ?? (selected || !articleIssue
                 ? null
                 : articleIssue({ article: orderedArticle({ ...article, [settingKey]: option.value }) })))
            : null
          return (
            // The reason sits beside the label, not in it: it describes the choice without renaming it.
            <span key={option.label} className="flex flex-wrap items-baseline gap-x-1.5">
              <label className="flex items-baseline gap-1.5 text-[12px] text-ink">
                <input type="radio" name={id} checked={selected} disabled={reason !== null}
                  data-setting={selected ? `article.${settingKey}` : undefined}
                  aria-invalid={selected && error ? true : undefined}
                  aria-describedby={describedBy(`${id}-hint`, reason && `${id}-reason-${index}`, selected && error && `${id}-error`)}
                  onChange={() => onChange(option.value)} />
                {option.label}
              </label>
              {reason && <span id={`${id}-reason-${index}`} className="text-[10.5px] text-ink-faint">({reason})</span>}
            </span>
          )
        })}
      </div>
      <FieldError id={`${id}-error`} message={error} />
    </fieldset>
  )
}

function NumberField({ path, label, hint, unit, value, edit, disabled, inactive = false, error, onText, placeholder }: {
  path: NumberPath; label: string; hint: string; unit: string; value: number | undefined; edit: string | undefined
  disabled: boolean; inactive?: boolean; error: string | null; onText: (path: NumberPath, text: string) => void
  /** Shown while no value is set: the setting then follows the service defaults. */
  placeholder?: string
}) {
  const id = useId()
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-[11px] font-semibold text-ink-muted">{label}</label>
      <p id={`${id}-hint`} className="text-[10.5px] text-ink-faint">{hint}</p>
      <div className="flex flex-wrap items-center gap-2">
        <input id={id} type="text" inputMode="numeric" data-setting={path} value={edit ?? (value === undefined ? '' : String(value))}
          placeholder={placeholder} readOnly={inactive}
          disabled={disabled} aria-invalid={error ? true : undefined}
          aria-describedby={describedBy(`${id}-hint`, `${id}-unit`, error && `${id}-error`)}
          onChange={(event) => onText(path, event.target.value)}
          className="w-32 rounded-md border border-line bg-surface px-2 py-1 font-mono text-[12px] text-ink read-only:bg-surface-muted" />
        <span id={`${id}-unit`} className="text-[11px] text-ink-muted">{inactive ? 'Used with bounded source units' : unit}</span>
      </div>
      <FieldError id={`${id}-error`} message={error} />
    </div>
  )
}

/** The unified Catalog's five controls: one group for every new single and batch Catalog Extraction. */
function UnifiedCatalogView({ draft, saved, editor, focusIssue, previousSettings }: Pick<Props, 'draft' | 'saved' | 'editor' | 'focusIssue' | 'previousSettings'>) {
  const catalog = draft.extractionSettings.catalog
  const unified = catalog?.unified
  const custom = unified !== undefined
  const shown = unified ?? {}
  const method = canonicalUnified(shown)
  const defaults = UNIFIED_CATALOG_DEFAULTS[method.defaults]
  const issueAt = (path: NumberPath) => editor.settingsIssues.find((issue) => issue.path === path)?.message ?? null
  const number = (key: 'input_tokens' | 'output_tokens' | 'overlap' | 'candidates', unit: string, hint: string, placeholder: string) => {
    const path = `catalog.unified.${key}` as const
    return <NumberField path={path} label={UNIFIED_LABELS[key]} hint={hint} unit={unit} value={shown[key]} placeholder={placeholder}
      edit={editor.numberEdits[path]} disabled={!custom} error={issueAt(path)} onText={editor.setNumber} />
  }
  const headings = shown.headings ?? defaults.headings
  const toggle = (
    <label className="flex items-center gap-2 text-[12px] text-ink">
      <input type="checkbox" role="switch" aria-checked={headings} checked={headings}
        data-setting="catalog.unified.headings" onChange={(event) => editor.setUnified('headings', event.target.checked)} />
      {UNIFIED_LABELS.headings}
    </label>
  )
  const reserves = Object.entries(defaults.reserves).map(([stage, tokens]) => `${stage} ${tokens.toLocaleString('en-US')}`).join(', ')
  const changed = JSON.stringify(unified ?? null) !== JSON.stringify(saved.extractionSettings.catalog?.unified ?? null)
  // One control per view, as for the other strategies: the dialog fits the viewport without an inner scroll area.
  const issue = focusIssue ? editor.settingsIssues.find((item) => item.path.startsWith('catalog.')) : undefined
  const pages = ([
    ['input_tokens', number('input_tokens', 'tokens, 512 or more; empty for Auto', 'The largest request of any call. Auto is the served context minus the reply reserve. A smaller ceiling splits the source into more requests; no source text is left out to fit.', 'Auto')],
    ['output_tokens', number('output_tokens', 'tokens, 64 or more; empty for the stage defaults', `Reserved for each reply and counted before the call; a cut-off reply never counts as complete. Stage defaults: ${reserves}. An entry reply may also use the context its input leaves (not with a native fields model); a value here caps every reply at it.`, 'Stage defaults')],
    ['overlap', number('overlap', 'source lines, 0 to 4', 'Neighboring lines shown again as context where the source is split. Each line is read as its own text once; a record continues across a split only when both sides say so.', String(defaults.overlap))],
    ['headings', toggle],
    ['candidates', number('candidates', 'excerpts, 1 to 1024', 'How many earlier excerpts each request measures against its budget, latest first. Older ones are left out without being measured; a value read behind an omitted excerpt stays a proposal.', String(32))],
  ] as const).map(([key, control]) => ({ path: `catalog.unified.${key}`, title: `Many records: ${UNIFIED_LABELS[key]}`, control }))
  return (
    <>
      <p className="text-[12px] text-ink">{custom ? settingsHeadline({ unified: method }) : `Service defaults, version ${method.defaults}`}</p>
      <SettingsViews label="Many-records setting" titles={[...pages.map((page) => page.title), 'Effective settings']}
        selected={pages.find((page) => page.path === issue?.path)?.title}>
        {pages.map((page) => <section key={page.path} aria-label={RECORD_SCOPE_WORDS.records.long} className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between gap-2">
            <h4 className="text-[12px] font-semibold text-ink">{RECORD_SCOPE_WORDS.records.long}</h4>
            {changed && <span className="text-[10.5px] font-semibold text-accent">Changed</span>}
            {explain(SECTION_TOPIC.unified, RECORD_SCOPE_WORDS.records.long)}
          </div>
          <p className="text-[11px] text-ink-faint">One method for every new extraction, single or batch, of documents that hold many records.</p>
          <fieldset disabled={!custom} className="flex min-w-0 flex-col gap-3">{page.control}</fieldset>
          {page.path === 'catalog.unified.candidates' && !headings &&
            <p className="text-[11px] text-ink-muted">Heading context is off, so no excerpt is measured or shown.</p>}
        </section>)}
        <section aria-label="Effective settings" className="flex flex-col gap-2">
          <h4 className="text-[12px] font-semibold text-ink">Effective settings</h4>
          <p className="text-[10.5px] text-ink-faint">Records and fields come from the template; models from the Models tab. Document-level fields remain unverified.</p>
          <p className="text-[11px] text-ink-muted">Values found inside a record keep their source links. Shared headings are checked separately; uncertain matches stay ungrounded.</p>
          <dl className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-3 gap-y-0.5 text-[11.5px] sm:grid-cols-[auto_1fr]">
            {unifiedLines(method).map((line) => [<dt key={`${line.label}-t`} className="text-ink-muted">{line.label}</dt>, <dd key={`${line.label}-d`} className="min-w-0 text-ink [overflow-wrap:anywhere]">{line.value}</dd>])}
          </dl>
          <p className="text-[11.5px] text-ink-muted">Each Extraction records the budgets it resolved from the served models before any call; a later change never alters it.</p>
          <details className="text-[11px] text-ink-muted">
            <summary className="cursor-pointer font-semibold text-ink">Technical details</summary>
            {editor.settingsIssues.some((issue) => issue.path.startsWith('catalog.'))
              ? <p>Fix the issues above to preview the request.</p>
              : (() => {
                const preview = resolvedExtractionMethod(
                  draft.extractionModels,
                  { catalog: draft.extractionSettings.catalog },
                  'CATALOG',
                  previousSettings,
                )
                return <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all font-mono">{JSON.stringify(
                  keiMethodOptions(extractionMethod('CATALOG', preview.models, preview.settings)), null, 2)}</pre>
              })()}
          </details>
        </section>
      </SettingsViews>
    </>
  )
}
