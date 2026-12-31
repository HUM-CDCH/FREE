import { isDeepStrictEqual } from 'node:util'

/** Count only structural JSON whitespace. Escapes and quoted strings may cross SSE events.
 * Keep in sync with captured_provider._WhitespaceRunGuard and calls._cut_off. */
export class JsonWhitespace {
  private quoted = false
  private escaped = false
  private run = 0
  private spaces = 0
  private characters = 0
  loop = false

  feed(text: string) {
    for (const char of text) {
      this.characters++
      if (this.quoted) {
        if (this.escaped) this.escaped = false
        else if (char === '\\') this.escaped = true
        else if (char === '"') this.quoted = false
      } else if (' \t\r\n'.includes(char)) {
        this.spaces++
        if (++this.run >= 256) this.loop = true
      } else {
        this.quoted = char === '"'
        this.run = 0
      }
    }
    return this
  }

  get dominated() { return this.characters > 0 && this.spaces * 2 >= this.characters }
}

/** llm.parse_json permits verbatim controls inside copied PDF strings. Leave the raw
 * response intact for token offsets, validation by the reader and replay. */
export function parseExtractionJson(raw: string): any {
  try { return JSON.parse(raw) } catch {
    // An unanchored trailing \s+ scan can be quadratic on a long run before
    // invalid JSON. Only trim the four JSON whitespace characters.
    let end = raw.length
    while (end && ' \t\r\n'.includes(raw[end - 1]!)) end--
    const text = raw.slice(0, end).replace(/^[ \t\r\n]*(?:<think>[\s\S]*?<\/think>[ \t\r\n]*)?/, '')
      .replace(/^```(?:json)?|```$/g, '')
    let quoted = false, start = 0
    const pieces: string[] = []
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '"') quoted = !quoted
      else if (quoted && text[i] === '\\') i++
      else if (quoted && text.charCodeAt(i) < 32) {
        pieces.push(text.slice(start, i), JSON.stringify(text[i]).slice(1, -1))
        start = i + 1
      }
    }
    return JSON.parse(pieces.length ? pieces.join('') + text.slice(start) : text)
  }
}

type ItemFrame = { array: false; chunk: number; offset: number } |
  { array: true; last?: unknown; count: number; bytes: number; occurrences?: number }

function normalized(value: string) {
  return value.normalize('NFC').replace(/[\p{White_Space}\u001c-\u001f]+/gu, ' ').replace(/^ | $/g, '')
}

/** Same adjacent-item rule as captured_provider._ItemRepetitionGuard, applied before
 * exposing a streamed delta. String offsets into chunks avoid copying every prefix. */
export function repeatedCatalogItems(user: string) {
  const source = normalized(user)
  const stack: ItemFrame[] = []
  const chunks: string[] = []
  let quoted = false, escaped = false

  function repeated(frame: Extract<ItemFrame, { array: true }>, raw: string): boolean {
    let item
    try { item = parseExtractionJson(raw) } catch { frame.last = undefined; return false }
    if (!isDeepStrictEqual(frame.last, item)) {
      frame.last = item
      frame.count = frame.bytes = 0
      frame.occurrences = undefined
    }
    frame.count++
    frame.bytes += Buffer.byteLength(raw)
    if (frame.count <= 32 || frame.bytes < 2048) return false
    const anchor = typeof item?._item_text === 'string' ? normalized(item._item_text) : ''
    if (!anchor) return false
    if (frame.occurrences === undefined) {
      // Count overlapping matches, but only scan the source once the size and count gates pass.
      let count = 0
      for (let at = source.indexOf(anchor); at >= 0; at = source.indexOf(anchor, at + 1)) count++
      frame.occurrences = count
    }
    return frame.occurrences > 0 && frame.count > 2 * frame.occurrences + 8
  }

  return (delta: string): boolean => {
    const index = chunks.push(delta) - 1
    for (let i = 0; i < delta.length; i++) {
      const c = delta[i]
      if (quoted) {
        if (escaped) escaped = false
        else if (c === '\\') escaped = true
        else if (c === '"') quoted = false
        continue
      }
      if (c === '}' || c === ']') {
        const closed = stack.pop(), parent = stack.at(-1)
        if (c === '}' && closed && !closed.array && parent?.array) {
          const raw = closed.chunk === index ? delta.slice(closed.offset, i + 1)
            : chunks[closed.chunk]!.slice(closed.offset) + chunks.slice(closed.chunk + 1, index).join('') + delta.slice(0, i + 1)
          if (repeated(parent, raw)) return true
        }
      } else if (c === '{') {
        stack.push({ array: false, chunk: index, offset: i })
      } else {
        const parent = stack.at(-1)
        if (parent?.array && c !== ',' && !/\s/.test(c!)) parent.last = undefined
        if (c === '"') quoted = true
        if (c === '[') stack.push({ array: true, count: 0, bytes: 0 })
      }
      if (stack.length > 256) invalid()
    }
    return false
  }
}

