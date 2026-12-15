import { createInterface } from 'node:readline'
const mode = process.argv[2]
let inputs,
  answers,
  round = 0
for await (const line of createInterface({ input: process.stdin })) {
  if (!round++) ({ inputs, answers } = JSON.parse(line))
  else Object.assign(answers, JSON.parse(line))
  if (mode === 'crash') process.exit(3)
  if (mode === 'bad') {
    console.log('not json secret')
    break
  }
  const first = '1'.repeat(64)
  const rejected = mode === 'mixed' && answers[first]?.text === '{"x":1}' ? [first] : []
  for (const key of rejected) delete answers[key]
  const count = mode === 'two' || mode === 'mixed' ? 2 : mode === 'empty' ? 0 : 1
  const pending = Array.from({ length: count }, (_, i) => ({
    key: String(i + 1).repeat(64),
    stage: 'entry',
    system: 'test',
    user: 'test',
    schema: { type: 'object' },
    max_tokens: 256,
  })).filter((p) => !answers[p.key])
  if (mode === 'repeat' && round === 1) pending.push(pending[0])
  const done = pending.length === 0
  const packet = {
    pending,
    rejected,
    done,
    snapshot: {
      records: Object.keys(answers).map(() => ({})),
      values: [],
      coverage: { sourceGeneration: inputs.generation, processingComplete: done && mode !== 'partial' },
    },
  }
  if (mode === 'wrong') packet.snapshot.coverage.sourceGeneration = 'other'
  if (mode === 'invalid' && round === 2) packet.snapshot.values.push({ id: 'invalid' })
  if (mode === 'truncated' && round === 2) {
    process.stdout.write(JSON.stringify(packet), () => process.exit(0))
    break
  }
  console.log(JSON.stringify(packet))
  if (done) break
}
