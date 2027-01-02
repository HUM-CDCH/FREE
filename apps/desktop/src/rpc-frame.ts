import type { Readable, Writable } from 'node:stream'
import { z } from 'zod'

export const MAX_REQUEST_FRAME_BYTES = 16 * 1024 * 1024
export const MAX_REPLY_FRAME_BYTES = 150 * 1024 * 1024
export const OVERSIZED_PREFIX_BYTES = 4096

export const IPC_ERROR_CODES = new Set([
  'invalid_archive', 'migration_failed', 'compaction_failed', 'unsupported_version', 'backup_failed', 'restore_failed',
  'archive_busy', 'restart_required', 'recovery_required',
  'cancelled', 'invalid_request', 'request_too_large', 'schema_too_large', 'secret_in_message',
  'reasoning_model_required',
  'invalid_connection', 'connection_changed', 'connection_missing', 'credential_missing', 'config_conflict',
  'credential_rejected', 'keyring_unavailable', 'provider_unavailable', 'inference_timeout', 'context_exceeded',
  'codex_login_failed', 'model_not_found', 'incompatible_schema', 'vision_unsupported', 'claude_not_installed',
  'codex_not_installed', 'codex_update_required', 'codex_corrupted', 'codex_unsupported_target', 'codex_runtime_busy',
  'codex_offer_changed', 'codex_download_failed', 'codex_download_timeout', 'codex_source_rejected',
  'codex_integrity_failed', 'codex_archive_invalid', 'codex_disk_full', 'codex_unsafe_path',
  'codex_platform_blocked', 'codex_remove_failed',
  'download_busy', 'layout_missing', 'ocr_missing', 'conversion_failed', 'invalid_schema', 'missing_scope', 'duplicate',
  'sample_required', 'schema_unapproved', 'stale_schema', 'source_missing',
  'schema_not_ready_to_stabilise', 'revision_conflict', 'extraction_schema_has_extractions',
  'merge_input_too_large', 'model_output_truncated', 'invalid_model_output', 'schema_import_failed', 'unknown_operation',
  'unknown_call', 'request_conflict', 'draining', 'save_failed', 'xlsx_cell_too_long',
  'project_busy', 'unknown_project', 'invalid_pdf', 'invalid_pdf_size', 'filename_too_long', 'unknown_schema', 'invalid_source',
  'review_changed', 'unknown_extraction', 'unreviewed_values', 'extraction_not_drained', 'terminal_extraction', 'invalid_edit',
  'method_changed', 'invalid_extraction_method',
  'control_conflict', 'selection_invalid', 'selection_pending', 'parsed_document_unavailable',
  'invalid_command', 'invalid_budget', 'invalid_answer', 'reader_failed', 'stale_source', 'source_incomplete',
  'invalid_spreadsheet', 'spreadsheet_conflict', 'spreadsheet_changed', 'spreadsheet_conflict_reserved', 'spreadsheet_depth',
  'spreadsheet_no_fields',
  'invalid_selection', 'attempt_conflict', 'operation_not_ready', 'not_found',
  'invalid_batch_selection', 'document_busy', 'unknown_batch', 'unknown_ingestion',
  'interrupted', 'source_changed',
])

export type RpcHandler = (method: string, params: unknown) => Promise<unknown>

function isWs(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n'
}

/**
 * Extracts a top-level JSON `"id"` positive safe integer from a bounded prefix of an oversized
 * NDJSON request frame, ignoring any nested `"id"` properties inside `"params"` or strings.
 */
