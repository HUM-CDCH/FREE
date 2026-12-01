import { useEffect, useMemo, useRef, useState } from 'react'
import type { ParsedDocument } from 'extraction/parsed-document'
import { anchorTexts } from './provisionalMarks'
import type { StreamRow } from './streamedRows'

type Match=[string,string,boolean,string]

export function useStreamedMarks(document:ParsedDocument|null,rows:StreamRow[]){
  const active=rows.length>0
  const worker=useRef<Worker|null>(null)
  const [results,setResults]=useState<{document:ParsedDocument;matches:Match[]}|null>(null)
  const version=useRef(0)
  useEffect(()=>{
    if(!document || !active || typeof Worker==='undefined')return
    const thread=new Worker(new URL('./previewMatch.worker.ts',import.meta.url),{type:'module'})
    worker.current=thread
    thread.onmessage=({data})=>{
      if(worker.current===thread && version.current===data.version)setResults({document,matches:data.matches})
    }
    thread.postMessage({texts:anchorTexts(document)})
    return ()=>{thread.terminate();worker.current=null;setResults(null)}
  },[document,active])
  useEffect(()=>{
    worker.current?.postMessage({version:++version.current,queries:rows.flatMap(row=>
      typeof row.value==='string' && row.value.trim()?[[row.key,row.value,row.writing]]:[])})
  },[document,rows])
  return useMemo(()=>{
    const current=new Map(rows.map(row=>[row.key,row]))
    return (document===results?.document?results.matches:[]).flatMap(([key,value,writing,anchor])=>{
      const row=current.get(key)
      return row && row.value===value && row.writing===writing?[{key,value,name:row.name,field:row.field,
        link:{resultPath:row.resultPath,evidenceAnchorId:anchor}}]:[]
    })
  },[document,rows,results])
}
