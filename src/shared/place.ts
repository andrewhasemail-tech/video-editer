/** Which side of which neighbour a layout box sits against. Pure, for the left rail of folded panels. */
export type Side = 'left' | 'right' | 'above' | 'below'

export type Box = { left: number; top: number; right: number; bottom: number }

/**
 * Picks the neighbour a group sits against, and on which side, from the groups' boxes. The
 * neighbour sharing the longest edge wins, so the panel goes back into the same slot.
 */
export function placeBeside(me: Box, others: { ref: string; box: Box }[]): { ref: string; direction: Side } | null {
  const near = (a: number, b: number): boolean => Math.abs(a - b) <= 6
  const overlap = (a0: number, a1: number, b0: number, b1: number): number => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0))
  let best: { ref: string; direction: Side; len: number } | null = null
  for (const { ref, box } of others) {
    const v = overlap(me.top, me.bottom, box.top, box.bottom)
    const h = overlap(me.left, me.right, box.left, box.right)
    const options: [Side, number][] = [
      ['left', near(me.right, box.left) ? v : 0],
      ['right', near(me.left, box.right) ? v : 0],
      ['above', near(me.bottom, box.top) ? h : 0],
      ['below', near(me.top, box.bottom) ? h : 0]
    ]
    for (const [direction, len] of options) if (len > 0 && (!best || len > best.len)) best = { ref, direction, len }
  }
  return best && { ref: best.ref, direction: best.direction }
}
