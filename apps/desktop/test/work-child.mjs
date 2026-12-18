import { createInterface } from 'node:readline'
const mode = process.argv[2]
let inputs,
  answers,
  initialMessage,
  currentGuidance = [],
  guidanceHistory = [],
  round = 0
for await (const line of createInterface({ input: process.stdin })) {
  if (!round++) {
    initialMessage = JSON.parse(line)
    ;({ inputs, answers } = initialMessage)
    currentGuidance = initialMessage.guidance ?? []
    guidanceHistory.push(currentGuidance.map((g) => g.id))
  } else {
    const incoming = JSON.parse(line)
    if (incoming && typeof incoming === 'object' && 'answered' in incoming) {
      Object.assign(answers, incoming.answered)
      if ('guidance' in incoming) currentGuidance = incoming.guidance ?? []
      guidanceHistory.push(currentGuidance.map((g) => g.id))
    } else {
      Object.assign(answers, incoming)
    }
  }
  if (mode === 'crash') process.exit(3)
  if (mode === 'bad') {
    console.log('not json secret')
    break
  }
  const first = '1'.repeat(64)
  const rejected = mode === 'mixed' && answers[first]?.text === '{"x":1}' ? [first] : []
  for (const key of rejected) delete answers[key]
  const count = mode === 'p2-many' ? 3 : mode === 'two' || mode === 'mixed' || mode === 'p2-audit' ? 2 : mode === 'empty' ? 0 : 1
  const pending = Array.from({ length: count }, (_, i) => ({
    key: String(i + 1).repeat(64),
    stage: 'entry',
    system: 'test',
    user: 'test',
    schema: { type: 'object' },
    max_tokens: 256,
    ...(mode === 'p2' || mode === 'p2-many' ? { entryOrdinal: i } : {}),
    ...(mode === 'p2-audit'
      ? {
          promptDigest: (currentGuidance.length ? 'f' : 'e').repeat(64),
          guidanceExamples: currentGuidance.map((g) => ({
            id: g.id,
            fieldId: g.candidate?.fieldId ?? 'f1',
            meaning: 'm1',
            value: g.candidate?.value ?? 'v',
            grounded: true,
            sourceContext: 'HUGE-SOURCE-CONTEXT-SHOULD-NOT-ENTER-CHECKPOINT',
          })),
          guidanceOmissions: [{ id: 'om-1', reason: 'budget' }],
          budget: { counted: 120, context: 32768, reserve: 256 },
        }
      : {}),
  })).filter((p) => !answers[p.key])
  if (mode === 'repeat' && round === 1) pending.push(pending[0])
  const done = pending.length === 0
  const packet = {
    pending,
    rejected,
    done,
    ...(mode === 'p2' || mode === 'p2-many'
      ? {
          discovery: done ? null : { found: [{ segment: 'p1_s0', label: 'Record 1' }] },
          reading: done ? [] : pending.map((p) => p.entryOrdinal),
          recordsFinal: done,
          plannedUnits: Array.from({ length: count }, (_, i) => ({
            ordinal: i,
            scope: [{ segment: 'p1_s0', start: 0, end: 12 }],
            entryOrdinal: i,
          })),
        }
      : {}),
    snapshot: {
      records: inputs.strategy === 'ARTICLE' ? [{}] : Object.keys(answers).map(() => ({})),
      values: [],
      coverage: {
        sourceGeneration: inputs.generation,
        processingComplete: done && mode !== 'partial',
        ...(mode === 'p2' || mode === 'p2-many'
          ? {
              p2Received: {
                adoptedVersion: initialMessage.adoptedSnapshot?.version ?? null,
                reprocessValueIds: initialMessage.reprocessValueIds ?? [],
                priorAnswerKeys: Object.keys(initialMessage.priorAnswers ?? {}).sort(),
                guidanceIds: currentGuidance.map((g) => g.id),
                guidanceHistory,
              },
            }
          : {}),
      },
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
