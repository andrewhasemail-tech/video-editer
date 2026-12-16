import type { IDockviewPanelProps } from 'dockview-react'
import { useState, type ReactNode } from 'react'
import { addNode, findNode, moveNode, parentOf, removeNode, updateNode } from '../../../shared/binder'
import type { BinderNode } from '../../../shared/types'
import { useProject } from '../store'

export function BinderPanel(_: IDockviewPanelProps): ReactNode {
  const { root, meta, selectedId, select, updateMeta, wordCounts } = useProject()
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [renaming, setRenaming] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)

  const selected = selectedId ? findNode(meta.binder, selectedId) : undefined

  /** New items go inside a selected folder, after a selected scene, else into the first folder. */
  const where = (): { parent: string | null; after?: string } => {
    if (selected?.kind === 'folder') return { parent: selected.id }
    if (selected) return { parent: parentOf(meta.binder, selected.id) ?? null, after: selected.id }
    const firstFolder = meta.binder.find((n) => n.kind === 'folder')
    return { parent: firstFolder?.id ?? null }
  }

  const add = (kind: 'scene' | 'folder'): void => {
    const { parent, after } = where()
    let newId = ''
    updateMeta((m) => {
      const res = addNode(m.binder, parent, kind, kind === 'scene' ? 'New scene' : 'New folder', undefined, after)
      newId = res.id
      return { ...m, binder: res.tree }
    })
    // The updater has run by the time React re-renders; select and rename on the next tick.
    window.setTimeout(() => {
      if (newId) {
        select(newId)
        setRenaming(newId)
      }
    })
  }

  const rename = (id: string, title: string): void => {
    const t = title.trim()
    setRenaming(null)
    if (t) updateMeta((m) => ({ ...m, binder: updateNode(m.binder, id, { title: t }) }))
  }

  const remove = (id: string): void => {
    setConfirmDelete(null)
    updateMeta((m) => ({ ...m, binder: removeNode(m.binder, id) }))
  }

  const toggle = (id: string): void =>
    setCollapsed((c) => {
      const n = new Set(c)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })

  const row = (n: BinderNode, depth: number): ReactNode => {
    const isOpen = !collapsed.has(n.id)
    const isSel = n.id === selectedId
    return (
      <li key={n.id} role="treeitem" aria-selected={isSel} aria-expanded={n.kind === 'folder' ? isOpen : undefined}>
        <div className={`binder-row${isSel ? ' selected' : ''}`} style={{ paddingLeft: 8 + depth * 14 }}>
          {n.kind === 'folder' ? (
            <button className="twisty" aria-label={isOpen ? `Collapse ${n.title}` : `Expand ${n.title}`} onClick={() => toggle(n.id)}>
              {isOpen ? '▾' : '▸'}
            </button>
          ) : (
            <span className="twisty" aria-hidden="true">·</span>
          )}
          {renaming === n.id ? (
            <input
              className="rename"
              aria-label="Name"
              autoFocus
              defaultValue={n.title}
              onFocus={(e) => e.currentTarget.select()}
              onBlur={(e) => rename(n.id, e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur()
                if (e.key === 'Escape') setRenaming(null)
              }}
            />
          ) : (
            <button className="binder-name" onClick={() => select(n.id)} onDoubleClick={() => setRenaming(n.id)}>
              {n.kind === 'scene' && n.file ? <span className="num">{n.file.split(' ')[0]}</span> : null}
              {n.title}
            </button>
          )}
          {n.kind === 'scene' && <span className="count">{wordCounts[n.id] ?? 0}</span>}
        </div>
        {n.kind === 'folder' && isOpen && n.children && n.children.length > 0 && (
          <ul role="group">{n.children.map((c) => row(c, depth + 1))}</ul>
        )}
      </li>
    )
  }

  return (
    <div className="panel">
      <div className="toolbar">
        <button className="btn" onClick={() => add('scene')}>+ Scene</button>
        <button className="btn" onClick={() => add('folder')}>+ Folder</button>
      </div>
      <ul className="binder" role="tree" aria-label="Binder">{meta.binder.map((n) => row(n, 0))}</ul>
      {selected && (
        <div className="toolbar bottom">
          <button className="btn ib" aria-label="Move up" onClick={() => updateMeta((m) => ({ ...m, binder: moveNode(m.binder, selected.id, -1) }))}>↑</button>
          <button className="btn ib" aria-label="Move down" onClick={() => updateMeta((m) => ({ ...m, binder: moveNode(m.binder, selected.id, 1) }))}>↓</button>
          <button className="btn" onClick={() => setRenaming(selected.id)}>Rename</button>
          {selected.kind === 'scene' && (
            <button className="btn" onClick={() => void window.storyframe.revealInFolder(root, selected.id)}>Folder</button>
          )}
          {confirmDelete === selected.id ? (
            <span className="row">
              <button className="btn danger" onClick={() => remove(selected.id)}>Move to Trash</button>
              <button className="btn" onClick={() => setConfirmDelete(null)}>Cancel</button>
            </span>
          ) : (
            <button className="btn" onClick={() => setConfirmDelete(selected.id)}>Delete</button>
          )}
        </div>
      )}
    </div>
  )
}
