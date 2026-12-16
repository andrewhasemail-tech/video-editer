import type { Node as PMNode } from '@tiptap/pm/model'

const MAX_QUOTE = 600

/** Tidies selected text into a quote: single spaces, trimmed, capped in length. */
export function quoteFromSelection(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_QUOTE)
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').toLowerCase()

/**
 * Finds the quote in the document and returns its range. Searches the whole text with
 * paragraph breaks as spaces, ignoring case and runs of whitespace. Falls back to the
 * quote's first 60 characters when the line was edited after the shot was made.
 */
export function findQuote(doc: PMNode, quote: string): { from: number; to: number } | null {
  // One character of flat text per entry in pos, holding its document position.
  let text = ''
  const pos: number[] = []
  let lastWasSpace = true
  const push = (ch: string, p: number): void => {
    const space = /\s/.test(ch)
    if (space && lastWasSpace) return
    text += space ? ' ' : ch.toLowerCase()
    pos.push(p)
    lastWasSpace = space
  }
  doc.descendants((node, p) => {
    if (node.isText) {
      const t = node.text ?? ''
      for (let i = 0; i < t.length; i++) push(t[i], p + i)
    } else if (node.isBlock && text.length) {
      push(' ', p)
    } else if (node.type.name === 'hardBreak') {
      push(' ', p)
    }
    return true
  })
  const q = norm(quote).trim()
  if (!q) return null
  for (const needle of [q, q.slice(0, 60).trim()]) {
    const i = text.indexOf(needle)
    if (i >= 0) return { from: pos[i], to: pos[i + needle.length - 1] + 1 }
  }
  return null
}
