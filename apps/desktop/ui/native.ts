import { Channel, invoke } from '@tauri-apps/api/core'

export type Ticket = { ticket: number; name: string }

function sanitizeUtf16String(value: string): string {
  if (typeof value.toWellFormed === 'function') return value.toWellFormed()
  return value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
}

/**
 * Recursively replaces any lone UTF-16 surrogates in outgoing IPC strings, arrays, and plain-object
 * keys/values so WebView requests never fail Rust UTF-8 deserialization (`main.rs`).
 */
export function sanitizeForIpc<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value === 'string') return sanitizeUtf16String(value) as T
  if (!value || typeof value !== 'object') return value
  if (seen.has(value)) return value
  if (Array.isArray(value)) {
    seen.add(value)
    return value.map(item => sanitizeForIpc(item, seen)) as T
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  seen.add(value)
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[sanitizeUtf16String(key)] = sanitizeForIpc(entry, seen)
  }
  return out as T
}

export function call<T>(method: string, params: object = {}) {
  return invoke<T>('api', { method: sanitizeUtf16String(method), params: sanitizeForIpc(params) })
}

export function onDrop(receive: (files: Ticket[]) => void) {
  const channel = new Channel<Ticket[]>()
  channel.onmessage = receive
  return invoke<void>('on_drop', { channel })
}

export async function readPdf(id: string) {
  return new Uint8Array(await invoke<ArrayBuffer>('pdf', { id: sanitizeUtf16String(id) }))
}

export async function onFlushBeforeQuit(handler: (id: string) => void | Promise<void>): Promise<() => void> {
  if (
    typeof window === 'undefined'
    || !('__TAURI_INTERNALS__' in window)
    || !('__TAURI_EVENT_PLUGIN_INTERNALS__' in window)
  ) return () => {}
  const { listen } = await import('@tauri-apps/api/event')
  const stop = await listen<string | { id?: string }>('free://flush-before-quit', event => {
    const payload = event.payload
    const id = typeof payload === 'string'
      ? payload
      : (payload && typeof payload === 'object' && typeof payload.id === 'string' ? payload.id : '')
    void handler(id)
  })
  return () => {
    try {
      stop()
    } catch {
      // Ignore teardown errors when native event internals are absent.
    }
  }
}

export function ackQuitFlush(id: string, ok = true) {
  return invoke<void>('quit_flush_ack', { id: sanitizeUtf16String(id), ok })
}
