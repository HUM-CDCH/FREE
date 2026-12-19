import { describe, expect, it } from 'vitest'
import type { ProposedSchemaEdit } from './schemaEdit.contract.js'
import { nodesToTemplate, templateToNodes, type SchemaNode } from 'extraction/schema'
import {
  deriveSchemaProposal,
  diffSchemaRevisions,
  preserveNodeIdsFromBase,
  replaySchemaChanges,
  summarizeSchemaRevision,
  toggleAcceptedSchemaChange,
} from './schemaChanges.js'

function proposed(fields: ProposedSchemaEdit['fields'], additions: ProposedSchemaEdit['additions'] = []): ProposedSchemaEdit {
  return { status: 'proposed', fields, additions, issues: [] }
}

describe('summarizeSchemaRevision', () => {
  it('reports an evidence policy change without calling the schema unchanged', () => {
    const previous = { recordDescription: 'One record.', schemaNodes: [
      { id: 'a', name: 'status', type: 'string' as const, evidencePolicy: 'quoted' as const },
    ] }
    const current = { ...previous, schemaNodes: [
      { ...previous.schemaNodes[0], evidencePolicy: 'derived' as const },
    ] }
    expect(summarizeSchemaRevision(previous, current)).toBe('1 evidence policy updated')
  })

  it('names an explicit Article or Catalog choice, and never reports an inherited scope as a change', () => {
    const tree = { recordDescription: 'One record.', schemaNodes: [{ id: 'a', name: 'site', type: 'string' as const }] }
    expect(summarizeSchemaRevision({ ...tree, recordScope: null }, { ...tree, recordScope: 'records' })).toBe('Saved as many records per document')
    expect(summarizeSchemaRevision({ ...tree, recordScope: 'records' }, { ...tree, recordScope: 'document',
      recordDescription: 'One article.' })).toBe('Saved as one record per document, 1 record description updated')
    expect(summarizeSchemaRevision({ ...tree, recordScope: 'records' }, { ...tree, recordScope: 'records' })).toBe('No structural changes')
  })

  it('derives structural changes from stable ids and order', () => {
    const previous: SchemaNode[] = [
      { id: 'a', name: 'site', type: 'string' },
      {
        id: 'group',
        name: 'burial',
        type: 'object',
        children: [{ id: 'b', name: 'year', type: 'number' }],
      },
    ]
    const current: SchemaNode[] = [
      {
        id: 'group',
        name: 'grave',
        type: 'object',
        children: [
          { id: 'b', name: 'year', type: 'string', description: 'Recorded year' },
          { id: 'c', name: 'place', type: 'string' },
        ],
      },
      { id: 'a', name: 'site', type: 'string' },
    ]

    expect(
      summarizeSchemaRevision(
        { recordDescription: 'One record.', schemaNodes: previous },
        { recordDescription: 'One record.', schemaNodes: current },
      ),
    ).toBe(
      '1 added, 1 renamed, 1 retyped, 1 description updated, 2 moved',
    )
    expect(
      summarizeSchemaRevision(null, {
        recordDescription: 'One record.',
        schemaNodes: current,
      }),
    ).toBe('Initial schema')
  })
})