export function extractTopLevelRequestId(prefix: Uint8Array): number | null {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(prefix)
  let i = 0
  while (i < text.length && isWs(text[i]!)) i++
  if (text[i] !== '{') return null
  i++
  let depth = 1
  let expectKey = true
  while (i < text.length && depth > 0) {
    const ch = text[i]!
    if (ch === '"') {
      const start = i
      i++
      let escaped = false
      while (i < text.length) {
        const c = text[i]!
        if (escaped) {
          escaped = false
        } else if (c === '\\') {
          escaped = true
        } else if (c === '"') {
          i++
          break
        }
        i++
      }
      // Unterminated string at end of prefix.
      if (i > text.length || text[i - 1] !== '"') return null
      if (depth === 1 && expectKey) {
        let j = i
        while (j < text.length && isWs(text[j]!)) j++
        if (text[j] !== ':') return null
        let key: unknown
        try { key = JSON.parse(text.slice(start, i)) } catch { return null }
        j++
        while (j < text.length && isWs(text[j]!)) j++
        if (key === 'id') {
          const numStart = j
          while (j < text.length && text[j]! >= '0' && text[j]! <= '9') j++
          if (j === numStart || j >= text.length) return null
          const delim = text[j]!
          if (delim !== ',' && delim !== '}' && !isWs(delim)) return null
          const rawDigits = text.slice(numStart, j)
          if (rawDigits.length > 1 && rawDigits[0] === '0') return null
          const parsed = Number(rawDigits)
          return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null
        }
        expectKey = false
        i = j
        continue
      }
      continue
    }
    if (ch === '{' || ch === '[') depth++
    else if (ch === '}' || ch === ']') depth--
    else if (ch === ',' && depth === 1) expectKey = true
    i++
  }
  return null
}

function collectPrefix(pieces: readonly Buffer[], extra: Buffer, maxBytes: number): Buffer {
  const out: Buffer[] = []
  let remaining = maxBytes
  for (const part of pieces) {
    if (remaining <= 0) break
    if (part.length <= remaining) {
      out.push(part)
      remaining -= part.length
    } else {
      out.push(part.subarray(0, remaining))
      remaining = 0
    }
  }
  if (remaining > 0 && extra.length > 0) {
    out.push(extra.length <= remaining ? extra : extra.subarray(0, remaining))
  }
  return Buffer.concat(out)
}

export function sliceUtf16Safe(text: string, maxLength: number): string {
  if (maxLength <= 0) return ''
  if (text.length <= maxLength) return text
  const code = text.charCodeAt(maxLength - 1)
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? maxLength - 1 : maxLength)
}

function sanitizeWellFormed(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return value.isWellFormed() ? value : value.toWellFormed()
  if (!value || typeof value !== 'object') return value
  if (seen.has(value)) return value
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return sanitizeWellFormed((value as { toJSON(): unknown }).toJSON(), seen)
  }
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      let changed = false
      const out = new Array<unknown>(value.length)
      for (let i = 0; i < value.length; i++) {
        const item = value[i]
        const clean = sanitizeWellFormed(item, seen)
        if (clean !== item) changed = true
        out[i] = clean
      }
      return changed ? out : value
    }
    const record = value as Record<string, unknown>
    let changed = false
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(record)) {
      const cleanKey = k.isWellFormed() ? k : k.toWellFormed()
      const cleanVal = sanitizeWellFormed(v, seen)
      if (cleanKey !== k || cleanVal !== v) changed = true
      out[cleanKey] = cleanVal
    }
    return changed ? out : value
  } finally {
    seen.delete(value)
  }
}

/**
 * Serializes an IPC JSON line guaranteeing zero lone UTF-16 surrogates in both string values
 * and object keys so Rust's `serde_json` UTF-8 bridge can never crash on unpaired surrogates.
 */
export function stringifyIpcLine(payload: unknown): string {
  const raw = JSON.stringify(payload, (_k, v) => (typeof v === 'string' && !v.isWellFormed() ? v.toWellFormed() : v))
  if (typeof raw === 'string' && /\\u[dD][89aAbBcCdDeEfF][0-9a-fA-F]{2}/.test(raw)) {
    return JSON.stringify(sanitizeWellFormed(payload))
  }
  return raw
}

function writeLine(output: Writable, line: string): Promise<void> {
  return new Promise<void>(resolve => {
    output.write(line + '\n', () => resolve())
  })
}

// Queue.resume still reports these failures as phrases. Use the same codes as the extraction controls.
const resumeErrors = new Map([
  ['Cannot resume extraction', 'invalid_command'],
  ['Incompatible selection', 'selection_invalid'],
])

