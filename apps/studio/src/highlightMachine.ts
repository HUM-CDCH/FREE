import { setup } from 'xstate'

/**
 * The document toolbar's "Highlight everything" switch and the Results selection: with the switch on, every value's
 * marks show until a value is selected; selecting one isolates its marks until it is deselected or the switch is
 * turned on again. The switch shows what is drawn: on only in `everything`.
 */
export const highlightMachine = setup({
  types: {} as { events: { type: 'toggle' } | { type: 'select' } | { type: 'deselect' } },
}).createMachine({
  id: 'highlight', initial: 'everything',
  states: {
    everything: { on: { toggle: 'off', select: 'isolated' } },
    isolated: { on: { toggle: 'everything', deselect: 'everything', select: 'isolated' } },
    off: { on: { toggle: 'everything' } },
  },
})
