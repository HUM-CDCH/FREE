import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { z } from 'zod'
import {
  IPC_ERROR_CODES,
  MAX_REQUEST_FRAME_BYTES,
  extractTopLevelRequestId,
  replyRpc,
  serveRpc,
  sliceUtf16Safe,
  stringifyIpcLine,
} from '../src/rpc-frame.ts'

function readReplies(stream: PassThrough): Array<{ id: number; result?: unknown; error?: string }> {
  const chunks: Buffer[] = []
  let piece: Buffer | null
  while ((piece = stream.read()) !== null) chunks.push(piece)
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return []
  return raw.split('\n').map(line => JSON.parse(line))
}

test('extractTopLevelRequestId reads top-level positive safe integer id while ignoring nested params.id and invalid values', () => {
  const encode = (s: string) => Buffer.from(s, 'utf8')
  assert.equal(extractTopLevelRequestId(encode('{"id":42,"method":"appendSchemaRevision","params":{}}')), 42)
  assert.equal(extractTopLevelRequestId(encode('{"method":"appendSchemaRevision","id":7,"params":{"big":"aaaa')), 7)
  assert.equal(extractTopLevelRequestId(encode('{"method":"\\"id\\":99","id":19,"params":{}}')), 19)
  assert.equal(extractTopLevelRequestId(encode('{"params":{"id":999,"x":"a"},"id":12}')), 12)
  assert.equal(extractTopLevelRequestId(encode('{"params":{"id":999,"big":"' + 'a'.repeat(5000))), null)
  assert.equal(extractTopLevelRequestId(encode('{"id":0,"method":"x"}')), null)
  assert.equal(extractTopLevelRequestId(encode('{"id":-5,"method":"x"}')), null)
  assert.equal(extractTopLevelRequestId(encode('{"id":1.5,"method":"x"}')), null)
  assert.equal(extractTopLevelRequestId(encode('{"id":"12","method":"x"}')), null)
  assert.equal(extractTopLevelRequestId(encode('{"id":01,"method":"x"}')), null)
  assert.equal(extractTopLevelRequestId(encode('{"id":123')), null)
  assert.equal(extractTopLevelRequestId(encode('not json')), null)
})

test('reread replay forwards stable recovery codes and hides private diagnostics', async () => {
  const output = new PassThrough()
  const codes = ['interrupted', 'source_changed', 'source_changed: private file path']
  for (const [i, code] of codes.entries()) {
    await replyRpc(async () => { throw Error(code) }, output, i + 1, 'reprocess', {})
  }
  assert.deepEqual(readReplies(output).map(item => item.error), ['interrupted', 'source_changed', 'operation_failed'])
})

test('replyRpc forwards extraction failures without exposing provider diagnostics', async () => {
  const output = new PassThrough()
  const codes = ['invalid_command', 'invalid_budget', 'invalid_answer', 'reader_failed', 'stale_source', 'source_incomplete']
  for (const [i, code] of codes.entries()) {
    await replyRpc(async () => { throw Error(code) }, output, i + 1, 'resume', {})
  }
  await replyRpc(async () => { throw Error('invalid_budget: private provider detail') }, output, 99, 'resume', {})
  output.end()
  assert.deepEqual(readReplies(output).map(item => item.error), [...codes, 'operation_failed'])
})

test('replyRpc forwards schema_too_large and request_too_large while masking unknown errors', async () => {
  assert.equal(IPC_ERROR_CODES.has('schema_too_large'), true)
  assert.equal(IPC_ERROR_CODES.has('request_too_large'), true)
  const output = new PassThrough()
  await replyRpc(async () => { throw Error('schema_too_large') }, output, 1, 'appendSchemaRevision', {})
  await replyRpc(async () => { throw Error('request_too_large') }, output, 2, 'appendSchemaRevision', {})
  await replyRpc(async () => { throw Error('secret internal detail') }, output, 3, 'state', {})
  await replyRpc(async () => { z.string().parse(123) }, output, 4, 'state', {})
  output.end()
  assert.deepEqual(readReplies(output), [
    { id: 1, error: 'schema_too_large' },
    { id: 2, error: 'request_too_large' },
    { id: 3, error: 'operation_failed' },
    { id: 4, error: 'invalid_request' },
  ])
})