/** Only public codes may cross IPC, including failures nested in a successful batch response. */
export function ipcErrorCode(reason: unknown): string | undefined {
  if (reason instanceof z.ZodError) return 'invalid_request'
  if (!(reason instanceof Error) || typeof reason.message !== 'string') return
  const code = resumeErrors.get(reason.message) ?? reason.message.toLowerCase().replaceAll(' ', '_')
  return IPC_ERROR_CODES.has(code) ? code : undefined
}

export async function replyRpc(
  call: RpcHandler,
  output: Writable,
  id: number,
  method: unknown,
  params: unknown,
  maxReplyBytes = MAX_REPLY_FRAME_BYTES,
): Promise<void> {
  let line: string
  try {
    if (typeof method !== 'string') throw Error('invalid_request')
    const result = await call(method, params)
    line = stringifyIpcLine({ id, result: result ?? null })
    if (Buffer.byteLength(line) >= maxReplyBytes) line = JSON.stringify({ id, error: 'result_too_large' })
  } catch (reason) {
    const error = ipcErrorCode(reason) ?? 'operation_failed'
    line = JSON.stringify({ id, error })
  }
  await writeLine(output, line)
}

export async function serveRpc(
  input: Readable,
  output: Writable,
  call: RpcHandler,
  options?: {
    maxRequestBytes?: number
    maxReplyBytes?: number
    onAbortDrain?: () => void
    drainTimeoutMs?: number
  },
): Promise<void> {
  const maxRequestBytes = options?.maxRequestBytes ?? MAX_REQUEST_FRAME_BYTES
  const maxReplyBytes = options?.maxReplyBytes ?? MAX_REPLY_FRAME_BYTES
  const drainTimeoutMs = options?.drainTimeoutMs ?? 2000
  const pending = new Map<number, Promise<void>>()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pieces: Buffer[] = []
  let size = 0
  let discarding = false
  let oversizedId: number | null = null

  const enqueueOversizedReply = async (id: number | null) => {
    if (id !== null && !pending.has(id)) {
      const task = writeLine(output, JSON.stringify({ id, error: 'request_too_large' }))
        .finally(() => pending.delete(id))
      pending.set(id, task)
      if (pending.size >= 64) await Promise.race(pending.values())
    }
  }

  output.on('error', () => input.destroy())
  try {
    for await (const rawChunk of input) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
      let start = 0
      while (start < chunk.length) {
        const end = chunk.indexOf(10, start)
        if (discarding) {
          if (end === -1) break
          const replyId = oversizedId
          discarding = false
          oversizedId = null
          start = end + 1
          await enqueueOversizedReply(replyId)
          continue
        }
        const piece = chunk.subarray(start, end === -1 ? undefined : end)
        if (size + piece.length > maxRequestBytes) {
          const prefix = collectPrefix(pieces, piece, OVERSIZED_PREFIX_BYTES)
          const parsedId = extractTopLevelRequestId(prefix)
          const replyId = parsedId !== null && !pending.has(parsedId) ? parsedId : null
          pieces = []
          size = 0
          if (end === -1) {
            discarding = true
            oversizedId = replyId
            break
          }
          start = end + 1
          await enqueueOversizedReply(replyId)
          continue
        }
        size += piece.length
        pieces.push(piece)
        if (end === -1) break
        const frame = JSON.parse(decoder.decode(Buffer.concat(pieces, size)))
        const { id, method, params } = frame
        if (!Number.isSafeInteger(id) || id < 1 || pending.has(id)) throw Error()
        const valid = Object.keys(frame).every(k => k === 'id' || k === 'method' || k === 'params')
        pending.set(
          id,
          replyRpc(call, output, id, valid ? method : null, params, maxReplyBytes)
            .finally(() => pending.delete(id)),
        )
        if (pending.size >= 64) await Promise.race(pending.values())
        pieces = []
        size = 0
        start = end + 1
      }
    }
    if (size || discarding) throw Error()
  } finally {
    // The Rust host normally drains before EOF. A broken pipe must not keep Python or a provider alive.
    const cutoff = setTimeout(() => options?.onAbortDrain?.(), drainTimeoutMs)
    try {
      const [drained] = await Promise.allSettled([call('drain', {}), ...pending.values()])
      if (drained.status === 'rejected') throw Error()
    } finally { clearTimeout(cutoff) }
  }
}