// Reassemble provider envelopes so streamed and ordinary replies pass exactly
// the same usage, finish, refusal, schema and token-alignment checks.
type Event = Record<string, any>
type Provider = 'openai' | 'ollama' | 'anthropic' | 'google'

function invalid(): never { throw Error('invalid_stream') }

export class FieldStream {
  private line = ''
  private readonly decoder = new TextDecoder('utf-8', { fatal: true })
  private readonly text: string[] = []
  private readonly probabilities: unknown[] = []
  private model?: string
  private usage?: Event
  private finish?: string
  private stopped = false
  private tool?: Event
  private block?: { index: number; type: string }
  private started = false
  private events = 0

  constructor(
    private readonly provider: Provider,
    private readonly onText: (delta: string) => void,
    private readonly screen: (text: string) => void,
    private readonly guard?: (delta: string) => void,
  ) {}

  feed(chunk: Uint8Array) {
    const pieces = this.decoder.decode(chunk, { stream: true }).split('\n')
    for (let i = 0; i < pieces.length - 1; i++) {
      this.receive(this.line + pieces[i])
      this.line = ''
    }
    this.line += pieces.at(-1)!
  }

  private receive(raw: string) {
    const line = raw.trim()
    if (!line || line.startsWith(':')) return
    if (this.provider !== 'ollama' && !line.startsWith('data:')) {
      if (/^(event|id|retry):/.test(line)) return
      invalid()
    }
    const data = this.provider === 'ollama' ? line : line.slice(5).trim()
    if (!data) return
    if (this.stopped || ++this.events > 100_000) invalid()
    if (data === '[DONE]' && this.provider === 'openai') {
      this.stopped = true
      return
    }
    this.screen(data)
    const event: Event = JSON.parse(data)
    if (!event || typeof event !== 'object' || Array.isArray(event) || event.error) invalid()
    switch (this.provider) {
      case 'openai': return this.openai(event)
      case 'anthropic': return this.anthropic(event)
      case 'google': return this.google(event)
      case 'ollama': {
        if (typeof event.done !== 'boolean' || event.message?.tool_calls?.length || event.message?.function_call) invalid()
        this.append(event.message?.content)
        if (event.done) {
          this.stopped = true
          this.finish = event.done_reason ?? 'stop'
          this.usage = { prompt_eval_count: event.prompt_eval_count, eval_count: event.eval_count }
        }
      }
    }
  }

  private append(delta: unknown) {
    if (delta == null || delta === '') return
    if (this.finish || typeof delta !== 'string') invalid()
    this.guard?.(delta)
    this.text.push(delta)
    // The preview is optional and cannot change the paid reply.
    try { this.onText(delta) } catch { /* display only */ }
  }

