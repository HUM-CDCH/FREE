import { Channel, invoke } from '@tauri-apps/api/core'

export type Ticket = { ticket: number; name: string }

export function call<T>(method: string, params: object = {}) {
  return invoke<T>('api', { method, params })
}

export function onDrop(receive: (files: Ticket[]) => void) {
  const channel = new Channel<Ticket[]>()
  channel.onmessage = receive
  return invoke<void>('on_drop', { channel })
}

export async function readPdf(id: string) {
  return new Uint8Array(await invoke<ArrayBuffer>('pdf', { id }))
}

export async function onFlushBeforeQuit(handler: (id: string) => void | Promise<void>): Promise<() => void> {
  if (
    typeof window === 'undefined'
    || !('__TAURI_INTERNALS__' in window)
    || !('__TAURI_EVENT_PLUGIN_INTERNALS__' in window)
  ) return () => {}
  try {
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
  } catch {
    return () => {}
  }
}

export function ackQuitFlush(id: string, ok = true) {
  return invoke<void>('quit_flush_ack', { id, ok })
}
