export type ArticleFields = {capture:string;record?:number|null;values:Record<string,unknown>;open:(string|number)[][]}

function Field({name,value,path,open}:{name:string;value:unknown;path:(string|number)[];open:Set<string>}) {
  const writing=open.has(JSON.stringify(path))
  return <div className="space-y-1">
    <dt className="text-compact font-semibold">{name} <span className="font-normal text-ink-muted">{writing?'Writing…':'Complete'}</span></dt>
    <dd className="m-0 whitespace-pre-wrap text-secondary [overflow-wrap:anywhere]">{value!==null && typeof value==='object'
      ? <dl className="space-y-2 border-l border-line pl-2">{Object.entries(value).map(([key,child])=>
        <Field key={key} name={Array.isArray(value)?String(Number(key)+1):key} value={child} path={[...path,Array.isArray(value)?Number(key):key]} open={open}/>)}</dl>
      : typeof value==='string'?value:JSON.stringify(value)}</dd>
  </div>
}

export default function ArticleFieldPreview({fields}:{fields:ArticleFields[]}) {
  if (!fields.some(field=>Object.keys(field.values).length)) return null
  return <section aria-label="Field preview" className="space-y-2 rounded-md border border-line bg-surface p-3">
    <h3 className="text-secondary font-semibold">Field preview</h3>
    {fields.map(({capture,values,open,record})=>{
      const writing=new Set(open.map(path=>JSON.stringify(path)))
      return <div key={capture}>{record!=null && fields.length>1 && <p className="text-compact font-semibold">Record {record+1}</p>}<dl className="space-y-2">{Object.entries(values).map(([key,value])=>
        <Field key={key} name={key} value={value} path={[key]} open={writing}/>)}</dl></div>
    })}
  </section>
}
