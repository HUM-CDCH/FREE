import type { ArticleSettings } from 'extraction/extraction-method'

/** An omitted pin selects its historical reader. Row blocks require the v2 source-spans reader. */
export function supportsDesktopArticlePins(article: ArticleSettings): boolean {
  return (
    article.reading !== 'source_batch' &&
    (article.batches_version === undefined || article.batches_version === 2) &&
    (article.row_blocks === undefined ||
      (article.row_blocks === 'auto' && article.reading === 'source_spans' && article.batches_version === 2))
  )
}
