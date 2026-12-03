import { createInterface } from 'node:readline'
import { run } from './session.ts'

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
const input = lines[Symbol.asyncIterator]()
let sequence = 0
async function read() {
  const line = await input.next()
  if (line.done) throw new Error('FREE bridge closed')
  return JSON.parse(line.value)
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
  lines.close()
  process.stdin.destroy()
}
