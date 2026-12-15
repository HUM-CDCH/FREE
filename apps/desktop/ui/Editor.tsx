import { useState } from 'react'
import { isScalarFieldType, SCALAR_FIELD_TYPES } from 'extraction/allowed-values'
import { mkId, type SavedSchemaDefinition, type SchemaNode } from 'extraction/schema'
import { call } from './native.ts'
import { useSession } from './session.ts'
import { parseDraft } from '../src/definition.ts'

export const fieldTypes = {
  'verbatim-string': 'Testo letterale', string: 'Testo', number: 'Numero', integer: 'Intero',
  boolean: 'Sì / No', date: 'Data', array: 'Lista', object: 'Oggetto',
}

function blank(): SchemaNode {
  return { id: mkId(), name: '', type: 'string' }
}

function changeType({ id, name, description, descriptionSource }: SchemaNode, value: string): SchemaNode {
  const base = { id, name, ...(description && { description }), ...(descriptionSource && { descriptionSource }) }
  if (isScalarFieldType(value)) return { ...base, type: value }
  if (value === 'object' || value === 'array') return { ...base, type: value, children: [blank()] }
  const itemType = value.slice('array:'.length)
  if (!isScalarFieldType(itemType)) throw Error('invalid_schema')
  return { ...base, type: 'array', itemType }
}

type Group = { nodes: SchemaNode[]; change: (nodes: SchemaNode[]) => void; nested?: boolean }
function Fields({ nodes, change, nested }: Group) {
  return <div className="stack schema-fields">
    {nodes.map((node, index) => {
      const replace = (next: SchemaNode) => change(nodes.with(index, next))
      const { id, name, type, itemType, description, children } = node
      return <div key={id} className="field">
        <label>Nome campo<input required name={id} value={name} autoFocus={!name && (nested || nodes.length > 1)}
          onChange={e => replace({ ...node, name: e.target.value })}/></label>
        <label>Tipo campo<select aria-label="Tipo campo" name={'type' + id} value={itemType ? 'array:' + itemType : type}
          onChange={e => replace(changeType(node, e.target.value))}>
          {SCALAR_FIELD_TYPES.map(t => <option key={t} value={t}>{fieldTypes[t]}</option>)}
          <option value="object">Oggetto</option>
          <option value="array">Lista di oggetti</option>
          {SCALAR_FIELD_TYPES.map(t => <option key={t} value={'array:' + t}>Lista · {fieldTypes[t]}</option>)}
        </select></label>
        <button type="button" className="icon" aria-label="Elimina campo" disabled={nodes.length === 1}
          onClick={() => change(nodes.filter(n => n !== node))}>×</button>
        <textarea name={'note' + id} rows={1} aria-label="Indicazioni per il campo" placeholder="Indicazioni facoltative per l’estrazione"
          value={description ?? ''} onChange={e => {
            const { descriptionSource, description, ...rest } = node
            replace(e.target.value ? { ...rest, description: e.target.value } : rest)
          }}/>
        {children && <Fields nested nodes={children} change={list => replace({ ...node, children: list })}/>}
      </div>
    })}
    <button type="button" onClick={() => change([...nodes, blank()])}>
      {nested ? 'Aggiungi sottocampo' : 'Aggiungi campo'}
    </button>
  </div>
}

type Props = { projectId: string; initial?: SavedSchemaDefinition; select: (id: string) => void }
export default function Editor({ projectId, initial, select }: Props) {
  const { work } = useSession()
  const [nodes, setNodes] = useState(() => initial?.schemaNodes.length ? initial.schemaNodes : [blank()])
  return <form autoComplete="off" className="stack schema-editor" onSubmit={event => {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    work('Salvataggio…', async () => {
      const definition = parseDraft({
        recordScope: form.get('scope'), recordDescription: form.get('description'), schemaNodes: nodes,
      })
      const { id } = await call<{ id: string }>('saveSchema', { projectId, definition })
      select(id)
    })
  }}>
    <label>Tipo di schema<select aria-label="Tipo di schema" name="scope" required defaultValue={initial ? initial.recordScope ?? '' : 'document'}>
      {initial?.recordScope === null && <option value="" disabled>Scegli il tipo di schema</option>}
      <option value="document">Article · Un oggetto per documento</option>
      <option value="records">Catalog · Una scheda per voce</option>
    </select></label>
    <label>Descrizione<textarea name="description" rows={2} placeholder="Quali dati vuoi estrarre?"
      required maxLength={1000} defaultValue={initial?.recordDescription}/></label>
    <Fields nodes={nodes} change={setNodes}/>
    <div className="row">
      <small>Salva una nuova bozza da provare prima dell’approvazione.</small>
      <button className="primary">Salva schema</button>
    </div>
  </form>
}