describe('deriveSchemaProposal', () => {
  it('keeps arithmetic through a compatible edit and identifies a changed calculation in history', () => {
    const node: SchemaNode = { id: 'n', name: 'change', type: 'number', evidencePolicy: 'derived', calculation: 'difference' }
    const before = { recordDescription: 'Report', schemaNodes: [node] }
    const after = { ...before, schemaNodes: [{ ...node, calculation: 'sum' as const }] }
    expect(summarizeSchemaRevision(before, after)).toBe('1 calculation updated')
    const edit = (type: 'integer' | 'string') => deriveSchemaProposal([node], proposed({ n: { name: 'net', type, removed: false } }))
    expect(edit('integer').nodes[0]?.calculation).toBe('difference')
    expect(edit('string').nodes[0]?.calculation).toBeUndefined()
  })

  it('preserves evidence policy across a rename and type edit and its review replay', () => {
    const original: SchemaNode[] = [{ id: 'a', name: 'status', type: 'string', evidencePolicy: 'derived' }]
    const result = deriveSchemaProposal(original, proposed({
      a: { name: 'count', type: 'integer', removed: false },
    }))
    expect(result.nodes).toEqual([{ id: 'a', name: 'count', type: 'integer', evidencePolicy: 'derived' }])
    expect(result.changes[0].before?.evidencePolicy).toBe('derived')
    expect(result.changes[0].after?.evidencePolicy).toBe('derived')
    expect(replaySchemaChanges(original, result.changes, new Set(['a'])).nodes).toEqual(result.nodes)
  })

  it('leaves an unchanged repeating scalar field untouched', () => {
    const original = templateToNodes({ dates: ['date'] })

    const result = deriveSchemaProposal(original, proposed({
      [original[0].id]: { name: 'dates', type: 'array', itemType: 'date', removed: false },
    }))

    expect(result.changes).toEqual([])
    expect(nodesToTemplate(result.nodes)).toEqual({ dates: ['date'] })
  })

  it('keeps rename and retype on one complete change record', () => {
    const original: SchemaNode[] = [{ id: 'a', name: 'old', type: 'string', description: 'keep' }]
    const result = deriveSchemaProposal(original, proposed({
      a: { name: 'new', type: 'number', removed: false },
    }))

    expect(result.changes).toEqual([expect.objectContaining({
      id: 'a',
      before: original[0],
      after: { id: 'a', name: 'new', type: 'number', description: 'keep' },
    })])
    expect(result.reviewNodes).toHaveLength(1)
  })

  it('does not manufacture ancestor changes for a nested field edit', () => {
    const original: SchemaNode[] = [{
      id: 'group',
      name: 'group',
      type: 'object',
      children: [{ id: 'child', name: 'child', type: 'string' }],
    }]
    const result = deriveSchemaProposal(original, proposed({
      group: { name: 'group', type: 'object', removed: false },
      child: { name: 'renamed', type: 'string', removed: false },
    }))

    expect(result.changes).toEqual([expect.objectContaining({ id: 'child', kind: 'modified' })])
  })

  it('resolves additions only through the post-edit namespace', () => {
    const original: SchemaNode[] = [{ id: 'g', name: 'group', type: 'object', children: [] }]
    const result = deriveSchemaProposal(original, proposed(
      { g: { name: 'renamed', type: 'object', removed: false } },
      [
        { path: ['renamed', 'child'], type: 'string' },
        { path: ['group', 'child'], type: 'string' },
      ],
    ))

    expect(result.nodes[0].children).toEqual([expect.objectContaining({ name: 'child' })])
    expect(result.issues).toContainEqual({ kind: 'unknown-key', key: 'group.child' })
    expect(result.changes.filter(({ kind }) => kind === 'added')).toEqual([
      expect.objectContaining({ outcome: 'applied' }),
      expect.objectContaining({ outcome: 'unresolved', reason: expect.any(String) }),
    ])
  })

  it('gives an added group and child distinct provisional ids', () => {
    const result = deriveSchemaProposal([], proposed({}, [
      { path: ['new_group'], type: 'object' },
      { path: ['new_group', 'new_child'], type: 'string' },
    ]))

    expect(result.nodes).toEqual([expect.objectContaining({
      id: expect.any(String),
      name: 'new_group',
      children: [expect.objectContaining({ id: expect.any(String), name: 'new_child' })],
    })])
    expect(result.changes).toHaveLength(2)
    expect(new Set(result.changes.map(({ id }) => id)).size).toBe(2)
  })

  it('pins closed sets while retaining a rename', () => {
    const original: SchemaNode[] = [{ id: 'e', name: 'gender', type: 'string', allowedValues: ['woman', 'man'] }]
    const result = deriveSchemaProposal(original, proposed({
      e: { name: 'sex', type: 'number', removed: false },
    }))

    expect(result.nodes[0]).toEqual({ ...original[0], name: 'sex' })
    expect(result.changes[0]).toMatchObject({ outcome: 'conflict', reason: expect.any(String) })
  })

  it('sets a closed set proposed for a plain string field', () => {
    const original: SchemaNode[] = [{ id: 'm', name: 'model_type', type: 'string' }]
    const result = deriveSchemaProposal(original, proposed({
      m: { name: 'model_type', type: 'string', removed: false, allowedValues: ['encoder', 'decoder', 'both'] },
    }))

    expect(result.nodes[0]).toEqual({ ...original[0], allowedValues: ['encoder', 'decoder', 'both'] })
    expect(result.changes[0]).toMatchObject({ outcome: 'applied' })
  })

  it('clears an existing closed set back to free text', () => {
    const original: SchemaNode[] = [{ id: 'e', name: 'gender', type: 'string', allowedValues: ['woman', 'man'] }]
    const result = deriveSchemaProposal(original, proposed({
      e: { name: 'gender', type: 'string', removed: false, allowedValues: [] },
    }))

    expect(result.nodes[0]).toEqual({ id: 'e', name: 'gender', type: 'string' })
  })

  it('sets and clears a field description from an edit', () => {
    const original: SchemaNode[] = [{ id: 'a', name: 'title', type: 'string' }]

    const described = deriveSchemaProposal(original, proposed({
      a: { name: 'title', type: 'string', removed: false, description: 'Original document title' },
    }))
    expect(described.nodes[0]).toEqual({ ...original[0], description: 'Original document title' })

    const cleared = deriveSchemaProposal(described.nodes, proposed({
      a: { name: 'title', type: 'string', removed: false, description: '' },
    }))
    expect(cleared.nodes[0]).toEqual(original[0])
  })

  it.each([
    ['replace', { description: 'New note.' }, 'New note.', undefined],
    ['same text', { description: ' Original note. ' }, 'Original note.', 'suggested'],
    ['rename only', { name: 'heading' }, 'Original note.', 'suggested'],
    ['rename with the same note', { name: 'heading', description: ' Original note. ' }, 'Original note.', 'suggested'],
    ['type change only', { type: 'date' }, 'Original note.', 'suggested'],
    ['change to group', { type: 'object' }, 'Original note.', 'suggested'],
    ['clear', { description: '' }, undefined, undefined],
  ] as const)('keeps suggested provenance only for unchanged chat notes: %s', (_label, edit, description, source) => {
    const original: SchemaNode[] = [{ id: 'a', name: 'title', type: 'string', description: 'Original note.', descriptionSource: 'suggested' }]
    const field = { name: 'title', type: 'string', removed: false, ...edit } as const
    const proposal = deriveSchemaProposal(original, proposed({ a: field }))
    const [saved] = replaySchemaChanges(original, proposal.changes, new Set(['a'])).nodes
    expect(saved).toMatchObject({ name: field.name, type: field.type })
    expect(saved.description).toBe(description)
    expect(saved.descriptionSource).toBe(source)
  })

  it.each(['source-filename', 'document'] as const)('keeps valueSource %s on a field an applied edit renames and notes', (valueSource) => {
    const original: SchemaNode[] = [{ id: 'f', name: 'file', type: 'string', valueSource }]
    const proposal = deriveSchemaProposal(original, proposed({
      f: { name: 'file_name', type: 'string', removed: false, description: 'Where the record comes from.' },
    }))
    const [saved] = replaySchemaChanges(original, proposal.changes, new Set(['f'])).nodes
    expect(saved).toEqual({ id: 'f', name: 'file_name', type: 'string', description: 'Where the record comes from.', valueSource })
    // A retype keeps it too, as the editor's field form does.
    const retyped = deriveSchemaProposal(original, proposed({ f: { name: 'file', type: 'object', removed: false } }))
    expect(retyped.nodes[0]).toEqual({ id: 'f', name: 'file', type: 'object', valueSource, children: [] })
  })

  it('leaves an untouched allowed set and description when an edit omits them', () => {
    const original: SchemaNode[] = [
      { id: 'e', name: 'gender', type: 'string', allowedValues: ['woman', 'man'], description: 'Recorded sex' },
    ]
    const result = deriveSchemaProposal(original, proposed({
      e: { name: 'sex', type: 'string', removed: false },
    }))

    expect(result.nodes[0]).toEqual({ ...original[0], name: 'sex' })
  })

  it('treats an explicit null the same as an omitted allowed set and description', () => {
    const original: SchemaNode[] = [
      { id: 'e', name: 'gender', type: 'string', allowedValues: ['woman', 'man'], description: 'Recorded sex' },
    ]
    const result = deriveSchemaProposal(original, proposed({
      e: { name: 'sex', type: 'string', removed: false, description: null, allowedValues: null },
    }))

    expect(result.nodes[0]).toEqual({ ...original[0], name: 'sex' })
  })

  it('carries allowed values and a description on a new string field', () => {
    const result = deriveSchemaProposal([], proposed({}, [
      { path: ['model_type'], type: 'string', allowedValues: ['encoder', 'decoder', 'both'], description: 'Architecture family' },
    ]))

    expect(result.nodes).toEqual([expect.objectContaining({
      name: 'model_type',
      allowedValues: ['encoder', 'decoder', 'both'],
      description: 'Architecture family',
    })])
  })

  it('rejects a rename that would duplicate a sibling field', () => {
    const original: SchemaNode[] = [
      { id: 'a', name: 'first', type: 'string' },
      { id: 'b', name: 'second', type: 'number' },
    ]

    const result = deriveSchemaProposal(original, proposed({
      a: { name: 'second', type: 'string', removed: false },
      b: { name: 'second', type: 'number', removed: false },
    }))

    expect(result.nodes).toEqual(original)
    expect(result.changes).toEqual([
      expect.objectContaining({ id: 'a', outcome: 'conflict', reason: expect.stringContaining('second') }),
    ])
  })

  it('materialises and removes children across the container boundary, keeping a note the edit omits', () => {
    const original: SchemaNode[] = [
      { id: 'leaf', name: 'leaf', type: 'string' },
      { id: 'group', name: 'group', type: 'object', description: 'rule', children: [{ id: 'child', name: 'child', type: 'string' }] },
    ]
    const result = deriveSchemaProposal(original, proposed({
      leaf: { name: 'leaf', type: 'object', removed: false },
      group: { name: 'group', type: 'string', removed: false },
      child: { name: 'child', type: 'string', removed: false },
    }))

    expect(result.nodes[0]).toEqual({ id: 'leaf', name: 'leaf', type: 'object', children: [] })
    expect(result.nodes[1]).toEqual({ id: 'group', name: 'group', type: 'string', description: 'rule' })
    const groupChange = result.changes.find(({ id }) => id === 'group')
    expect(groupChange).toMatchObject({ kind: 'modified', outcome: 'applied' })
    expect(groupChange).not.toHaveProperty('reason')
  })

  it('removes a subtree atomically and retains mixed valid changes', () => {
    const original: SchemaNode[] = [
      { id: 'g', name: 'group', type: 'object', description: 'group rule', children: [{ id: 'c', name: 'child', type: 'string' }] },
      { id: 'x', name: 'title', type: 'string' },
    ]
    const result = deriveSchemaProposal(original, proposed({
      g: { name: 'group', type: 'object', removed: true },
      c: { name: 'child', type: 'string', removed: false },
      x: { name: 'heading', type: 'string', removed: false },
    }, [{ path: ['missing', 'new'], type: 'string' }]))

    expect(result.nodes).toEqual([{ id: 'x', name: 'heading', type: 'string' }])
    expect(result.reviewNodes[0]).toEqual(original[0])
    expect(result.issues).toContainEqual({ kind: 'unknown-key', key: 'missing.new' })
    expect(result.changes.find(({ id }) => id === 'g')).toMatchObject({
      kind: 'removed',
      outcome: 'applied',
    })
  })

  it('replays parent and child decisions independently from the original tree', () => {
    const original: SchemaNode[] = [{
      id: 'group', name: 'group', type: 'object', description: 'keep',
      children: [{ id: 'child', name: 'child', type: 'string', description: 'also keep' }],
    }]
    const proposal = deriveSchemaProposal(original, proposed({
      group: { name: 'renamed', type: 'object', removed: false },
      child: { name: 'renamed_child', type: 'string', removed: false },
    }))

    expect(replaySchemaChanges(original, proposal.changes, new Set(['group'])).nodes).toEqual([{
      ...original[0], name: 'renamed', children: [original[0].children![0]],
    }])
    expect(replaySchemaChanges(original, proposal.changes, new Set(['child'])).nodes).toEqual([{
      ...original[0], children: [{ ...original[0].children![0], name: 'renamed_child' }],
    }])
  })

  it('applies a sibling swap atomically and blocks a partial selection', () => {
    const original: SchemaNode[] = [
      { id: 'a', name: 'first', type: 'string' },
      { id: 'b', name: 'second', type: 'string' },
    ]
    const proposal = deriveSchemaProposal(original, proposed({
      a: { name: 'second', type: 'string', removed: false },
      b: { name: 'first', type: 'string', removed: false },
    }))

    expect(replaySchemaChanges(original, proposal.changes, new Set(['a', 'b'])).nodes).toEqual([
      { ...original[0], name: 'second' },
      { ...original[1], name: 'first' },
    ])
    const replayed = replaySchemaChanges(original, proposal.changes, new Set(['a']))

    expect(replayed.nodes).toEqual(original)
    expect(replayed.outcomes.get('a')).toBe('unresolved')
    expect(replayed.appliedCount).toBe(0)
    expect(replayed.hasChanges).toBe(false)
  })

  it('blocks a combined rename and retype when its rename cannot materialise', () => {
    const original: SchemaNode[] = [
      { id: 'a', name: 'first', type: 'string' },
      { id: 'b', name: 'second', type: 'string' },
    ]
    const proposal = deriveSchemaProposal(original, proposed({
      a: { name: 'second', type: 'number', removed: false },
      b: { name: 'first', type: 'string', removed: false },
    }))

    const replayed = replaySchemaChanges(original, proposal.changes, new Set(['a']))

    expect(replayed.nodes).toEqual(original)
    expect(replayed.outcomes.get('a')).toBe('unresolved')
    expect(replayed.appliedCount).toBe(0)
    expect(replayed.hasChanges).toBe(false)
  })

  it('replays additions by resolved parent id and reports rejected dependencies', () => {
    const original: SchemaNode[] = [{ id: 'group', name: 'group', type: 'object', children: [] }]
    const proposal = deriveSchemaProposal(original, proposed(
      { group: { name: 'renamed', type: 'object', removed: false } },
      [{ path: ['renamed', 'child'], type: 'string' }],
    ))
    const addition = proposal.changes.find(({ kind }) => kind === 'added')!

    expect(addition.parentId).toBe('group')
    expect(replaySchemaChanges(original, proposal.changes, new Set([addition.id])).nodes).toEqual([{
      ...original[0], children: [addition.after],
    }])

    const nested = deriveSchemaProposal([], proposed({}, [
      { path: ['new_group'], type: 'object' },
      { path: ['new_group', 'new_child'], type: 'string' },
    ]))
    const [group, child] = nested.changes
    const replayed = replaySchemaChanges([], nested.changes, new Set([child.id]))
    expect(replayed.nodes).toEqual([])
    expect(replayed.outcomes.get(group.id)).toBe('rejected')
    expect(replayed.outcomes.get(child.id)).toBe('unresolved')
  })

  it('restores a modified parent required by a reselected child addition', () => {
    const original: SchemaNode[] = [{ id: 'group', name: 'group', type: 'string' }]
    const proposal = deriveSchemaProposal(original, proposed(
      { group: { name: 'group', type: 'object', removed: false } },
      [{ path: ['group', 'child'], type: 'string' }],
    ))
    const child = proposal.changes.find(({ kind }) => kind === 'added')!
    const accepted = new Set(proposal.changes.map(({ id }) => id))

    const withoutParent = toggleAcceptedSchemaChange(proposal.changes, accepted, 'group')
    const withChildReselected = toggleAcceptedSchemaChange(proposal.changes, withoutParent, child.id)

    expect(withoutParent).toEqual(new Set())
    expect(withChildReselected).toEqual(new Set(['group', child.id]))
    expect(replaySchemaChanges(original, proposal.changes, withChildReselected).hasChanges).toBe(true)
  })

  it('turns a scalar array into an array of records when the proposal adds a child', () => {
    const original: SchemaNode[] = [{ id: 'entries', name: 'entries', type: 'array', itemType: 'date' }]

    const result = deriveSchemaProposal(original, proposed(
      { entries: { name: 'entries', type: 'array', itemType: null, removed: false } },
      [{ path: ['entries', 'label'], type: 'string' }],
    ))

    expect(result.nodes).toEqual([{
      id: 'entries',
      name: 'entries',
      type: 'array',
      children: [expect.objectContaining({ name: 'label', type: 'string' })],
    }])
    expect(result.changes).toEqual([
      expect.objectContaining({ id: 'entries', kind: 'modified' }),
      expect.objectContaining({ kind: 'added', outcome: 'applied', dependsOn: ['entries'] }),
    ])
    expect(result.issues).toEqual([])
  })

  it('does not report descendant edits when a record array becomes a scalar array', () => {
    const original: SchemaNode[] = [{
      id: 'entries',
      name: 'entries',
      type: 'array',
      children: [{ id: 'label', name: 'label', type: 'string' }],
    }]

    const result = deriveSchemaProposal(original, proposed({
      entries: { name: 'entries', type: 'array', itemType: 'date', removed: false },
      label: { name: 'renamed_label', type: 'string', removed: false },
    }))

    expect(result.nodes).toEqual([{ id: 'entries', name: 'entries', type: 'array', itemType: 'date' }])
    expect(result.changes).toEqual([
      expect.objectContaining({ id: 'entries', kind: 'modified', outcome: 'applied' }),
    ])
  })

  it('adds a repeating scalar with its requested item type', () => {
    const result = deriveSchemaProposal([], proposed({}, [
      { path: ['dates'], type: 'array', itemType: 'date' },
    ]))

    expect(result.nodes).toEqual([
      expect.objectContaining({ name: 'dates', type: 'array', itemType: 'date' }),
    ])
    expect(result.changes).toEqual([
      expect.objectContaining({ kind: 'added', outcome: 'applied' }),
    ])
  })

  it('does not materialize an array of records for an unresolved deep addition', () => {
    const original: SchemaNode[] = [{ id: 'entries', name: 'entries', type: 'array', itemType: 'date' }]

    const result = deriveSchemaProposal(original, proposed(
      { entries: { name: 'entries', type: 'array', itemType: 'date', removed: false } },
      [{ path: ['entries', 'missing', 'label'], type: 'string' }],
    ))

    expect(result.nodes).toEqual(original)
    expect(result.changes).toEqual([
      expect.objectContaining({ kind: 'added', outcome: 'unresolved' }),
    ])
    expect(result.issues).toContainEqual({ kind: 'unknown-key', key: 'entries.missing.label' })
  })

  it('preserves recordIdentity on eligible scalar type changes and drops it on ineligible types', () => {
    const original: SchemaNode[] = [{ id: 'rid', name: 'record_id', type: 'string', recordIdentity: true }]
    const kept = deriveSchemaProposal(original, proposed({ rid: { name: 'record_id', type: 'verbatim-string', removed: false } }))
    expect(kept.nodes[0]).toEqual({ id: 'rid', name: 'record_id', type: 'verbatim-string', recordIdentity: true })
    const dropped = deriveSchemaProposal(original, proposed({ rid: { name: 'record_id', type: 'boolean', removed: false } }))
    expect(dropped.nodes[0]).toEqual({ id: 'rid', name: 'record_id', type: 'boolean' })
  })
})

