// @vitest-environment jsdom
/** Runs `walk` over REVIEW_SIGNALS_INPUT and writes each document's and arm's actions to REVIEW_SIGNALS_OUTPUT. */
import { readFileSync, writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { walk, type Document } from './walk'

it('walks every benchmark document in every arm', () => {
  const source = process.env.REVIEW_SIGNALS_INPUT, target = process.env.REVIEW_SIGNALS_OUTPUT
  expect(source && target, 'set REVIEW_SIGNALS_INPUT and REVIEW_SIGNALS_OUTPUT').toBeTruthy()
  const documents = JSON.parse(readFileSync(source!, 'utf8')) as Record<string, Document>
  const walked = Object.fromEntries(Object.entries(documents).map(([name, document]) =>
    [name, Object.fromEntries(Object.entries(document.arms).map(([arm, settings]) => [arm, walk(document, settings)]))]))
  writeFileSync(target!, JSON.stringify(walked))
}, 3_600_000)
