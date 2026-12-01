import { previewMatcher } from './previewMatcher'

let locate:ReturnType<typeof previewMatcher>
onmessage=({data}:MessageEvent<{texts:{anchorId:string;text:string}[]}|{queries:[string,string,boolean][];version:number}>)=>{
  if('texts' in data){locate=previewMatcher(data.texts);return}
  const matches=data.queries.flatMap(([key,text,writing])=>{
    const anchor=locate(text,writing)
    return anchor?[[key,text,writing,anchor]]:[]
  })
  postMessage({version:data.version,matches})
}