test('serveRpc rejects oversized (>16 MiB) single-chunk and multi-chunk stdin frames with request_too_large and keeps serving subsequent RPCs', async () => {
  assert.equal(MAX_REQUEST_FRAME_BYTES, 16 * 1024 * 1024)
  const input = new PassThrough()
  const output = new PassThrough()
  const calls: Array<{ method: string; params: unknown }> = []
  let drained = false

  const running = serveRpc(
    input,
    output,
    async (method, params) => {
      if (method === 'drain') {
        drained = true
        return null
      }
      calls.push({ method, params })
      return { ok: true, method, params }
    },
  )

  // 1. Valid request before oversized frames.
  input.write(JSON.stringify({ id: 1, method: 'ping', params: { n: 1 } }) + '\n')

  // 2. Oversized (>16 MiB) request streamed across multiple chunks.
  const hugePart = Buffer.alloc(4 * 1024 * 1024, 0x61) // 4 MiB of 'a'
  input.write('{"id":2,"method":"appendSchemaRevision","params":{"definition":"')
  for (let i = 0; i < 5; i++) input.write(hugePart) // 20 MiB total
  input.write('"}}\n')

  // 3. Valid request immediately after multi-chunk oversized frame.
  input.write(JSON.stringify({ id: 3, method: 'ping', params: { n: 3 } }) + '\n')

  // 4. Oversized (>16 MiB) request + valid request delivered together in a single chunk.
  const singleChunkOversized = Buffer.concat([
    Buffer.from('{"id":4,"method":"appendSchemaRevision","params":{"definition":"'),
    Buffer.alloc(17 * 1024 * 1024, 0x62),
    Buffer.from('"}}\n'),
    Buffer.from(JSON.stringify({ id: 5, method: 'ping', params: { n: 5 } }) + '\n'),
  ])
  input.write(singleChunkOversized)

  // 5. Oversized request with no extractable top-level id is discarded cleanly without breaking the stream.
  input.write('{"params":{"id":999,"blob":"')
  for (let i = 0; i < 5; i++) input.write(hugePart)
  input.write('"},"method":"ignored"}\n')

  // 6. Final valid request proves the server is still healthy.
  input.write(JSON.stringify({ id: 6, method: 'ping', params: { n: 6 } }) + '\n')
  input.end()

  await running
  assert.equal(drained, true)
  assert.deepEqual(
    calls.map(c => c.params),
    [{ n: 1 }, { n: 3 }, { n: 5 }, { n: 6 }],
  )

  const replies = readReplies(output).sort((a, b) => a.id - b.id)
  assert.deepEqual(replies, [
    { id: 1, result: { ok: true, method: 'ping', params: { n: 1 } } },
    { id: 2, error: 'request_too_large' },
    { id: 3, result: { ok: true, method: 'ping', params: { n: 3 } } },
    { id: 4, error: 'request_too_large' },
    { id: 5, result: { ok: true, method: 'ping', params: { n: 5 } } },
    { id: 6, result: { ok: true, method: 'ping', params: { n: 6 } } },
  ])
})

test('replyRpc forwards stale_schema and sanitizes lone UTF-16 surrogates in values and object keys', async () => {
  assert.equal(IPC_ERROR_CODES.has('stale_schema'), true)

  // sliceUtf16Safe never splits a surrogate pair at the boundary.
  const boundary = 'a'.repeat(1999) + '📄'
  const truncated = sliceUtf16Safe(boundary, 2000)
  assert.equal(truncated.length, 1999)
  assert.equal(truncated.isWellFormed(), true)
  assert.equal(sliceUtf16Safe(boundary, 2001), boundary)

  const loneHigh = 'prefix' + '\uD83D'
  const loneLow = '\uDCC4' + 'suffix'
  const badKey = 'key_' + '\uD83D'
  const serialized = stringifyIpcLine({ id: 9, result: { text: loneHigh, nested: [loneLow], [badKey]: 'ok' } })
  assert.equal(/\\u[dD][89aAbBcCdDeEfF][0-9a-fA-F]{2}/.test(serialized), false, 'IPC JSON must contain zero lone surrogate escapes')

  const output = new PassThrough()
  await replyRpc(async () => ({ text: loneHigh, nested: [loneLow], [badKey]: 'ok' }), output, 1, 'proposeCorrections', {})
  await replyRpc(async () => { throw Error('stale_schema') }, output, 2, 'admit', {})
  output.end()

  const chunks: Buffer[] = []
  let piece: Buffer | null
  while ((piece = output.read()) !== null) chunks.push(piece)
  const rawLines = Buffer.concat(chunks).toString('utf8').trim().split('\n')
  assert.equal(rawLines.length, 2)
  assert.equal(/\\u[dD][89aAbBcCdDeEfF][0-9a-fA-F]{2}/.test(rawLines[0]!), false)

  const first = JSON.parse(rawLines[0]!) as { id: number; result: Record<string, unknown> }
  assert.equal(first.id, 1)
  assert.equal(String(first.result.text).isWellFormed(), true)
  assert.equal(first.result.text, 'prefix\uFFFD')
  assert.deepEqual(first.result.nested, ['\uFFFDsuffix'])
  assert.equal(first.result['key_\uFFFD'], 'ok')

  const second = JSON.parse(rawLines[1]!)
  assert.deepEqual(second, { id: 2, error: 'stale_schema' })
})
