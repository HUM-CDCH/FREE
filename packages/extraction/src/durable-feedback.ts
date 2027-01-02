import { createHash } from 'node:crypto'
import { stableJson } from './stable-json.js'
import { schemaNodesToZod, schemaPathNames, isRecord, type SchemaNode } from './schema.js'
import { anchorText, type ParsedDocument } from './parsed-document.js'
import type { DurableValue } from './durable-contract.js'

export { stableJson }

/** Display locations and value marks never enter correction guidance. */
export function stripDisplayEvidence(evidence: DurableValue['evidence']): DurableValue['evidence'] {
  return evidence.map(link => {
    const p = link.producer as Record<string, unknown>
    if (p.kind === 'box') {
      if (!('boxes_pt' in p)) return link
      const { boxes_pt: _boxes, ...rest } = p
      return { ...link, producer: rest as typeof link.producer }
    }
    if (!('location' in p) && !('value_boxes_pt' in p) && !('alternative_boxes_pt' in p)) return link
    const { location: _l, value_boxes_pt: _b, alternative_boxes_pt: _ab, ...rest } = p
    return { ...link, producer: rest as typeof link.producer }
  })
}

/** Immutable examples contain source material, not just application IDs. Links
 * remain distinct from model Evidence and never become target-source Evidence.
 * With no locatable anchor retain the whole source; budgeting omits it whole. */
export function correctionSourceContext(document: ParsedDocument, markdown: string, value: DurableValue,
  evidence: {anchorId:string;occurrenceIds:string[]}[]) {
  const selected=evidence.length?evidence:value.evidence
  const excerpts=selected.flatMap(link=> {
    const anchor=document.evidence_index.anchors.find(each=>each.anchor_id===link.anchorId)
    if (anchor) {
      const text=anchorText(document,anchor)
      return text===undefined?[]:[{anchorId:link.anchorId,occurrenceIds:link.occurrenceIds,text}]
    }
    const savedBox=value.evidence.find(each=>each.anchorId===link.anchorId && 'kind' in each.producer && each.producer.kind==='box' && each.producer.text)
    if (savedBox && 'kind' in savedBox.producer && savedBox.producer.kind==='box') {
      return [{anchorId:link.anchorId,occurrenceIds:link.occurrenceIds,text:savedBox.producer.text}]
    }
    return []
  })
  return {
    source:excerpts.length?{scope:evidence.length?'correction-anchors':'model-anchors',excerpts}:{scope:'document',text:markdown},
    correctionEvidence:evidence,modelEvidence:stripDisplayEvidence(value.evidence),modelGrounding:value.grounding,
  }
}

/** Names are presentation. Identity and meaning/type/constraints determine
 * compatibility; reinterpreting a field deliberately changes this digest. A suggested note never reaches
 * extraction, so it counts as no note. */
export function fieldMeaning(node: SchemaNode): string {
  // Merge rules apply to new readings and preserve the meaning of adopted edits.
  const { id: _id, name: _name, children, descriptionSource, recordIdentity: _recordIdentity, uniqueItems: _uniqueItems, ...meaning } = node
  if(descriptionSource==='suggested') delete meaning.description
  if(children) Object.assign(meaning,{children:children.map(child=>[child.id,fieldMeaning(child)]).sort((a,b)=>Buffer.compare(Buffer.from(String(a[0])),Buffer.from(String(b[0]))))})
  return createHash('sha256').update(stableJson(meaning)).digest('hex')
}
/** Rename object keys by stable child IDs; preserve the original decision. */
export function adaptedCorrection(source:SchemaNode,target:SchemaNode,value:unknown):unknown {
  if(fieldMeaning(source)!==fieldMeaning(target))return undefined
  if(value===null)return null
  const remap=(original:SchemaNode,destination:SchemaNode,raw:unknown):unknown=> {
    if(raw===null)return null
    if(original.type==='array'&&original.children&&Array.isArray(raw))return raw.map(item=>object(original,destination,item))
    if(original.type==='object')return object(original,destination,raw)
    return raw
  }
  const object=(original:SchemaNode,destination:SchemaNode,raw:unknown):unknown=> {
    if(!raw||typeof raw!=='object'||Array.isArray(raw))return raw
    const fields=raw as Record<string,unknown>
    return Object.fromEntries((destination.children??[]).map(child=> {
      const previous=original.children?.find(n=>n.id===child.id)
      return [child.name,previous?remap(previous,child,fields[previous.name]):undefined]
    }))
  }
  const adapted=remap(source,target,value)
  return correctionValueFits(target,adapted)?adapted:undefined
}
export function correctionValueFits(node: SchemaNode, value: unknown): boolean {
  return value !== undefined && schemaNodesToZod([node]).safeParse({ [node.name]: value }).success
}

const hash = (body: unknown) => createHash('sha256').update(stableJson(body)).digest('hex')
/** What a decision reviewed: the model value and, for a Value Disagreement, each place's set of readings, never where
 *  they were read. A plain value keeps its digest. */
export const modelDigest = (value: DurableValue) => hash([value.selectionId,value.node,value.modelValue,
  ...value.disagreement ? [value.disagreement.map(entry=>stableJson([entry.path,entry.alternatives.map(a=>stableJson(a.value)).sort()])).sort()] : []])

/** The model value with the reading chosen at each disagreeing place: exactly one of each place's own readings, or
 *  undefined. Never infer a winner from order. */
export function resolvedValue(value: DurableValue, choices: readonly {path: readonly string[]; value: unknown}[]): unknown {
  if(!value.disagreement || choices.length!==value.disagreement.length) return undefined
  let resolved=structuredClone(value.modelValue)
  for(const entry of value.disagreement) {
    const chosen=choices.filter(choice=>stableJson(choice.path)===stableJson(entry.path))
    const alternative=chosen.length===1 ? entry.alternatives.find(a=>stableJson(a.value)===stableJson(chosen[0].value)) : undefined
    const names=schemaPathNames(value.node,entry.path)
    if(!alternative || !names) return undefined
    if(!names.length) { resolved=alternative.value; continue }
    let parent=resolved
    for(const name of names.slice(0,-1)) parent=isRecord(parent)?parent[name]:undefined
    if(!isRecord(parent)) return undefined
    parent[names.at(-1)!]=alternative.value
  }
  return resolved
}
