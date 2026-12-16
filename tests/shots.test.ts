import { describe, expect, it } from 'vitest'
import { getSchema } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { letters, moveShot, newShot, parseShotFile, runtime, formatSeconds, serializeShotFile, shotLabel, shotsToCsv, shotsToHtml } from '../src/shared/shots'
import { findQuote, quoteFromSelection } from '../src/renderer/src/quote'

describe('shot model', () => {
  it('labels shots by scene number and letter', () => {
    expect([0, 1, 25, 26, 27, 51, 52].map(letters)).toEqual(['A', 'B', 'Z', 'AA', 'AB', 'AZ', 'BA'])
    expect(shotLabel(4, 2)).toBe('4C')
  })

  it('round-trips and repairs shots.json', () => {
    const shots = [newShot('a', { description: 'Wide on the roof', lens: 24 }), newShot('b', { status: 'approved', quote: 'She looks down.' })]
    expect(parseShotFile(serializeShotFile(shots)).shots).toEqual(shots)
    const repaired = parseShotFile(JSON.stringify({ shots: [{ id: 'x', lens: 'abc', status: 'nope', length: -4 }, { id: 'x' }, null, 'junk'] })).shots
    expect(repaired).toHaveLength(2)
    expect(repaired[0]).toMatchObject({ id: 'x', lens: 35, status: 'draft', length: 0 })
    expect(repaired[1].id).not.toBe('x')
    expect(parseShotFile('').shots).toEqual([])
    expect(() => parseShotFile('{nope')).toThrow(/not valid JSON/)
  })

  it('moves shots and totals runtime', () => {
    const list = ['a', 'b', 'c'].map((id) => newShot(id, { length: 2.5 }))
    expect(moveShot(list, 'b', -1).map((s) => s.id)).toEqual(['b', 'a', 'c'])
    expect(moveShot(list, 'c', 1)).toBe(list)
    expect(runtime(list)).toBe(7.5)
    expect(formatSeconds(7.5)).toBe('7.5s')
    expect(formatSeconds(95)).toBe('1m 35s')
  })

  it('exports CSV safely', () => {
    const csv = shotsToCsv(2, [newShot('a', { description: '=HYPERLINK("x")', notes: 'one, two' })])
    const [head, row] = csv.trim().split('\r\n')
    expect(head.startsWith('Shot,Description')).toBe(true)
    expect(row.startsWith(`2A,"'=HYPERLINK(""x"")"`)).toBe(true)
    expect(row).toContain('"one, two"')
  })

  it('escapes the printable page', () => {
    const html = shotsToHtml('<P>', 1, 'Roof & sky', [newShot('a', { description: '<script>x</script>' })])
    expect(html).not.toContain('<script>x')
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('Roof &amp; sky')
  })
})

describe('script quotes', () => {
  const schema = getSchema([StarterKit])
  const doc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Rain on the glass. ' }, { type: 'text', text: 'Mara waits.', marks: [{ type: 'bold' }] }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'The door opens.' }] }
    ]
  })
  const textAt = (r: { from: number; to: number } | null): string => (r ? doc.textBetween(r.from, r.to, ' ') : '')

  it('tidies a selection', () => {
    expect(quoteFromSelection('  Mara\n\n waits.  ')).toBe('Mara waits.')
  })

  it('finds quotes across marks, case and paragraphs', () => {
    expect(textAt(findQuote(doc, 'glass. Mara waits'))).toBe('glass. Mara waits')
    expect(textAt(findQuote(doc, 'mara WAITS.  the door'))).toBe('Mara waits. The door')
    expect(findQuote(doc, 'not in the scene')).toBeNull()
  })
})
