import {browserStudioPath} from './studioUrl'

/** Opening the next document keeps review progress on the trial or batch that owns it. */
export function reviewDocumentRoute(
  projectContextId: string,
  target: { sourceDocumentId: string; extractionId: string; batchExtractionId: string | null },
) {
  const { sourceDocumentId, extractionId, batchExtractionId } = target
  return { kind: 'document' as const, projectContextId, sourceDocumentId, extractionId, fromBatchExtractionId: batchExtractionId ?? undefined }
}

export type SavedCorrectionLink={extractionId:string;valueId:string;snapshotVersion:number;feedbackVersion:number}

/** A historical review link selects both immutable result and decision cuts. */
export function savedCorrectionHref(projectId:string,sourceDocumentId:string,correction:SavedCorrectionLink):string {
  const query=new URLSearchParams({extractionId:correction.extractionId,value:correction.valueId,
    snapshotVersion:String(correction.snapshotVersion),feedbackVersion:String(correction.feedbackVersion)})
  return browserStudioPath(`/projects/${projectId}/documents/${sourceDocumentId}?${query}`)
}

export type SavedReviewCut={snapshotVersion:number;feedbackVersion:number}

/** A reviewed extraction can belong to a previous reading of this document. Never
 * replace its named result and decision versions with the live page's versions. */
export function latestReviewedMenuItems(
  reviewed: { extractionId: string; sourceRepresentationRevisionId: string; finalizedReview: SavedReviewCut | null } | null | undefined,
  sourceRepresentationId: string,
  open: (extractionId: string, cut?: SavedReviewCut) => void,
) {
  if (!reviewed || reviewed.sourceRepresentationRevisionId === sourceRepresentationId) return undefined
  const { extractionId, finalizedReview } = reviewed
  return [{
    label: 'Open latest reviewed',
    onSelect: () => open(extractionId, finalizedReview
      ? { snapshotVersion: finalizedReview.snapshotVersion, feedbackVersion: finalizedReview.feedbackVersion }
      : undefined),
  }]
}

/** The explicit result/decision cut a document route names, if both are valid. */
export function savedReviewCut(search:string):SavedReviewCut|null {
  const query=new URLSearchParams(search),snapshot=query.get('snapshotVersion'),feedback=query.get('feedbackVersion')
  if(!snapshot||!feedback||!/^\d+$/.test(snapshot)||!/^\d+$/.test(feedback))return null
  const snapshotVersion=Number(snapshot),feedbackVersion=Number(feedback)
  return Number.isSafeInteger(snapshotVersion)&&snapshotVersion>0&&Number.isSafeInteger(feedbackVersion)
    ?{snapshotVersion,feedbackVersion}:null
}
