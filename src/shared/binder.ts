import type { BinderNode, NodeKind } from './types'

/** Pure helpers for the binder tree. Every function returns a new tree; none mutate their input. */

export function newId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4)
}

export function findNode(tree: BinderNode[], id: string): BinderNode | undefined {
  for (const n of tree) {
    if (n.id === id) return n
    const hit = n.children && findNode(n.children, id)
    if (hit) return hit
  }
  return undefined
}

/** Scenes in reading order (depth-first), which sets their numbers. */
export function listScenes(tree: BinderNode[]): BinderNode[] {
  const out: BinderNode[] = []
  const walk = (nodes: BinderNode[]): void => {
    for (const n of nodes) {
      if (n.kind === 'scene') out.push(n)
      if (n.children) walk(n.children)
    }
  }
  walk(tree)
  return out
}

function mapTree(tree: BinderNode[], fn: (n: BinderNode) => BinderNode): BinderNode[] {
  return tree.map((n) => {
    const next = fn(n)
    return next.children ? { ...next, children: mapTree(next.children, fn) } : next
  })
}

export function updateNode(tree: BinderNode[], id: string, patch: Partial<BinderNode>): BinderNode[] {
  return mapTree(tree, (n) => (n.id === id ? { ...n, ...patch } : n))
}

/** Adds a node inside `parentId` (a folder), after `afterId` when given, else at the end. A null parent means top level. */
export function addNode(
  tree: BinderNode[],
  parentId: string | null,
  kind: NodeKind,
  title: string,
  id = newId(),
  afterId?: string
): { tree: BinderNode[]; id: string } {
  const node: BinderNode = kind === 'folder' ? { id, kind, title, children: [] } : { id, kind, title }
  const insert = (list: BinderNode[]): BinderNode[] => {
    const at = afterId ? list.findIndex((n) => n.id === afterId) : -1
    return at >= 0 ? [...list.slice(0, at + 1), node, ...list.slice(at + 1)] : [...list, node]
  }
  if (parentId === null) return { tree: insert(tree), id }
  const parent = findNode(tree, parentId)
  if (!parent || parent.kind !== 'folder') throw new Error('Scenes and folders can only be added inside a folder')
  return { tree: mapTree(tree, (n) => (n.id === parentId ? { ...n, children: insert(n.children ?? []) } : n)), id }
}

export function removeNode(tree: BinderNode[], id: string): BinderNode[] {
  return tree
    .filter((n) => n.id !== id)
    .map((n) => (n.children ? { ...n, children: removeNode(n.children, id) } : n))
}

/** Moves a node one place up (-1) or down (+1) among its siblings. */
export function moveNode(tree: BinderNode[], id: string, delta: -1 | 1): BinderNode[] {
  const i = tree.findIndex((n) => n.id === id)
  if (i >= 0) {
    const j = i + delta
    if (j < 0 || j >= tree.length) return tree
    const copy = [...tree]
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
    return copy
  }
  return tree.map((n) => (n.children ? { ...n, children: moveNode(n.children, id, delta) } : n))
}

/** The parent folder id of a node, or null when it sits at the top level. */
export function parentOf(tree: BinderNode[], id: string, parent: string | null = null): string | null | undefined {
  for (const n of tree) {
    if (n.id === id) return parent
    if (n.children) {
      const hit = parentOf(n.children, id, n.id)
      if (hit !== undefined) return hit
    }
  }
  return undefined
}

/** Characters that are unsafe in file names on Windows or macOS become "-". */
export function safeTitle(title: string): string {
  const clean = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 60)
  return clean || 'Untitled'
}

/** "04 Rooftop": the scene's number in reading order (two digits at least) and its title. */
export function sceneFileName(index: number, title: string, total: number): string {
  const width = Math.max(2, String(total).length)
  return `${String(index + 1).padStart(width, '0')} ${safeTitle(title)}`
}

export function countWords(text: string): number {
  return (text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []).length
}
