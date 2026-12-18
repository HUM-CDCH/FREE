import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { DownloadIcon, PdfIcon, TrashIcon } from './projectIcons'

type Source = {
  sourceDocumentId: string
  name: string
  createdAt?: string
  pageCount?: number | null
  note?: string
  reprocessing?: boolean
}

type Picker =
  | { open: () => void }
  | { addFiles: (files: readonly File[]) => void }

export default function ProjectSources({
  documents, picker, inputRef, controls, status, notices, pending, onOpen, onReprocess, onDownload, onDelete,
}: {
  documents?: readonly Source[]
  picker: Picker
  inputRef?: RefObject<HTMLInputElement | null>
  controls: ReactNode
  status?: string
  notices?: ReactNode
  pending?: ReactNode
  onOpen: (source: Source) => void
  onReprocess: (source: Source) => void
  onDownload?: (id: string, name: string) => void
  onDelete?: (source: Source, trigger: HTMLElement | null) => void
}) {
  const [dragging, setDragging] = useState(false)
  const [filter, setFilter] = useState('')
  const [sort, setSort] = useState<'newest' | 'oldest' | 'name'>('newest')
  const sourceListRef = useRef<HTMLUListElement>(null)

  useEffect(() => {
    const closeOtherMenus = (event: PointerEvent) => {
      const openMenus = sourceListRef.current?.querySelectorAll('details[open]')
      openMenus?.forEach((details) => {
        if (!details.contains(event.target as Node)) {
          details.removeAttribute('open')
        }
      })
    }
    document.addEventListener('pointerdown', closeOtherMenus)
    return () => document.removeEventListener('pointerdown', closeOtherMenus)
  }, [])

  const needle = filter.trim().toLocaleLowerCase()
  const sourceDocuments = documents?.filter(({ name }) => name.toLocaleLowerCase().includes(needle)) ?? []
  if (sort === 'name') sourceDocuments.sort((a, b) => a.name.localeCompare(b.name))
  else if (sourceDocuments[0]?.createdAt) {
    sourceDocuments.sort((a, b) => {
      const difference = Date.parse(a.createdAt!) - Date.parse(b.createdAt!)
      return sort === 'oldest' ? difference : -difference
    })
  } else if (sort === 'newest') sourceDocuments.reverse() // Local sources are stored in admission order.

  const dropClass = `flex cursor-pointer flex-col items-center gap-1 rounded-lg border border-dashed px-6 py-8 text-center outline-none transition-colors focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/40 ${
    dragging
      ? 'border-accent bg-accent-soft'
      : 'border-line-strong hover:border-accent'
  }`
  const label = (
    <span id="project-source-drop-label" className="text-sm font-semibold text-ink">
      Drop PDFs here or browse
    </span>
  )
  return (
    <div id="project-sources-panel" role="region" aria-label="Documents">
      {status !== undefined && <p className="sr-only" role="status" aria-atomic="true">{status}</p>}
      {'open' in picker ? (
        <button type="button" className={dropClass + ' w-full'} onClick={picker.open}>{label}</button>
      ) : (
        <label
          className={dropClass}
          onDragEnter={(event) => {
            event.preventDefault()
            setDragging(true)
          }}
          onDragOver={(event) => event.preventDefault()}
          onDragLeave={(event) => {
            const next = event.relatedTarget
            if (
              !(next instanceof Node) ||
              !event.currentTarget.contains(next)
            )
              setDragging(false)
          }}
          onDrop={(event) => {
            event.preventDefault()
            setDragging(false)
            // The server owns file validation so invalid uploads remain
            // visible, retryable failures instead of disappearing here.
            picker.addFiles(Array.from(event.dataTransfer.files))
          }}
        >
          {label}
          <input
            ref={inputRef}
            className="sr-only"
            type="file"
            accept=".pdf,application/pdf"
            aria-labelledby="project-source-drop-label"
            multiple
            onChange={(event) => {
              const files = Array.from(event.target.files ?? [])
              event.target.value = ''
              picker.addFiles(files)
            }}
          />
        </label>
      )}
      {controls}

      <div className="mt-3 flex items-center gap-3">
        <div className="relative min-w-0 flex-1">
          <svg
            aria-hidden="true"
            className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-faint"
            width="14"
            height="14"
            viewBox="0 0 20 20"
            fill="none"
          >
            <circle
              cx="8.5"
              cy="8.5"
              r="5.5"
              stroke="currentColor"
              strokeWidth="1.5"
            />
            <path
              d="m13 13 4 4"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
          <input
            className="h-9 w-full rounded-md border border-line bg-surface pl-9 pr-3 text-xs text-ink outline-none placeholder:text-ink-faint focus-visible:border-accent"
            type="search"
            aria-label="Filter sources"
            placeholder="Filter sources"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        </div>
        <select
          className="h-9 shrink-0 rounded-md border border-line bg-surface px-3 text-xs text-ink outline-none hover:border-line-strong focus-visible:border-accent"
          aria-label="Sort sources"
          value={sort}
          onChange={(event) => setSort(event.target.value as typeof sort)}
        >
          <option value="newest">Newest</option>
          <option value="oldest">Oldest</option>
          <option value="name">Name</option>
        </select>
      </div>
      {notices}
      {(pending || documents) && (
        <ul className="divide-y divide-line" ref={sourceListRef}>
          {pending}
          {sourceDocuments.map((document) => (
            <li
              className="flex items-center px-1 py-3"
              key={document.sourceDocumentId}
            >
              <button
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left outline-none transition-colors hover:bg-line/20"
                type="button"
                onClick={() => onOpen(document)}
              >
                <PdfIcon />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-semibold text-ink" title={document.name}>
                    {document.name}
                  </span>
                  {(document.createdAt || document.pageCount != null || document.note) && (
                    <span className="block text-[11px] text-ink-faint">
                      {document.pageCount != null && (
                        <>
                          {document.pageCount} {document.pageCount === 1 ? 'page' : 'pages'}
                          {document.createdAt && ' · '}
                        </>
                      )}
                      {document.createdAt && new Date(document.createdAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}
                      {document.note}
                    </span>
                  )}
                </span>
              </button>
              <details className="relative ml-2 shrink-0">
                <summary
                  className="flex size-8 cursor-pointer list-none items-center justify-center rounded-md text-ink-muted outline-none transition-colors hover:bg-line/60 hover:text-ink [&::-webkit-details-marker]:hidden"
                  aria-label={`Actions for ${document.name}`}
                >
                  <span aria-hidden="true">•••</span>
                </summary>
                <div className="absolute right-0 top-9 z-10 w-36 rounded-2xl bg-ink p-1.5 text-xs text-white shadow-lg">
                  {onDownload && <button
                    className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left hover:bg-white/10 focus-visible:bg-white/10 focus-visible:outline-none"
                    type="button"
                    aria-label={`Download ${document.name}`}
                    onClick={(event) => {
                      event.currentTarget
                        .closest('details')
                        ?.removeAttribute('open')
                      onDownload(document.sourceDocumentId, document.name)
                    }}
                  >
                    <DownloadIcon />
                    Download
                  </button>}
                  <button
                    className="flex w-full rounded-xl px-3 py-2 text-left hover:bg-white/10"
                    type="button"
                    disabled={document.reprocessing}
                    aria-label={`Reprocess ${document.name}`}
                    onClick={(event) => {
                      event.currentTarget
                        .closest('details')
                        ?.removeAttribute('open')
                      onReprocess(document)
                    }}
                  >
                    {document.reprocessing ? 'Reprocessing…' : 'Reprocess'}
                  </button>
                  {onDelete && <button
                    className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-danger hover:bg-white/10 focus-visible:bg-white/10 focus-visible:outline-none"
                    type="button"
                    disabled={document.reprocessing}
                    aria-label={`Delete Source Document ${document.name}`}
                    onClick={(event) => {
                      const details = event.currentTarget.closest('details')
                      details?.removeAttribute('open')
                      onDelete(document, details?.querySelector('summary') ?? null)
                    }}
                  >
                    <TrashIcon />
                    Delete
                  </button>}
                </div>
              </details>
            </li>
          ))}
        </ul>
      )}
      {documents && sourceDocuments.length === 0 && !pending &&
        (filter ? (
          <p className="py-8 text-center text-xs text-ink-muted [overflow-wrap:anywhere]">
            No sources match “{filter}”.
          </p>
        ) : (
          <p className="py-8 text-center text-xs text-ink-muted">
            No Source Documents yet. Drop PDFs above to get started.
          </p>
        ))}
    </div>
  )
}
