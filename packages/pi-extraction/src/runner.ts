import { run } from './session.ts'

async function* records() {
  process.stdin.setEncoding('utf8')
  let pending = ''
  for await (const chunk of process.stdin) {
    pending += chunk
    let newline: number
    while ((newline = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, newline)
      pending = pending.slice(newline + 1)
      yield JSON.parse(line)
    }
  }
  if (pending.trim()) throw new Error('Incomplete FREE bridge record')
}
const input = records()
// Host death is a process interruption: native Pi history is reopened by recovery.
const disconnected = () => process.exit(1)
process.stdin.once('end', disconnected)
function receive() {
  const pending = input.next()
  // read() observes protocol errors; cleanup may also reject an unused read.
  void pending.catch(() => {})
  return pending
}
let pending = receive()
let sequence = 0
async function read() {
  const line = await pending
  if (line.done) throw new Error('FREE bridge closed')
  // Read ahead to observe host death even while Pi is waiting on inference.
  pending = receive()
  return line.value
}
function send(message: unknown) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

try {
  const start = await read()
  const stopReason = await run(start, async (request) => {
    const id = ++sequence
    send({ ...request, id })
    const reply = await read()
    if (reply?.id !== id) throw new Error('FREE bridge reply id mismatch')
    if (typeof reply.error === 'string') throw new Error(reply.error)
    if (!Object.hasOwn(reply, 'result'))
      throw new Error('FREE bridge reply missing result')
    return reply.result
  })
  send({ type: 'done', stopReason })
} catch (error) {
  send({
    type: 'error',
    error: error instanceof Error ? error.message : 'Pi extraction failed',
  })
  process.exitCode = 1
} finally {
  process.stdin.off('end', disconnected)
  process.stdin.destroy()
}
