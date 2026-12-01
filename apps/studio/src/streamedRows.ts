import type { RailModel, RailRecord, RailRow } from './reviewVocabulary'

type PreviewCheck={path:(string|number)[];value:string|number;anchor?:string;status:'supported'|'unsupported'|'no_candidate'|'unavailable'}
export type ArticleFields = {capture:string;record?:number|null;values:Record<string,unknown>;open:(string|number)[][];checks?:PreviewCheck[];checkUnavailable?:boolean;checkModel?:string}

export type StreamRow = RailRow & { writing:boolean; record:number|null; field:string; check?:PreviewCheck; unavailable:boolean }

export function streamedRows(fields:readonly ArticleFields[]):StreamRow[] {
  const rows:StreamRow[]=[]
  for(const {capture,record,values,open,checks,checkUnavailable} of fields){
    const opened=new Set(open.map(path=>JSON.stringify(path)))
    const checked=new Map(checks?.map(check=>[JSON.stringify(check.path),check]))
    function visit(value:unknown,path:(string|number)[]){
      if(value!==null && typeof value==='object' && Object.keys(value).length){
        for(const [key,child] of Object.entries(value))visit(child,[...path,Array.isArray(value)?Number(key):key])
        return
      }
      const resultPath=record==null?['document',...path]:['records',record,...path]
      const name=path.map(part=>typeof part==='number'?'#'+(part+1):part).join(' \u203a ')
      const writing=opened.has(JSON.stringify(path))
      const check=checked.get(JSON.stringify(path))
      rows.push({key:JSON.stringify([capture,...path]),resultPath,name,value,writing,record:record??null,field:String(path[0]),
        unavailable:Boolean(checkUnavailable),...(check && !writing && check.value===value?{check}:{}),
        kind:'checking',link:null,chip:null,evidence:null,doubt:null,changed:false,page:null,extracted:null})
    }
    for(const [name,value] of Object.entries(values))visit(value,[name])
  }
  return rows
}

/** Only the list sees streamed rows. Review decisions, totals and export use the saved model. */
export function withStreamedRows(model:RailModel,rows:StreamRow[]):RailModel {
  if(!rows.length)return model
  const records=[...model.records]
  let document=model.document
  const groups=new Map<number|null,StreamRow[]>()
  for(const row of rows){
    const group=groups.get(row.record)
    if(group)group.push(row)
    else groups.set(row.record,[row])
  }
  function merge(saved:RailRow[],stream:StreamRow[]){
    const fields=new Set(stream.map(row=>row.field))
    const savedValues=new Map<string,unknown>()
    for(const owner of saved){
      if(owner.kind==='reading'||owner.kind==='queued')continue
      for(const part of [owner,...(owner.parts??[])])savedValues.set(JSON.stringify(part.resultPath),part.value)
    }
    const pending=stream.filter(row=>row.writing || !Object.is(savedValues.get(JSON.stringify(row.resultPath)),row.value))
    return [...saved.filter(row=>row.kind!=='reading'||!fields.has(row.name)),...pending]
  }
  for(const [index,stream] of groups){
    if(index===null){document=merge(document,stream);continue}
    const at=records.findIndex(record=>record.index===index)
    const record:RailRecord=records[at]??{key:'planned:'+index,index,label:'Record '+(index+1),page:null,state:'reading',rows:[],toCheck:0}
    records[at<0?records.length:at]={...record,state:record.state==='queued'?'reading':record.state,rows:merge(record.rows,stream)}
  }
  return {...model,document,records}
}
