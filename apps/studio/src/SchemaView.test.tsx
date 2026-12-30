// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import SchemaView from './SchemaView'
import { SchemaTree } from './FieldRow'
import type { SchemaDefinition } from 'extraction/schema'
const { list } = vi.hoisted(() => ({ list: vi.fn() }))
vi.mock('./api', () => ({ listModelOperations: list }))
afterEach(cleanup)

it('bounds large template pages and preserves ancestor context, sibling offsets and proposal visibility', () => {
  const nodes: SchemaDefinition['schemaNodes'] = [{
    id: 'group', name: 'Group', type: 'object',
    children: Array.from({ length: 16_384 }, (_, index) => ({ id: 'id' + index, name: String(index), type: 'string' as const })),
  }]
  const tree = (open: boolean, seq: number) => (
    <SchemaTree nodes={nodes} expanded={() => open} removed={node => node.id === 'group'}
      reveal={{ seq, id: seq ? 'id900' : undefined }}
      renderRow={(node, parent, index, removed) => <span role="listitem">{[node.name, parent, index, removed].join('/')}</span>}
      renderSlot={(parent, index) => <span>{parent ?? 'top'}-{index}</span>} />
  )
  const { container, rerender } = render(tree(true, 0))
  expect(container.querySelectorAll('[data-schema-node-id]')).toHaveLength(200)
  expect(screen.queryByText('top-1')).not.toBeInTheDocument()
  fireEvent.click(screen.getByLabelText('Next fields'))
  expect(screen.getByText('199/group/199/true')).toBeInTheDocument()
  expect(screen.getByText('group-199')).toBeInTheDocument()
  fireEvent.change(screen.getByLabelText('Visible fields'), { target: { value: '81' } })
  expect(screen.getByText('16383/group/16383/true')).toBeInTheDocument()
  expect(screen.getByText('group-16384')).toBeInTheDocument()
  expect(screen.getByText('top-1')).toBeInTheDocument()
  expect(screen.getByLabelText('Next fields')).toBeDisabled()
  rerender(tree(true, 1))
  expect(screen.getByText('900/group/900/true')).toBeInTheDocument()
  fireEvent.click(screen.getByLabelText('Previous fields'))
  expect(screen.queryByText('900/group/900/true')).not.toBeInTheDocument()
  rerender(tree(false, 1))
  expect(screen.queryByLabelText('Visible fields')).not.toBeInTheDocument()
  expect(screen.getByText('Group//0/false')).toBeInTheDocument()
})

it('reads historical definitions verbatim without model recovery or editing capabilities', () => {
  const definition: SchemaDefinition = { recordDescription: '', schemaNodes: [
    { id: 'parent', name: 'record', type: 'object', children: [
      { id: 'child', name: 'file', type: 'string', valueSource: 'source-filename', description: 'Historical notes.' },
    ] },
  ] }
  render(<SchemaView definition={definition} recordScope="records" />)
  expect(screen.queryByRole('button', { name: 'Edit file' })).not.toBeInTheDocument()
  expect(screen.queryAllByTitle(/click to edit/)).toHaveLength(0)
  fireEvent.click(screen.getByRole('button', { name: 'Collapse record' }))
  expect(screen.queryByRole('listitem', { name: 'file' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Expand record' }))
  expect(screen.getByRole('listitem', { name: 'file' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Code' }))
  expect(screen.getByText(/"source-filename"/)).toHaveTextContent('"id": "child"')
  expect(list).not.toHaveBeenCalled()
  expect(definition.recordDescription).toBe('')
})
