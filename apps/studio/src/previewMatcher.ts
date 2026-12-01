export function previewMatcher(texts:readonly {anchorId:string;text:string}[]) {
  const matches = new Map<string, string | null>()
  return (text: string, writing = false) => {
    if (!text.trim()) return null
    if (!writing && matches.has(text)) return matches.get(text)!
    const found: string[] = []
    const word = (character: string) => /[\p{L}\p{N}_]/u.test(character)
    for (const source of texts) for (let at = source.text.indexOf(text); at !== -1; at = source.text.indexOf(text, at + 1)) {
      const before = [...source.text.slice(Math.max(0, at - 2), at)].at(-1) ?? '', after = [...source.text.slice(at + text.length, at + text.length + 2)][0] ?? ''
      if (word([...text][0]!) && word(before) || !writing && word([...text].at(-1)!) && word(after)) continue
      found.push(source.anchorId)
      if (found.length > 1) { if (!writing) matches.set(text, null); return null }
    }
    const anchor = found.length === 1 ? found[0]! : null
    if (!writing) matches.set(text, anchor)
    return anchor
  }
}
