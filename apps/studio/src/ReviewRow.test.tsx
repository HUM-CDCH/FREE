// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import {render, screen} from '@testing-library/react'
import {expect, it} from 'vitest'
import ReviewRow from './ReviewRow'
import type {RailRow} from './reviewVocabulary'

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
