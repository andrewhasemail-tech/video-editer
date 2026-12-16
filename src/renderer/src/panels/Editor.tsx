import { CharacterCount, Placeholder } from '@tiptap/extensions'
import { Markdown } from '@tiptap/markdown'
import { EditorContent, useEditor, useEditorState } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import type { IDockviewPanelProps } from 'dockview-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { findNode, listScenes, updateNode } from '../../../shared/binder'
import { useProject } from '../store'

const SAVE_DELAY = 700

export function EditorPanel(_: IDockviewPanelProps): ReactNode {
  const { root, meta, selectedId, updateMeta, wordCounts, setWords } = useProject()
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
  }, [editor, root, sceneId])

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
      <EditorContent editor={editor} className="prose" />
      <div className="editor-foot">
        <span>Scene: {words.toLocaleString()} words · Draft: {total.toLocaleString()}</span>
        <span>{status === 'saving' ? 'Saving…' : status === 'saved' ? 'Saved' : status === 'error' ? 'Could not save' : status === 'loading' ? 'Loading…' : ''}</span>
      </div>
    </div>
  )
}
