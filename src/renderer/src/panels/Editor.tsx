import { CharacterCount, Placeholder } from '@tiptap/extensions'
import { Markdown } from '@tiptap/markdown'
import { EditorContent, useEditor, useEditorState } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import type { IDockviewPanelProps } from 'dockview-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { findNode, listScenes, updateNode } from '../../../shared/binder'
import { findQuote, quoteFromSelection } from '../quote'
import { useProject } from '../store'

const SAVE_DELAY = 700

export function EditorPanel(_: IDockviewPanelProps): ReactNode {
  const { root, meta, selectedId, updateMeta, wordCounts, setWords, addShot, shots, quoteRequest, registerEditApplier, textVersion } = useProject()
  const [notFound, setNotFound] = useState(false)
  const scene = selectedId ? findNode(meta.binder, selectedId) : undefined
  const sceneId = scene?.kind === 'scene' ? scene.id : null
  const [status, setStatus] = useState<'idle' | 'loading' | 'saving' | 'saved' | 'error'>('idle')
  const timer = useRef<number | undefined>(undefined)
  const loadedFor = useRef<string | null>(null)
  const pendingSave = useRef<(() => Promise<void>) | null>(null)

  const editor = useEditor({
    extensions: [
      StarterKit,
      Markdown,
      CharacterCount,
      Placeholder.configure({ placeholder: 'Start writing the scene…' })
    ],
    content: '',
    editable: false,
    immediatelyRender: true,
    onUpdate: ({ editor: ed }) => {
      const id = loadedFor.current
      if (!id) return
      setWords(id, ed.storage.characterCount.words())
      setStatus('saving')
      const save = async (): Promise<void> => {
        pendingSave.current = null
        try {
          await window.storyframe.writeScene(root, id, ed.getMarkdown())
          setStatus('saved')
        } catch {
          setStatus('error')
        }
      }
      pendingSave.current = save
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => void save(), SAVE_DELAY)
    }
  })

  const words = useEditorState({ editor, selector: (s) => s.editor?.storage.characterCount.words() ?? 0 })
  const selection = useEditorState({
    editor,
    selector: (s) => {
      const ed = s.editor
      if (!ed || ed.state.selection.empty) return ''
      const { from, to } = ed.state.selection
      return quoteFromSelection(ed.state.doc.textBetween(from, to, ' ', ' '))
    }
  })

  const makeShot = (): void => {
    if (!selection || !shots) return
    addShot({ description: selection.length > 120 ? `${selection.slice(0, 117)}…` : selection, quote: selection })
  }

  // Accepted agent edits land in the open document (and autosave), so nothing is overwritten.
  useEffect(() => {
    if (!editor) return
    registerEditApplier((find, replace) => {
      if (!loadedFor.current) return false
      const hit = findQuote(editor.state.doc, find)
      const norm = (t: string): string => t.replace(/\s+/g, ' ').trim()
      if (!hit || norm(editor.state.doc.textBetween(hit.from, hit.to, ' ', ' ')) !== norm(find)) return false
      editor.chain().focus().setTextSelection(hit).insertContent(replace).run()
      return true
    })
    return () => registerEditApplier(null)
  }, [editor, registerEditApplier])

  // Jump to a shot's line when the shot list asks.
  useEffect(() => {
    if (!editor || !quoteRequest || !loadedFor.current) return
    const hit = findQuote(editor.state.doc, quoteRequest.quote)
    setNotFound(!hit)
    if (!hit) return
    editor.chain().focus().setTextSelection(hit).scrollIntoView().run()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quoteRequest?.seq])

  // Load the selected scene, saving the previous one first if it has unsaved typing.
  useEffect(() => {
    if (!editor) return
    let cancelled = false
    const load = async (): Promise<void> => {
      window.clearTimeout(timer.current)
      if (pendingSave.current) await pendingSave.current()
      loadedFor.current = null
      if (!sceneId) {
        editor.commands.setContent('', { emitUpdate: false })
        editor.setEditable(false)
        setStatus('idle')
        return
      }
      setStatus('loading')
      const md = await window.storyframe.readScene(root, sceneId)
      if (cancelled) return
      editor.commands.setContent(md, { emitUpdate: false, contentType: 'markdown' })
      editor.setEditable(true)
      loadedFor.current = sceneId
      setStatus('idle')
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [editor, root, sceneId, textVersion])

  // Save on unmount (panel closed or project closed).
  useEffect(
    () => () => {
      window.clearTimeout(timer.current)
      void pendingSave.current?.()
    },
    []
  )

  const total = listScenes(meta.binder).reduce((sum, s) => sum + (wordCounts[s.id] ?? 0), 0)

  if (!sceneId || !scene) {
    return (
      <div className="panel empty">
        <p className="muted">{scene ? 'Folders hold scenes. Pick a scene in the binder to write.' : 'Pick a scene in the binder, or add one with + Scene.'}</p>
      </div>
    )
  }

  return (
    <div className="panel editor">
      <div className="editor-head">
        <label className="sr" htmlFor="scene-title">Scene title</label>
        <input
          id="scene-title"
          className="scene-title"
          key={`t-${scene.id}`}
          defaultValue={scene.title}
          onBlur={(e) => {
            const t = e.currentTarget.value.trim()
            if (t && t !== scene.title) updateMeta((m) => ({ ...m, binder: updateNode(m.binder, scene.id, { title: t }) }))
          }}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
        />
        <label className="sr" htmlFor="scene-synopsis">Synopsis</label>
        <input
          id="scene-synopsis"
          className="synopsis"
          key={`s-${scene.id}`}
          placeholder="One-line synopsis"
          defaultValue={scene.synopsis ?? ''}
          onBlur={(e) => {
            const v = e.currentTarget.value.trim()
            if (v !== (scene.synopsis ?? '')) updateMeta((m) => ({ ...m, binder: updateNode(m.binder, scene.id, { synopsis: v || undefined }) }))
          }}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
        />
      </div>
      <EditorContent
        editor={editor}
        className="prose"
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'k') {
            e.preventDefault()
            makeShot()
          }
        }}
      />
      <div className="editor-foot">
        <span>Scene: {words.toLocaleString()} words · Draft: {total.toLocaleString()}</span>
        <span className="row">
          {notFound && <span className="error">That line is no longer in the scene</span>}
          <button className="btn small" disabled={!selection || !shots} title="Ctrl+Shift+K" onClick={makeShot} onMouseDown={(e) => e.preventDefault()}>
            Make shot from selection
          </button>
        </span>
        <span>{status === 'saving' ? 'Saving…' : status === 'saved' ? 'Saved' : status === 'error' ? 'Could not save' : status === 'loading' ? 'Loading…' : ''}</span>
      </div>
    </div>
  )
}