describe('preserveNodeIdsFromBase and path-aligned revision diffs', () => {
  it('reuses existing node IDs at matching field paths and mints fresh IDs for new paths', () => {
    const base: SchemaNode[] = [
      { id: 'orig-title', name: 'title', type: 'string' },
      {
        id: 'orig-meta',
        name: 'meta',
        type: 'object',
        children: [{ id: 'orig-year', name: 'year', type: 'integer' }],
      },
    ]
    const regenerated: SchemaNode[] = [
      { id: 'fresh-title', name: 'title', type: 'string', description: 'Main title' },
      {
        id: 'fresh-meta',
        name: 'meta',
        type: 'object',
        children: [
          { id: 'fresh-year', name: 'year', type: 'integer' },
          { id: 'fresh-place', name: 'place', type: 'string' },
        ],
      },
    ]

    const preserved = preserveNodeIdsFromBase(regenerated, base)
    expect(preserved[0]?.id).toBe('orig-title')
    expect(preserved[1]?.id).toBe('orig-meta')
    expect(preserved[1]?.children?.[0]?.id).toBe('orig-year')
    expect(preserved[1]?.children?.[1]?.id).toBe('fresh-place')
  })

  it('aligns regenerated UUIDs by path in diffSchemaRevisions and summarizeSchemaRevision without false add/remove pairs', () => {
    const rev1 = {
      recordDescription: 'Work',
      schemaNodes: [
        { id: 'uuid-1-title', name: 'title', type: 'string' as const, description: 'Original title' },
        {
          id: 'uuid-1-pub',
          name: 'publication',
          type: 'object' as const,
          children: [{ id: 'uuid-1-year', name: 'year', type: 'integer' as const }],
        },
        { id: 'uuid-1-dropped', name: 'legacy_code', type: 'string' as const },
      ],
    }
    const rev2 = {
      recordDescription: 'Work',
      schemaNodes: [
        { id: 'uuid-2-title', name: 'title', type: 'string' as const, description: 'Original title' },
        {
          id: 'uuid-2-pub',
          name: 'publication',
          type: 'object' as const,
          children: [{ id: 'uuid-2-year', name: 'year', type: 'string' as const }],
        },
        { id: 'uuid-2-added', name: 'shelfmark', type: 'string' as const },
      ],
    }

    const diff = diffSchemaRevisions(rev1, rev2)
    expect(diff.beforeIdToAfterId.get('uuid-1-title')).toBe('uuid-2-title')
    expect(diff.beforeIdToAfterId.get('uuid-1-pub')).toBe('uuid-2-pub')
    expect(diff.beforeIdToAfterId.get('uuid-1-year')).toBe('uuid-2-year')

    // Unchanged 'title' must produce zero changes (not removed + added), 'year' is modified (not moved/removed+added)
    expect(diff.counts).toEqual({ added: 1, removed: 1, modified: 1, total: 3 })
    expect(diff.changes.map((c) => [c.after?.name ?? c.before?.name, c.kind])).toEqual([
      ['year', 'modified'],
      ['shelfmark', 'added'],
      ['legacy_code', 'removed'],
    ])
    // In reviewNodes, legacy_code (removed) sits directly above its replacement shelfmark (added)
    expect(diff.reviewNodes.map((n) => n.name)).toEqual(['title', 'publication', 'legacy_code', 'shelfmark'])
    expect(summarizeSchemaRevision(rev1, rev2)).toBe('1 added, 1 removed, 1 retyped')
  })

  it('keeps summarizeSchemaRevision consistent with diffSchemaRevisions for allowedValues and prepended siblings (R12-3)', () => {
    const baseAllowed = {
      recordDescription: 'Records.',
      schemaNodes: [{ id: 'f-status', name: 'status', type: 'string' as const, allowedValues: ['draft'] }],
    }
    const nextAllowed = {
      recordDescription: 'Records.',
      schemaNodes: [{ id: 'f-status', name: 'status', type: 'string' as const, allowedValues: ['draft', 'final'] }],
    }
    expect(summarizeSchemaRevision(baseAllowed, nextAllowed)).toBe('1 allowed values updated')
    expect(diffSchemaRevisions(baseAllowed, nextAllowed).summary).toBe('1 allowed values updated')

    const twoSibs = {
      recordDescription: 'Records.',
      schemaNodes: [
        { id: 'f-a', name: 'alpha', type: 'string' as const },
        { id: 'f-b', name: 'beta', type: 'string' as const },
      ],
    }
    const prepended = {
      recordDescription: 'Records.',
      schemaNodes: [
        { id: 'f-0', name: 'prefix', type: 'string' as const },
        { id: 'f-a', name: 'alpha', type: 'string' as const },
        { id: 'f-b', name: 'beta', type: 'string' as const },
      ],
    }
    expect(summarizeSchemaRevision(twoSibs, prepended)).toBe('1 added')
    expect(diffSchemaRevisions(twoSibs, prepended).summary).toBe('1 added')
  })
})
