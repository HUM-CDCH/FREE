import type { ExtractionModelListing, ExtractionModelRole } from '../../shared/extraction.contract'

/** These are deployment registry keys. The instruction model's adapter and served model ID can vary. */
export function textOnlyModel(key: string | undefined, listing?: ExtractionModelListing | null) {
  return key === 'nuextract' || key === 'gliformer' || listing?.models.some(model => model.key === key && model.images === false) === true
}

// The deployment listing also serves historical text runs. PDF routes default to instruct even when
// the text fields role defaults to a dedicated template model.
export function pdfModelDefault(listing: ExtractionModelListing | null, role: ExtractionModelRole) {
  const key = listing?.defaults[role]
  return textOnlyModel(key) ? 'instruct' : key
}

export function pdfModelChoices(listing: ExtractionModelListing | null, role: ExtractionModelRole) {
  return listing?.models
    .filter(({ key, roles, images }) => roles.includes(role) && images !== false && !textOnlyModel(key))
    .map(({ key, repo, serving }) => ({ key, name: repo, serving })) ?? null
}
