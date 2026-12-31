import { z } from 'zod'
import { rejectEcho } from './transport.ts'

const projection = z.strictObject({
  values: z.record(z.string(), z.unknown()),
  open: z.array(z.array(z.union([z.string(), z.int().nonnegative()])).max(128)).max(512),
})

export type FieldPreview = z.output<typeof projection> & { capture: string; record: number | null }
export type PreviewScreen = (texts: readonly string[]) => Promise<boolean>

function strings(value: unknown, out: string[], depth = 0) {
  if (depth > 128) throw Error('invalid_preview')
  if (typeof value === 'string') out.push(value)
  else if (value && typeof value === 'object') {
    for (const [k, item] of Object.entries(value)) {
      if (!Array.isArray(value)) out.push(k)
      strings(item, out, depth + 1)
    }
  }
}

// One per dispatch round. Parallel calls share one reader pipe, so serialize
// projection frames and finish them before sending the ordinary answered frame.
// Each call holds at most one queued frame plus its unflushed suffix.
export class PreviewRound {
  private tail = Promise.resolve()
  private readonly visible = new Map<string, FieldPreview>()

  constructor(
    private readonly running: () => boolean,
    private readonly exchange: (key: string, delta: string) => Promise<unknown>,
    private readonly screen: PreviewScreen,
    private readonly publish: () => void,
  ) {}

  get fields() { return [...this.visible.values()] }
  drain() { return this.tail }

  listen(key: string, record: number | null) {
    let closed = false
    let queued = false
    let text = ''
    let sent = 0
    const start = performance.now()
    let next = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const close = () => {
      closed = true
      clearTimeout(timer)
      text = ''
      if (this.visible.delete(key)) this.publish()
    }
    const flush = async () => {
      if (closed || !this.running()) return
      const prefix = text
      // Check the joined prefix, including JSON escapes and split credentials,
      // before sending any bytes to Python. Check resolved source text as well.
      const input = [prefix]
      rejectEcho(prefix, undefined, input)
      if (await this.screen(input)) return close()
      if (closed || !this.running()) return
      const response = await this.exchange(key, prefix.slice(sent))
      sent = prefix.length
      if (closed || !this.running()) return
      const view = projection.parse(response)
      const content: string[] = []
      strings(view, content)
      if (await this.screen(content)) return close()
      if (closed || !this.running()) return
      this.visible.set(key, { capture: key, record, ...view })
      this.publish()
    }
    const schedule = () => {
      timer = undefined
      if (closed || queued || text.length === sent) return
      const wait = Math.ceil(next - performance.now())
      if (wait > 0) {
        timer = setTimeout(schedule, wait)
        timer.unref()
        return
      }
      queued = true
      this.tail = this.tail.then(flush).catch(close).finally(() => {
        queued = false
        const now = performance.now()
        next = now + (now - start < 5_000 ? 250 : 1_000)
        if (!this.running()) close()
        else schedule()
      })
    }
    return {
      close,
      onFieldText: (delta: string) => {
        if (closed) return
        if (text.length + delta.length > 256 * 1024) return close()
        text += delta
        if (!timer) schedule()
      },
    }
  }
}