  private openai(event: Event) {
    if (event.model != null) {
      if (typeof event.model !== 'string' || (this.model && this.model !== event.model)) invalid()
      this.model = event.model
    }
    if (event.usage) this.usage = event.usage
    if (!Array.isArray(event.choices) || event.choices.length > 1) invalid()
    if (!event.choices.length) return
    const choice = event.choices[0]
    const delta = choice?.delta
    if (!choice || choice.message || (choice.index != null && choice.index !== 0) ||
        delta?.refusal || delta?.tool_calls?.length || delta?.function_call ||
        (delta?.role && delta.role !== 'assistant')) invalid()
    this.append(delta?.content)
    if (Array.isArray(choice.logprobs?.content)) {
      for (const token of choice.logprobs.content) this.probabilities.push(token)
    }
    if (choice.finish_reason != null) {
      if (this.finish) invalid()
      this.finish = choice.finish_reason
    }
  }

  private google(event: Event) {
    if (event.usageMetadata) this.usage = event.usageMetadata
    if (event.promptFeedback?.blockReason) invalid()
    if (!event.candidates?.length && event.usageMetadata) return
    if (!Array.isArray(event.candidates) || event.candidates.length !== 1) invalid()
    const candidate = event.candidates[0]
    if (candidate.index != null && candidate.index !== 0) invalid()
    for (const part of candidate.content?.parts ?? []) {
      if (part.functionCall !== undefined || part.executableCode !== undefined) invalid()
      if (part.thought !== true) this.append(part.text)
    }
    if (candidate.finishReason != null) {
      if (this.finish) invalid()
      this.finish = candidate.finishReason
    }
  }

  private anthropic(event: Event) {
    if (event.type === 'ping') return
    if (event.type === 'message_start' && !this.started) {
      this.started = true
      this.usage = event.message.usage
      return
    }
    if (!this.started) invalid()
    switch (event.type) {
      case 'content_block_start': {
        const block = event.content_block
        if (this.block || this.finish || !Number.isSafeInteger(event.index)) invalid()
        this.block = { index: event.index, type: block.type }
        if (block.type === 'tool_use') {
          if (this.tool || this.text.length || block.name !== 'structured_reply') invalid()
          this.tool = block
        } else if (block.type === 'text') {
          if (this.tool) invalid()
          this.append(block.text)
        } else if (!['thinking', 'redacted_thinking'].includes(block.type)) invalid()
        return
      }
      case 'content_block_delta': {
        if (!this.block || this.block.index !== event.index) invalid()
        const delta = event.delta
        if (this.block.type === 'tool_use' && delta.type === 'input_json_delta') return this.append(delta.partial_json)
        if (this.block.type === 'text' && delta.type === 'text_delta') return this.append(delta.text)
        if (this.block.type !== 'thinking' || !['thinking_delta', 'signature_delta'].includes(delta.type)) invalid()
        return
      }
      case 'content_block_stop':
        if (!this.block || this.block.index !== event.index) invalid()
        this.block = undefined
        return
      case 'message_delta':
        if (this.block || this.finish) invalid()
        this.usage = { ...this.usage, ...event.usage }
        this.finish = event.delta.stop_reason
        return
      case 'message_stop':
        this.stopped = true
        return
      default: invalid()
    }
  }

  result() {
    this.receive(this.line + this.decoder.decode())
    if (!this.finish || !this.usage || (this.provider === 'anthropic' && !this.stopped)) invalid()
    const text = this.text.join('')
    this.screen(text)
    switch (this.provider) {
      case 'openai':
        return { model: this.model, usage: this.usage, choices: [{
          message: { content: text }, finish_reason: this.finish, logprobs: { content: this.probabilities },
        }] }
      case 'ollama':
        return { ...this.usage, done: true, done_reason: this.finish, message: { content: text } }
      case 'google':
        return { usageMetadata: this.usage, candidates: [{ finishReason: this.finish, content: { parts: [{ text }] } }] }
      case 'anthropic':
        return { usage: this.usage, stop_reason: this.finish, content: [this.tool
          ? { ...this.tool, input: this.finish === 'max_tokens' ? null : JSON.parse(text) }
          : { type: 'text', text }] }
    }
  }
}
