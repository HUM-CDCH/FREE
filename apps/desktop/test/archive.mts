import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID, createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Queue } from '../src/queue.ts'
import { Library, projectSourceInfo, verify } from '../src/library.ts'
import { legacyAdviceV2, legacyLibraryV1, migrate, preferencesDdl } from '../src/archive.ts'

export const hash = (v) => createHash('sha256').update(v).digest('hex')
export const definition = {
  recordScope: 'document',
  recordDescription: 'Article',
  schemaNodes: [{ id: 'one', type: 'string', name: 'title' }],
}

function makeParse(db, action) {
  return async (input, run, ocr) => {
    assert.equal(db.isTransaction, false)
    const bytes = readFileSync(input)
    const result = join(run, 'result')
    const generation = randomUUID(),
      pages = {},
      hashes = {}
    mkdirSync(join(result, 'pages'), { recursive: true })
    for (let page = 1; page <= 12; page++) {
      const body = JSON.stringify({
        generation,
        page,
        complete: true,
        markdown: `${ocr ? 'OCR' : 'Text'} · ${page}`,
        segments: [],
        size_pt: [300, 500],
        units: [],
      })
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
}

export function fixture(t, action) {
  const dir = mkdtempSync(join(tmpdir(), 'free-archive-')),
    root = join(dir, 'private')
  mkdirSync(root)
  const db = new DatabaseSync(join(root, 'archive.sqlite'))
  migrate(db)
  const q = new Queue(db)
  const file = join(dir, 'Catalog à.pdf'),
    pdf = Buffer.from('%PDF-1.6\nartificial bytes\n%%EOF')
  writeFileSync(file, pdf)
  const parse = makeParse(db, action)
  const lib = new Library(q, root, parse)
  t.after(() => {
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { db, q, lib, root, parse, file, pdf }
}

export function legacyFixture(t, version = 0, action) {
  const dir = mkdtempSync(join(tmpdir(), 'free-legacy-')),
    root = join(dir, 'private')
  for (const sub of ['', 'pdfs', 'runs', 'staging']) mkdirSync(join(root, sub), { recursive: true })
  const db = new DatabaseSync(join(root, 'archive.sqlite'))
  const q = new Queue(db)
  q.write(() => {
    db.exec(legacyLibraryV1)
    if (version >= 2) db.exec(legacyAdviceV2)
    if (version >= 3) db.exec(preferencesDdl)
    db.exec('PRAGMA user_version=' + version)
  })
  const file = join(dir, 'Catalog à.pdf'),
    pdf = Buffer.from('%PDF-1.6\nartificial bytes\n%%EOF')
  writeFileSync(file, pdf)
  const parse = makeParse(db, action)

  const createProject = (name) => {
    const id = randomUUID()
    q.write(() => db.prepare('INSERT INTO project VALUES(?,?)').run(id, name.trim()))
    return { id, name: name.trim() }
  }

  const importPDF = async (projectId, path, ocr = false) => {
    const bytes = readFileSync(path)
    const sha256 = hash(bytes)
    const id = randomUUID()
    const documentId = randomUUID()
    const stage = join(root, 'staging', id)
    const copy = join(stage, 'source.pdf')
    const run = join(stage, 'run')
    mkdirSync(run, { recursive: true })
    writeFileSync(copy, bytes)
    const rawInfo = await parse(copy, run, ocr)
    const info = projectSourceInfo(rawInfo)
    const manifest = verify({ pdf: copy, runDir: run, generation: info.generation, digest: info.digest, sha256, info }, true)
    const destPdf = join(root, 'pdfs', sha256 + '.pdf')
    const runDir = join(root, 'runs', id)
    if (!existsSync(destPdf)) renameSync(copy, destPdf)
    renameSync(run, runDir)
    rmSync(stage, { recursive: true, force: true })
    const name = basename(path)
    q.write(() => {
      db.prepare('INSERT INTO document VALUES(?,?,?,?)').run(documentId, projectId, name, sha256)
      db.prepare('INSERT INTO source_revision(id,documentId,generation,digest,manifest,info) VALUES(?,?,?,?,?,?)')
        .run(id, documentId, info.generation, info.digest, manifest, JSON.stringify(info))
    })
    return { id, documentId, projectId, sha256, name, generation: info.generation, digest: info.digest, info, pdf: destPdf, runDir }
  }

  const saveLegacySchema = (projectId, def, approved = 0) => {
    const id = randomUUID()
    q.write(() =>
      db.prepare('INSERT INTO schema_revision(id,projectId,definition,approved) VALUES(?,?,?,?)')
        .run(id, projectId, JSON.stringify(def), approved ? 1 : 0),
    )
    return { id, projectId, definition: def, approved: !!approved }
  }

  const insertLegacyAdvice = (projectId, body) => {
    const id = randomUUID()
    q.write(() =>
      db.prepare('INSERT INTO advice(id,projectId,body) VALUES(?,?,?)')
        .run(id, projectId, JSON.stringify(body)),
    )
    return id
  }

  const setLegacyPreference = (key, value) => {
    q.write(() =>
      db.prepare('INSERT OR REPLACE INTO preference(key,value) VALUES(?,?)')
        .run(key, JSON.stringify(value)),
    )
  }

  t.after(() => {
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  return {
    db,
    q,
    root,
    parse,
    file,
    pdf,
    createProject,
    importPDF,
    saveLegacySchema,
    insertLegacyAdvice,
    setLegacyPreference,
  }
}
