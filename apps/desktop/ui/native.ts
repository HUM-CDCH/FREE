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
