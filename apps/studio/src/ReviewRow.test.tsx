// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import {cleanup, fireEvent, render, screen, within} from '@testing-library/react'
import {afterEach, expect, it, vi} from 'vitest'
import DisagreementChoice from './DisagreementChoice'
import ReviewedValueEditor from './ui/ReviewedValueEditor'
import ReviewRow from './ReviewRow'
import ReviewFocus from './ReviewFocus'
import type {RailRow} from './reviewVocabulary'
import {DoubtGlyph} from './ui/icons'

afterEach(cleanup)

it('shows a reading field as a placeholder, then the text written so far, marked while it is written',()=>{
  const row=(value:unknown,writing:boolean)=>({key:'reading:0:title',resultPath:['records',0,'title'],name:'title',value,extracted:null,kind:'reading',
    link:null,chip:writing?{text:'writing',style:'neutral'}:null,evidence:null,doubt:null,changed:false,page:null}) as RailRow
  const show=(value:unknown,writing:boolean)=><ReviewRow row={row(value,writing)} selected={false} pinned={false} onSelect={()=>{}} canDecide={false}
    saved={false} editing={false} node={null} onDecide={()=>{}} onEdit={()=>{}} onCancelEdit={()=>{}} onUndo={()=>{}}/>
  const view=render(show(null,false))
  expect(screen.getByRole('img',{name:'Reading'})).toBeInTheDocument()
  view.rerender(show('First',true))
  expect(screen.getByText('First')).toBeVisible()
  expect(screen.getByText('writing')).toBeVisible()
  expect(screen.queryByRole('img',{name:'Reading'})).toBeNull()
  view.rerender(show([{name:'Anna'},{name:'Peter'}],false))
  expect(screen.getByText('Anna; Peter')).toBeVisible()
  expect(screen.queryByText('writing')).toBeNull()
})

it('hides verbose reason and sample notes on collapsed rows while keeping aria-label, caveat pill, and clean focus ring',()=>{
  const base:RailRow={
    key:'v1',resultPath:['records',0,'title'],name:'title',value:'Unit 7',extracted:'Unit 7',kind:'to-check',
    link:{resultPath:['records',0,'title'],evidenceAnchorId:'a1',verbatim:true},
    chip:{text:'p.1',style:'link'},evidence:null,doubt:null,
    reason:'Uncertain model reading · model estimate',assessmentReasons:['token'],
    caveatPill:{text:'uncertain reading',tone:'stale'},changed:false,page:1,
  }
  const show=(row:RailRow,selected=false)=><ReviewRow row={row} selected={selected} pinned={false} onSelect={()=>{}} canDecide={false}
    saved={false} editing={false} node={null} onDecide={()=>{}} onEdit={()=>{}} onCancelEdit={()=>{}} onUndo={()=>{}}/>

  const view=render(show(base,false))
  const button=screen.getByRole('button')
  expect(button).toHaveAccessibleName(/To check title Unit 7 p\.1, Uncertain model reading · model estimate/)
  expect(button).not.toHaveAttribute('title')
  expect(button.className).not.toMatch(/focus-visible:ring/)
  expect(screen.queryByText(/Uncertain model reading/)).toBeNull()
  const pill=screen.getByText('uncertain reading')
  expect(pill).toBeVisible()
  expect(pill).toHaveClass('bg-stale-soft','text-stale-ink','text-overline')
  expect(pill.closest('span.flex-col')).not.toBeNull()

  // Early sample hides inline "From the rest of the document" text when collapsed but keeps it in aria-label.
  view.rerender(show({...base,reason:null,assessmentReasons:undefined,caveatPill:undefined,early:true},false))
  expect(screen.getByRole('button')).toHaveAccessibleName(/From the rest of the document/)
  expect(screen.queryByText(/From the rest of the document/)).toBeNull()

  // Selected row hides the pill and reveals full explanation in the expansion.
  view.rerender(show(base,true))
  expect(screen.queryByText('uncertain reading')).toBeNull()
  expect(screen.getByText('Uncertain model reading.')).toBeVisible()
})

it('renders DoubtGlyph in golden amber by default rather than evidence blue',()=>{
  const {container,rerender}=render(<DoubtGlyph />)
  const svg=container.querySelector('svg')!
  expect(svg).toHaveClass('text-stale-ink')
  expect(svg).not.toHaveClass('text-ev')
  rerender(<DoubtGlyph className="text-ink-muted" />)
  expect(container.querySelector('svg')).toHaveClass('text-ink-muted')
})

