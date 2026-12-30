// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ProjectSpreadsheetVersion } from '../../shared/projectSpreadsheet.contract'
import type { ProjectSpreadsheetApi } from '../projectApi'
import ProjectSpreadsheetPanel from './ProjectSpreadsheetPanel'

afterEach(cleanup)

const version: ProjectSpreadsheetVersion = {
  projectContextId: '00000000-0000-4000-8000-000000000001',
  projectSpreadsheetVersionId: '00000000-0000-4000-8000-000000000002',
  originalFilename: 'Index.xlsx',
  createdAt: '2026-01-01T00:00:00.000Z',
  revisionNumber: 1,
  columns: [{ columnName: 'title' }],
}
const file = new File(['data'], version.originalFilename)
const project = version.projectContextId

function fixture(local: boolean, current: ProjectSpreadsheetVersion | null = null) {
  const api: ProjectSpreadsheetApi = {
    local,
    current: vi.fn().mockResolvedValue(current),
    upload: vi.fn().mockResolvedValue(version),
    suggest: vi.fn().mockResolvedValue(undefined),
  }
  const onSaved = vi.fn()
  const view = render(<ProjectSpreadsheetPanel api={api} projectContextId={project} onSaved={onSaved} />)
  return { api, onSaved, view }
}

it.each([true, false])('reports the measured file size before uploading or saving (local %s)', async local => {
  const { api } = fixture(local)
  fireEvent.click(screen.getByRole('button', { name: /spreadsheet of examples/ }))
  const choose = screen.getByLabelText(/Drop a spreadsheet/)
  await waitFor(() => expect(choose).toBeEnabled())
  if (local) fireEvent.change(choose, { target: { files: [file] } })
  const large = new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'too-large.xlsx')
  fireEvent.drop(choose.closest('label')!, { dataTransfer: { files: [large] } })
  expect(screen.getByRole('alert')).toHaveTextContent(/5 MiB.*5,242,881 bytes/)
  expect(screen.queryByRole('button', { name: 'Save spreadsheet' })).not.toBeInTheDocument()
  expect(api.upload).not.toHaveBeenCalled()
})

it('keeps local workbook selection, version storage and template generation separate', async () => {
  const { api, onSaved } = fixture(true)
  fireEvent.click(screen.getByRole('button', { name: /spreadsheet of examples/ }))
  const choose = screen.getByLabelText(/Drop a spreadsheet/)
  await waitFor(() => expect(choose).toBeEnabled())
  expect(choose).toHaveAttribute('accept', '.xlsx')
  fireEvent.change(choose, { target: { files: [file] } })
  expect(screen.getByText(/including answer rows/)).toBeVisible()
  expect(api.upload).not.toHaveBeenCalled()
  const build = screen.getByRole('button', { name: 'Generate template suggestion' })
  expect(build).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(api.upload).not.toHaveBeenCalled()

  fireEvent.drop(choose.closest('label')!, { dataTransfer: { files: [file] } })
  fireEvent.click(screen.getByRole('button', { name: 'Save spreadsheet' }))
  await waitFor(() => expect(build).toBeEnabled())
  expect(api.upload).toHaveBeenCalledWith(project, file, null, expect.any(AbortSignal))
  expect(api.suggest).not.toHaveBeenCalled()
  expect(screen.getByText(/revision 1/)).toBeVisible()
  fireEvent.change(screen.getByLabelText('Hierarchy separator (optional)'), { target: { value: '::' } })
  fireEvent.click(build)
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
  expect(api.suggest).toHaveBeenCalledWith(project, version.projectSpreadsheetVersionId, '::', expect.any(AbortSignal))
})

it('pins the displayed revision, prevents building from a pending replacement and discards late results', async () => {
  const { api, onSaved, view } = fixture(true, version)
  await screen.findByText('Index.xlsx')
  const choose = screen.getByLabelText(/Drop/)
  fireEvent.change(choose, { target: { files: [new File(['other'], 'Second.xlsx')] } })
  const build = screen.getByRole('button', { name: 'Generate template suggestion' })
  expect(build).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  fireEvent.click(build)
  const signal = vi.mocked(api.suggest).mock.calls[0]![3]
  view.unmount()
  expect(signal.aborted).toBe(true)
  await Promise.resolve()
  expect(onSaved).not.toHaveBeenCalled()
})

it('preserves direct Web upload and uses its newly returned revision', async () => {
  const { api } = fixture(false, version)
  await screen.findByText('Index.xlsx')
  expect(screen.getByLabelText(/Drop/)).toHaveAttribute('accept', '.xlsx')
  const next = { ...version, projectSpreadsheetVersionId: '00000000-0000-4000-8000-000000000003', revisionNumber: 2 }
  vi.mocked(api.upload).mockResolvedValue(next)
  fireEvent.change(screen.getByLabelText(/Drop/), { target: { files: [file] } })
  await screen.findByText(/revision 2/)
  expect(api.upload).toHaveBeenCalledWith(project, file, version.projectSpreadsheetVersionId, expect.any(AbortSignal))
  expect(screen.queryByRole('button', { name: 'Save spreadsheet' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Generate template suggestion' }))
  await screen.findByRole('status')
  expect(api.suggest).toHaveBeenCalledWith(project, next.projectSpreadsheetVersionId, undefined, expect.any(AbortSignal))
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

it('a failed read offers Try again, and the file input waits only while a read is in flight', async () => {
  const first = deferred<ProjectSpreadsheetVersion | null>()
  const second = deferred<ProjectSpreadsheetVersion | null>()
  const api: ProjectSpreadsheetApi = {
    current: vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise),
    upload: vi.fn().mockResolvedValue(version),
    suggest: vi.fn().mockResolvedValue(undefined),
  }
  render(<ProjectSpreadsheetPanel api={api} projectContextId={project} onSaved={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: /spreadsheet of examples/ }))
  const choose = screen.getByLabelText(/Drop a spreadsheet/)
  expect(choose).toBeDisabled()

  first.reject(new Error('Studio is unavailable.'))
  expect(await screen.findByRole('alert')).toHaveTextContent("Could not load this project's spreadsheet. Studio is unavailable.")
  expect(choose).toBeEnabled()

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(choose).toBeDisabled()
  expect(api.current).toHaveBeenCalledTimes(2)
  second.resolve(version)
  await screen.findByText('Index.xlsx')
  expect(choose).toBeEnabled()
  expect(api.upload).not.toHaveBeenCalled()
})

it('uploads a file dropped after a failed read as one with no known revision, and Try again waits for it', async () => {
  const upload = deferred<ProjectSpreadsheetVersion>()
  const api: ProjectSpreadsheetApi = {
    current: vi.fn().mockRejectedValue(new Error('Studio is unavailable.')),
    upload: vi.fn().mockReturnValue(upload.promise),
    suggest: vi.fn().mockResolvedValue(undefined),
  }
  render(<ProjectSpreadsheetPanel api={api} projectContextId={project} onSaved={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: /spreadsheet of examples/ }))
  await screen.findByRole('alert')

  fireEvent.drop(screen.getByLabelText(/Drop a spreadsheet/).closest('label')!, { dataTransfer: { files: [file] } })
  expect(api.upload).toHaveBeenCalledWith(project, file, null, expect.any(AbortSignal))
  expect(screen.getByRole('button', { name: 'Try again' })).toBeDisabled()

  upload.resolve(version)
  await screen.findByText(/revision 1/)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(api.current).toHaveBeenCalledOnce()
  expect(screen.getByRole('button', { name: 'Generate template suggestion' })).toBeEnabled()
})
