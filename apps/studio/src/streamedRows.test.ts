import { expect,it } from 'vitest'
import { streamedRows,withStreamedRows } from './streamedRows'
import { previewMatcher } from './previewMatcher'

it('matches a growing prefix only at a unique source position and a closed value only on word boundaries',()=>{
  const locate=previewMatcher([{anchorId:'a',text:'First line.'},{anchorId:'b',text:'First item.'}])
  expect(locate('First',true)).toBeNull()
  expect(locate('First li',true)).toBe('a')
  expect(locate('First li')).toBeNull()
  expect(locate('First line')).toBe('a')
  expect(locate('First li',true)).toBe('a')
})

it('puts nested fields in their existing record and lets the saved value take over',()=>{
  const path=['parts',0,'unusual.name']
  const rows=streamedRows([{capture:'c',record:2,values:{parts:[{'unusual.name':'First'}]},open:[path]}])
  expect(rows[0]).toMatchObject({name:'parts \u203a #1 \u203a unusual.name',writing:true,resultPath:['records',2,...path]})
  const model=withStreamedRows({document:[],records:[],counts:{} as never},rows)
  expect(model.records[0]?.rows).toEqual(rows)
  const saved={...rows[0]!,key:'saved',kind:'to-check' as const}
  model.records[0]!.rows=[saved]
  expect(withStreamedRows(model,[{...rows[0]!,writing:false}]).records[0]?.rows).toEqual([saved])
  expect(withStreamedRows(model,[])).toBe(model)
})