it('renders occurrence navigation only inside open value details when N >= 2',()=>{
  const row:RailRow={
    key:'v1',resultPath:['records',0,'title'],name:'title',value:'Paris',extracted:'Paris',kind:'to-check',
    link:{resultPath:['records',0,'title'],evidenceAnchorId:'a_p1_s0',verbatim:true},
    chip:{text:'p.1',style:'link'},evidence:null,doubt:null,changed:false,page:1,
  }
  const onPrevious=vi.fn(), onNext=vi.fn()
  const show=(selected:boolean,total:number)=><ReviewRow row={row} selected={selected} pinned={false} onSelect={()=>{}} canDecide={false}
    saved={false} editing={false} node={null} onDecide={()=>{}} onEdit={()=>{}} onCancelEdit={()=>{}} onUndo={()=>{}}
    occurrence={{current:2,total,onPrevious,onNext}}/>

  // Never on a closed row, even when N >= 2.
  const view=render(show(false,5))
  expect(screen.queryByRole('group',{name:'Occurrences in the document'})).toBeNull()

  // Never when N < 2.
  view.rerender(show(true,1))
  expect(screen.queryByRole('group',{name:'Occurrences in the document'})).toBeNull()

  // Shown in open ReviewRow expansion when N >= 2.
  view.rerender(show(true,5))
  const group=screen.getByRole('group',{name:'Occurrences in the document'})
  expect(group).toHaveClass('-ml-2')
  const prev=within(group).getByRole('button',{name:'Previous occurrence'})
  const next=within(group).getByRole('button',{name:'Next occurrence'})
  expect(prev).toHaveClass('size-8','rounded-control')
  expect(prev.className).not.toMatch(/focus-visible:ring/)
  expect(next).toHaveClass('size-8','rounded-control')
  expect(next.className).not.toMatch(/focus-visible:ring/)
  const readout=within(group).getByText('2 of 5')
  expect(readout).toHaveClass('text-compact','text-ink-muted','tabular-nums')
  expect(readout).toHaveAttribute('aria-live','polite')
  fireEvent.click(prev)
  fireEvent.click(next)
  expect(onPrevious).toHaveBeenCalledTimes(1)
  expect(onNext).toHaveBeenCalledTimes(1)

  // Also shown in ReviewFocus on the source row when N >= 2.
  view.rerender(<ReviewFocus article={false} queue={[{key:'v1',ownerKey:'v1',record:null,row}]} sameSnapshot blocked={new Set()}
    current={row} recordLabel="Record 1" editing={false} node={null} headingRef={{current:null}}
    onDecide={()=>{}} onEdit={()=>{}} onCancelEdit={()=>{}} onUndo={()=>{}} onNext={()=>{}} onPrevious={()=>{}} onGo={()=>{}}
    occurrence={{current:2,total:5,onPrevious,onNext}}/>)
  expect(screen.getByText('Page 1')).toBeVisible()
  expect(within(screen.getByRole('group',{name:'Occurrences in the document'})).getByText('2 of 5')).toBeVisible()
})

it('accepts a fractional review from the form submit button', () => {
  const save = vi.fn()
  render(<ReviewedValueEditor node={{ id: 'weight', name: 'weight', type: 'number' }} initial={3} onSave={save} onCancel={() => {}} saveLabel="Save" />)
  const amount = screen.getByRole('spinbutton')
  fireEvent.change(amount, { target: { value: '12.7' } })
  expect(amount).toBeValid()
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(save).toHaveBeenCalledWith(12.7)
})

it('waits for confirmation after the last choice when a review asks for explicit approval', () => {
  const choose = vi.fn()
  render(<DisagreementChoice parts={['x', 'y'].map(part => ({
      part, path: [part], alternatives: [1, 2].map(value => ({ value, pages: null })),
    }))} onChoose={choose} confirm="Approve readings" />)
  const approve = screen.getByRole('button', { name: 'Approve readings' })
  fireEvent.click(screen.getAllByRole('button', { name: 'Use 2' })[0]!)
  expect(approve).toBeDisabled()
  fireEvent.click(screen.getAllByRole('button', { name: 'Use 1' })[1]!)
  expect(choose).not.toHaveBeenCalled()
  fireEvent.click(approve)
  expect(choose).toHaveBeenCalledWith([{ path: ['x'], value: 2 }, { path: ['y'], value: 1 }])
})
