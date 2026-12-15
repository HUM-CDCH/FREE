// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import {cleanup,fireEvent,render,screen} from '@testing-library/react'
import {afterEach,expect,it,vi} from 'vitest'
import ReviewedValueEditor from './ReviewedValueEditor'
import type {SchemaNode} from 'extraction/schema'

afterEach(cleanup)

it.each(['string','verbatim-string','date'] as const)('keeps an empty %s correction in the editor',type=>{
  const save=vi.fn()
  render(<ReviewedValueEditor node={{id:'field',name:'field',type} as SchemaNode} initial={type==='date'?'2026-10-04':'Saved value'}
    saveLabel="Save edit" onSave={vi.fn()} onTypedSave={save} onCancel={vi.fn()}/>)
  fireEvent.change(screen.getByLabelText('Reviewed value'),{target:{value:type==='date'?'':'  '}})
  fireEvent.click(screen.getByRole('button',{name:'Save edit'}))
  expect(screen.getByRole('alert')).toHaveTextContent('Enter a value.')
  expect(save).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('Reviewed value'),{target:{value:type==='date'?'2026-10-05':'Saved correction'}})
  fireEvent.click(screen.getByRole('button',{name:'Save edit'}))
  expect(save).toHaveBeenCalledWith(type==='date'?'2026-10-05':'Saved correction')
})

it('preserves scalar parser errors before producing-type validation',()=>{
  const save=vi.fn()
  render(<ReviewedValueEditor node={{id:'field',name:'field',type:'integer'} as SchemaNode} initial={1}
    saveLabel="Save edit" onSave={vi.fn()} onTypedSave={save} onCancel={vi.fn()}/>)
  fireEvent.change(screen.getByLabelText('Reviewed value'),{target:{value:'1.5'}})
  fireEvent.click(screen.getByRole('button',{name:'Save edit'}))
  expect(screen.getByRole('alert')).toHaveTextContent('Enter a whole number.')
  expect(save).not.toHaveBeenCalled()
})

it('says at the field why a fitting value is refused, and saves once it is not', ()=>{
  const save=vi.fn()
  render(<ReviewedValueEditor node={{id:'field',name:'field',type:'integer'} as SchemaNode} initial={7} saveLabel="Save"
    check={value=>value===7?'Same as the extracted value.':null} onSave={save} onCancel={vi.fn()}/>)
  fireEvent.click(screen.getByRole('button',{name:'Save'}))
  expect(screen.getByRole('alert')).toHaveTextContent('Same as the extracted value.')
  expect(save).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('Reviewed value'),{target:{value:'8'}})
  fireEvent.click(screen.getByRole('button',{name:'Save'}))
  expect(save).toHaveBeenCalledWith(8)
})

it('edits text in a field that wraps, where Enter saves and Shift+Enter does not', ()=>{
  const save=vi.fn()
  render(<ReviewedValueEditor node={{id:'field',name:'field',type:'string'} as SchemaNode} initial="A long value" saveLabel="Save" onSave={save} onCancel={vi.fn()}/>)
  const field=screen.getByRole('textbox',{name:'Reviewed value'})
  expect(field.tagName).toBe('TEXTAREA')
  fireEvent.keyDown(field,{key:'Enter',shiftKey:true})
  expect(save).not.toHaveBeenCalled()
  fireEvent.keyDown(field,{key:'Enter'})
  expect(save).toHaveBeenCalledWith('A long value')
})

it('does not advertise Enter on the Save of a group or table, whose editor breaks the line',()=>{
  const table={id:'t',name:'finds',type:'array',children:[{id:'n',name:'name',type:'string'}]} as unknown as SchemaNode
  render(<ReviewedValueEditor node={table} initial={[{name:'Nadel'}]} saveLabel="Save edit" onSave={vi.fn()} onTypedSave={vi.fn()} onCancel={vi.fn()}/>)
  expect(screen.getByRole('button',{name:'Save edit'})).not.toHaveAttribute('title')
})
