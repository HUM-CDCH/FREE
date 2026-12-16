import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID, createHash } from 'node:crypto'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Queue } from '../src/queue.ts'
import { Library } from '../src/library.ts'
export const hash = (v) => createHash('sha256').update(v).digest('hex')
export const definition = {
  recordScope: 'document',
  recordDescription: 'Article',
  schemaNodes: [{ id: 'one', type: 'string', name: 'title' }],
}
export function fixture(t, action) {
  const dir = mkdtempSync(join(tmpdir(), 'free-archive-')),
    root = join(dir, 'private')
  mkdirSync(root)
  const db = new DatabaseSync(join(root, 'archive.sqlite'))
  const q = new Queue(db)
  const file = join(dir, 'Catalog à.pdf'),
    pdf = Buffer.from('%PDF-1.6\nartificial bytes\n%%EOF')
  writeFileSync(file, pdf)
  const parse = async (input, run, ocr) => {
    assert.equal(db.isTransaction, false)
    const bytes = readFileSync(input)
    const result = join(run, 'result')
    const generation = randomUUID(),
      pages = {},
      hashes = {}
    mkdirSync(join(result, 'pages'), { recursive: true })
    for (let page = 1; page <= 12; page++) {
      const body = JSON.stringify({ generation, page, complete: true, markdown: `${ocr ? 'OCR' : 'Text'} · ${page}`, segments: [], size_pt: [300, 500], units: [] })
      writeFileSync(join(result, 'pages', page + '.json'), body)
      hashes[page] = hash(body)
      pages[page] = { sha256: hashes[page], complete: true }
    }
    const digest = hash(
      '{"pages":{' +
        Object.keys(hashes)
          .sort()
          .map((k) => JSON.stringify(k) + ':' + JSON.stringify(hashes[k]))
          .join(',') +
        '}}',
    )
    const manifest = {
      result_version: 5,
      generation,
      digest,
      source_name: 'test.pdf',
      status: 'success',
      incomplete: null,
      page_count: 12,
      pages,
      recipe: { source_sha256: hash(bytes), transcriber: 'native' },
    }
    await action?.(manifest, result, input)
    writeFileSync(join(result, 'result.json'), JSON.stringify(manifest))
    return {
      generation,
      digest,
      incompletePages: [],
      layout: { model: 'layout', device: 'cpu' },
      ocr: ocr ? { model: 'granite', device: 'cpu' } : null,
    }
  }
  const lib = new Library(q, root, parse)
  t.after(() => {
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { db, q, lib, root, parse, file, pdf }
}
