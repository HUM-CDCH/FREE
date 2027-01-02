// The system suite uses real parsing, DBOS and word grounding. Only the instruction model is scripted.
import { createServer } from 'node:http'

/** The probe PDF's one record, as the contract suite's schema (author, year, place) reads it. */
const RECORD = { author: 'Margaret Cavendish', year: 1666, place: 'London' }

function messageText({ content }) {
  return typeof content === 'string' ? content : content.filter(part => part.type === 'text').map(part => part.text).join('\n')
}

function answerFor(body) {
  const text = body.messages.map(messageText).join('\n')
  if (text.includes('Generate a compact JSON extraction schema')) {
    // Schema Suggestion (a window of the source, or a union of window suggestions): log only what the prompt carried.
    const ids = (kind) => [...new Set([...text.matchAll(new RegExp(`PAGE${kind}(\\d\\d)`, 'g'))].map((match) => match[1]))].sort()
    console.log('SUGGEST ' + JSON.stringify({
      chars: text.length,
      union: text.includes('WINDOW 1 SCHEMA:'),
      omittedMarks: text.split('[... omitted for schema design ...]').length - 1,
      starts: ids('START'),
      ends: ids('END'),
      nordic: text.includes('æøå'),
    }))
    return { _description: 'One grave entry.', entry: 'string' }
  }
  const user = body.messages.at(-1)
  const { data, refs } = body.response_format.json_schema.schema.properties
  if (!data || !refs || !Array.isArray(user.content) || !user.content.some(part =>
    part.type === 'image_url' && /^data:image\/(?:jpeg|png);base64,.+/.test(part.image_url.url)))
    throw new Error('Expected the PDF envelope and a rendered page')
  const lines = [...messageText(user).matchAll(/^\[L(\d+)\] (.*)$/gm)]
  const citations = Object.entries(RECORD).map(([field, value]) => {
    const row = lines.find(([, , line]) => line.includes(String(value)))
    if (!row) throw new Error('Expected a line containing the fixture value')
    return [field, 1, Number(row[1]), Number(row[1])]
  })
  return { data: RECORD, refs: citations, more: false, cursor: null }
}

createServer(async (request, response) => {
  try {
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: [{ id: 'contract-fixture', input_modalities: ['text', 'image'] }] }))
      return
    }
    if (request.method !== 'POST' || !['/v1/chat/completions', '/tokenize'].includes(request.url ?? ''))
      throw new Error(`Unexpected model request: ${request.method} ${request.url}`)
    let bytes = ''
    for await (const chunk of request) bytes += chunk
    const body = JSON.parse(bytes)
    // A verified count stands in for vLLM's /tokenize; every completion reports the same count, as a real server does.
    const counted = body.messages.reduce((total, message) =>
      total + messageText(message).split(/\s+/).filter(Boolean).length, 0) + 7
    if (request.url === '/tokenize') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ count: counted, max_model_len: 16384 }))
      return
    }
    const answer = answerFor(body)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: JSON.stringify(answer) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: counted, completion_tokens: 30 },
    }))
  } catch {
    response.writeHead(500, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: 'Unexpected contract model request' }))
  }
}).listen(8000, '0.0.0.0')
