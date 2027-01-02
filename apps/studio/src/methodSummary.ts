import {
  canonicalArticle, REFERENCE_ARTICLE, UNIFIED_CATALOG_DEFAULTS, UNIFIED_PREFERENCE_KEYS, type ActiveSettings, type UnifiedCatalogSettings,
} from 'extraction/extraction-method'
import type { ExtractionModelChoice, ExtractionModelListing, ExtractionModelRole } from '../shared/extraction.contract'
import type { ProviderConfigExtractionModelCopy } from './providerConfigApi'
import { pdfModelDefault } from './providerConfig/pdfModels'
import { DEPLOYMENT_CONNECTION_IDS, type DeploymentModels } from '../shared/modelConfig.contract'
import { VLLM_RECOVERY_NOTICE } from '../shared/providerCatalog'
import {
  ARTICLE_SECTIONS, CONTROL_LABELS, describeArticleValue, effectiveSummary,
} from './providerConfig/advancedSettings'

/** How a start view describes a method: one headline, and a line per setting. Words only. */
export type MethodLine = Readonly<{ label: string; value: string }>

const amount = (value: number | undefined, unit: string) => (value === undefined ? 'service default' : `${value.toLocaleString('en-US')} ${unit}`)

export function methodLines(settings: ActiveSettings): readonly MethodLine[] {
  if ('reader' in settings) return [
    { label: 'Input', value: 'Page images from the original PDF' },
    { label: 'Reasoning', value: 'The reasoning model receives pages for independent checks of derived values.' },
    { label: 'Evidence', value: 'Matching words are highlighted on the page when they can be located.' },
  ]
  if ('article' in settings) {
    const article = settings.article
    return ARTICLE_SECTIONS.flatMap(({ keys }) => keys)
      .filter((key) => !(key === 'context_tokens' && article.context === 'full'))
      .map((key) => ({ label: CONTROL_LABELS[key], value: describeArticleValue(article, key) }))
  }
  return unifiedLines(settings.unified)
}

/** The unified Catalog's five controls, each as requested: a value left to the defaults says so. */
export function unifiedLines(unified: UnifiedCatalogSettings): readonly MethodLine[] {
  const defaults = UNIFIED_CATALOG_DEFAULTS[unified.defaults]
  const onOff = (value: boolean | undefined, fallback: boolean) =>
    value === undefined ? `service default (${fallback ? 'on' : 'off'})` : value ? 'On' : 'Off'
  return [
    { label: UNIFIED_LABELS.input_tokens, value: unified.input_tokens === undefined ? 'Auto (served context minus the reply reserve)' : amount(unified.input_tokens, 'tokens') },
    { label: UNIFIED_LABELS.output_tokens, value: unified.output_tokens === undefined ? 'service defaults per stage; an entry reply may use the rest of the context (not with a native fields model)' : amount(unified.output_tokens, 'tokens') },
    { label: UNIFIED_LABELS.overlap, value: unified.overlap === undefined ? `service default (${defaults.overlap} source line)` : `${unified.overlap} source line${unified.overlap === 1 ? '' : 's'}` },
    { label: UNIFIED_LABELS.headings, value: onOff(unified.headings, defaults.headings) },
    { label: UNIFIED_LABELS.candidates, value: unified.candidates === undefined ? `service default (${32} excerpts)` : `${unified.candidates} excerpt${unified.candidates === 1 ? '' : 's'}` },
  ]
}

export const UNIFIED_LABELS = {
  input_tokens: 'Input token ceiling', output_tokens: 'Reply token reserve', overlap: 'Window overlap',
  headings: 'Heading context', candidates: 'Heading excerpts measured',
} as const

export function settingsHeadline(settings: ActiveSettings): string {
  if ('reader' in settings) return 'PDF page reader'
  if ('unified' in settings) {
    const custom = UNIFIED_PREFERENCE_KEYS.some(key => settings.unified[key] !== undefined)
    return `Many records per document, defaults version ${settings.unified.defaults}${custom ? ' with custom settings' : ''}`
  }
  const defaults = JSON.stringify(canonicalArticle(settings.article)) === JSON.stringify(canonicalArticle(REFERENCE_ARTICLE))
  return `${defaults ? 'Service defaults · ' : ''}${effectiveSummary(settings.article)}`
}

export function modelsLine(
  models: ExtractionModelChoice | null,
  deployment?: DeploymentModels,
  listing: ExtractionModelListing | null = null,
  host?: ProviderConfigExtractionModelCopy,
): string {
  const name = (role: ExtractionModelRole) => {
    const key = models?.[role] ?? pdfModelDefault(listing, role)
    if (host?.labelForKey) return host.labelForKey(key, listing, { role })
    return listing?.models.find(model => model.key === key)?.repo ?? key ?? 'deployment default'
  }
  const fields = name('fields')
  const reasoning = host?.reasoningFollowsFields && !models?.reasoning ? fields : name('reasoning')
  const destinations = `Field values: ${fields} · Reasoning: ${reasoning}`
  const instruct = (!models?.fields || models.fields === 'instruct') &&
    deployment?.connections.some(c => c.id === DEPLOYMENT_CONNECTION_IDS.instruct && c.provider === 'vllm')
  return instruct ? `${destinations} · ${VLLM_RECOVERY_NOTICE}` : destinations
}
