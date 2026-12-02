import type { RecordScope } from 'extraction/schema'

/**
 * How Studio names a Record Scope to the researcher: by how many records one document holds, never by the internal
 * names Article (`document`) and Catalog (`records`), which stay the code's and the docs'.
 */
export const RECORD_SCOPE_WORDS: Record<RecordScope, Readonly<{ short: string; long: string; perDocument: string; hint: string }>> = {
  document: {
    short: 'One record',
    long: 'One record per document',
    perDocument: 'One per document',
    hint: 'The whole document is described once, as a single record',
  },
  records: {
    short: 'Many records',
    long: 'Many records per document',
    perDocument: 'Many per document',
    hint: 'Each entry in the document (a row, an item, a person) becomes its own record',
  },
}

/** The choice, asked. */
export const RECORD_SCOPE_QUESTION = 'Does each document hold one record, or many?'
/** What is missing while it is not chosen, said before what it blocks. */
export const CHOOSE_RECORD_SCOPE = 'Choose whether each document holds one record or many'
