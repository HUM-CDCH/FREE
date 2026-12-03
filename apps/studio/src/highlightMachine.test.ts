import { createActor } from 'xstate'
import { describe, expect, it } from 'vitest'
import { highlightMachine } from './highlightMachine'

function after(...events: ('toggle' | 'select' | 'deselect')[]) {
  const actor = createActor(highlightMachine).start()
  for (const type of events) actor.send({ type })
  return actor.getSnapshot().value
}

describe('Highlight everything', () => {
  it('shows every mark until a value is selected', () => {
    expect(after()).toBe('everything')
    expect(after('deselect')).toBe('everything')
    expect(after('select')).toBe('isolated')
  })
  it('isolates each new selection until it is deselected', () => {
    expect(after('select', 'select')).toBe('isolated')
    expect(after('select', 'deselect')).toBe('everything')
  })
  it('turns back on over a selection, which the next selection isolates again', () => {
    expect(after('select', 'toggle')).toBe('everything')
    expect(after('select', 'toggle', 'select')).toBe('isolated')
  })
  it('stays off whatever is selected until switched on', () => {
    expect(after('toggle')).toBe('off')
    expect(after('toggle', 'select', 'deselect')).toBe('off')
    expect(after('toggle', 'select', 'toggle')).toBe('everything')
  })
})
