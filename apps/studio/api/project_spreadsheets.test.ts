import ExcelJS from 'exceljs'
import { describe, expect, it, vi } from 'vitest'
import type { ProjectSpreadsheetVersionRecord, ResearcherProjectStore } from 'db'
import { createResearcherApiHandlers } from './project_spreadsheets.js'

const researcherAccountId = '51000000-0000-4000-8009-000000000001'
const projectContextId = '51000000-0000-4000-8000-000000000001'
const now = new Date('2026-09-17T10:00:00.000Z')

function handlerFor(store: Partial<ResearcherProjectStore>) {
  return createResearcherApiHandlers({
    researcherAccountId,
    ...store,
  } as ResearcherProjectStore)
}

async function spreadsheetFile(rows: unknown[][]): Promise<File> {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Sheet1')
  for (const row of rows) sheet.addRow(row)
  const buffer = await workbook.xlsx.writeBuffer()
  return new File([buffer as ArrayBuffer], 'gold.xlsx', {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  })
}

function uploadRequest(file: File, projectContextIdValue: string = projectContextId) {
  const form = new FormData()
  form.append('file', file, file.name)
  form.append('projectContextId', projectContextIdValue)
  return new Request('http://test/api/project-spreadsheets', { method: 'POST', body: form })
}

describe('POST /api/project-spreadsheets', () => {
  it('refuses oversized files with the actual byte count and does not append a version', async () => {
    const appendProjectSpreadsheetVersion = vi.fn()
    const handler = handlerFor({ appendProjectSpreadsheetVersion })
    const response = await handler.POST(uploadRequest(new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'large.xlsx')))
    expect(response.status).toBe(400)
    expect(JSON.stringify(await response.json())).toMatch(/5 MiB.*5,242,881 bytes/)
    expect(appendProjectSpreadsheetVersion).not.toHaveBeenCalled()
  })

  it.each(['', '__proto__', 'constructor', 'prototype', '_description'])('rejects unusable first-row header %s without appending', async header => {
    const appendProjectSpreadsheetVersion = vi.fn()
    const { POST } = handlerFor({ appendProjectSpreadsheetVersion })
    const response = await POST(uploadRequest(await spreadsheetFile([[header], ['private cell']])))
    expect(response.status).toBe(400)
    expect(await response.text()).not.toContain('private cell')
    expect(appendProjectSpreadsheetVersion).not.toHaveBeenCalled()
  })

  it('parses the upload and appends a new version', async () => {
    const appendProjectSpreadsheetVersion = vi.fn(
      async (
        _projectContextId: string,
        originalFilename: string,
        columns: unknown,
      ): Promise<ProjectSpreadsheetVersionRecord> => ({
        projectSpreadsheetVersionId: '51000000-0000-4000-8010-000000000001',
        projectContextId,
        revisionNumber: 1,
        originalFilename,
        columns,
        rows: [],
        exhaustive: true,
        createdAt: now,
      }),
    )
    const handler = handlerFor({ appendProjectSpreadsheetVersion })
    const file = await spreadsheetFile([['species'], ['Salmon'], ['Cod']])

    const response = await handler.POST(uploadRequest(file))

    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body.projectSpreadsheetVersion.revisionNumber).toBe(1)
    expect(body.projectSpreadsheetVersion.originalFilename).toBe('gold.xlsx')
    expect(body.projectSpreadsheetVersion.columns).toEqual([
      { columnName: 'species' },
    ])
    expect(appendProjectSpreadsheetVersion).toHaveBeenCalledWith(
      projectContextId,
      'gold.xlsx',
      [{ columnName: 'species' }],
      [{ species: 'Salmon' }, { species: 'Cod' }],
    )
  })

  it('rejects a request with no file', async () => {
    const appendProjectSpreadsheetVersion = vi.fn()
    const handler = handlerFor({ appendProjectSpreadsheetVersion })
    const form = new FormData()
    form.append('projectContextId', projectContextId)
    const response = await handler.POST(
      new Request('http://test/api/project-spreadsheets', { method: 'POST', body: form }),
    )
    expect(response.status).toBe(400)
    expect(appendProjectSpreadsheetVersion).not.toHaveBeenCalled()
  })

  it('names the cell or limit that made the workbook unreadable', async () => {
    const appendProjectSpreadsheetVersion = vi.fn()
    const handler = handlerFor({ appendProjectSpreadsheetVersion })
    const file = await spreadsheetFile([['species', 'total'], ['Salmon', { formula: 'SUM(C2:C9)' }]])
    const response = await handler.POST(uploadRequest(file))
    expect(response.status).toBe(400)
    expect(JSON.stringify(await response.json())).toContain(
      'The spreadsheet could not be read: Cell B2: formula has no cached result.',
    )
    expect(appendProjectSpreadsheetVersion).not.toHaveBeenCalled()
  })

  it('404s when the Project Context is not found', async () => {
    const appendProjectSpreadsheetVersion = vi.fn(async () => null)
    const handler = handlerFor({ appendProjectSpreadsheetVersion })
    const file = await spreadsheetFile([['species'], ['Salmon']])
    const response = await handler.POST(uploadRequest(file))
    expect(response.status).toBe(404)
  })
})

describe('GET /api/project-spreadsheets', () => {
  it('returns null when no spreadsheet has been uploaded yet', async () => {
    const getCurrentProjectSpreadsheet = vi.fn(async () => null)
    const handler = handlerFor({ getCurrentProjectSpreadsheet })
    const response = await handler.GET(
      new Request(`http://test/api/project-spreadsheets?projectContextId=${projectContextId}`),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ projectSpreadsheetVersion: null })
  })

  it('refuses columns carrying retired cell values', async () => {
    const getCurrentProjectSpreadsheet = vi.fn(
      async (): Promise<ProjectSpreadsheetVersionRecord> => ({
        projectSpreadsheetVersionId: '51000000-0000-4000-8010-000000000001',
        projectContextId,
        revisionNumber: 2,
        originalFilename: 'gold-v2.xlsx',
        columns: [{ columnName: 'species', values: ['Trout'] }],
        rows: null,
        exhaustive: true,
        createdAt: now,
      }),
    )
    const handler = handlerFor({ getCurrentProjectSpreadsheet })
    const response = await handler.GET(
      new Request(`http://test/api/project-spreadsheets?projectContextId=${projectContextId}`),
    )
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { code: 'persistence_unavailable' } })
  })

  it('rejects a missing projectContextId', async () => {
    const handler = handlerFor({})
    const response = await handler.GET(new Request('http://test/api/project-spreadsheets'))
    expect(response.status).toBe(422)
  })
})
