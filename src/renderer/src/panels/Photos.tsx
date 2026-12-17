import type { IDockviewPanelProps } from 'dockview-react'
import { useEffect, useState, type ReactNode } from 'react'
import { findNode, listScenes } from '../../../shared/binder'
import { shotLabel } from '../../../shared/shots'
import type { PhotoKind, PhotoLibrary } from '../../../shared/types'
import { useProject } from '../store'

type UseAs = 'first' | 'last' | 'photo'
const USE_AS: Record<UseAs, string> = { first: 'First frame', last: 'Last frame', photo: 'Photo to send' }

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
const WORDS: Record<PhotoKind, { one: string; many: string; notes: string }> = {
  locations: { one: 'location', many: 'Locations', notes: 'What this place is, where it is, time of day, details to keep the same in every scene…' },
  characters: { one: 'character', many: 'Characters', notes: 'Who they are, age, look, wardrobe, details to keep the same in every shot…' }
}

/** The project's photos: a location bible and a reference folder for each character. */
export function PhotosPanel({ api }: IDockviewPanelProps): ReactNode {
  const { root, meta, selectedId, shots, selectedShotId, updateShots } = useProject()
  const [kind, setKind] = useState<PhotoKind>('locations')
  const [lib, setLib] = useState<PhotoLibrary>({ locations: [], characters: [] })
  const [picked, setPicked] = useState<Record<PhotoKind, string | null>>({ locations: null, characters: null })
  const [newName, setNewName] = useState('')
  const [notes, setNotes] = useState('')
  const [big, setBig] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [renaming, setRenaming] = useState<string | null>(null)

  // Photos can be added in the folders by hand: look again whenever the panel comes into view.
  const [look, setLook] = useState(0)
  useEffect(() => {
    const d = api.onDidVisibilityChange((e) => e.isVisible && setLook((n) => n + 1))
    const onFocus = (): void => setLook((n) => n + 1)
    window.addEventListener('focus', onFocus)
    return () => {
      d.dispose()
      window.removeEventListener('focus', onFocus)
    }
  }, [api])
  useEffect(() => {
    window.storyframe.photosList(root).then(setLib, (e) => setError(errText(e)))
  }, [root, look])

  const groups = lib[kind]
  const name = picked[kind] && groups.some((g) => g.name === picked[kind]) ? picked[kind] : (groups[0]?.name ?? null)
  const group = groups.find((g) => g.name === name) ?? null
  useEffect(() => setNotes(group?.notes ?? ''), [group?.name, group?.notes, kind])
  useEffect(() => setBig(null), [name, kind])

  const run = async (job: () => Promise<PhotoLibrary>, pick?: string): Promise<void> => {
    setError(null)
    try {
      setLib(await job())
      if (pick !== undefined) setPicked((p) => ({ ...p, [kind]: pick }))
    } catch (e) {
      setError(errText(e))
    }
  }
  const add = (): void => {
    const n = newName.trim()
    if (!n) return
    setNewName('')
    void run(() => window.storyframe.photosAddGroup(root, kind, n), n)
  }
  const saveNotes = (): void => {
    if (group && notes !== group.notes) void run(() => window.storyframe.photosSetNotes(root, kind, group.name, notes))
  }
  const w = WORDS[kind]

  // The shot open in the Shot list: photos can be sent to its AI video as the first or last frame.
  const [useAs, setUseAs] = useState<UseAs>('first')
  const [sent, setSent] = useState<string | null>(null)
  const scenes = listScenes(meta.binder)
  const sceneNode = selectedId ? findNode(meta.binder, selectedId) : undefined
  const shotIndex = shots && selectedShotId ? shots.findIndex((x) => x.id === selectedShotId) : -1
  const shot = shotIndex >= 0 && shots ? shots[shotIndex] : null
  const label = shot && sceneNode ? shotLabel(scenes.findIndex((x) => x.id === sceneNode.id) + 1, shotIndex) : ''
  const refFor = (file: string): string => `${kind === 'locations' ? 'Locations' : 'Characters'}/${group?.name}/${file}`
  const roleOf = (file: string): string[] => {
    if (!shot) return []
    const ref = refFor(file)
    return [...(shot.firstFrame === ref ? ['First'] : []), ...(shot.lastFrame === ref ? ['Last'] : []), ...(shot.refPhotos?.includes(ref) ? ['Photo'] : [])]
  }
  const sendToShot = (file: string): void => {
    if (!shot) return
    const ref = refFor(file)
    const id = shot.id
    let note = ''
    updateShots((list) =>
      list.map((x) => {
        if (x.id !== id) return x
        if (useAs === 'photo') {
          const has = x.refPhotos?.includes(ref)
          const next = has ? x.refPhotos!.filter((r) => r !== ref) : [...(x.refPhotos ?? []), ref]
          note = has ? `Taken out of ${label}'s photos` : `Added to ${label}'s photos`
          return { ...x, refPhotos: next.length ? next : undefined }
        }
        const field = useAs === 'first' ? 'firstFrame' : 'lastFrame'
        const off = x[field] === ref
        note = off ? `No longer ${label}'s ${USE_AS[useAs].toLowerCase()}` : `Set as ${label}'s ${USE_AS[useAs].toLowerCase()}`
        return { ...x, [field]: off ? undefined : ref }
      })
    )
    setSent(note)
  }
  useEffect(() => setSent(null), [selectedShotId, useAs])
  const useButton = (file: string, cls = 'btn small'): ReactNode => {
    const on = roleOf(file).includes(useAs === 'first' ? 'First' : useAs === 'last' ? 'Last' : 'Photo')
    return (
      <button
        className={`${cls} ${on ? 'on' : ''}`}
        disabled={!shot}
        title={
          !shot
            ? 'Open a shot in the Shot list first'
            : on
              ? `Click to stop using this photo as ${label}'s ${USE_AS[useAs].toLowerCase()}`
              : `Use this photo as ${label}'s ${USE_AS[useAs].toLowerCase()} in its AI video`
        }
        onClick={(e) => {
          e.stopPropagation()
          sendToShot(file)
        }}
      >
        {on ? `✓ ${USE_AS[useAs]}` : shot ? `Use in ${label}` : 'Use in shot'}
      </button>
    )
  }
  const bigPhoto = group?.photos.find((p) => p.file === big) ?? null

  return (
    <div className="panel photos">
      <div className="toolbar">
        <span className="seg" role="group" aria-label="Which photos">
          {(['locations', 'characters'] as PhotoKind[]).map((k) => (
            <button
              key={k}
              className={`seg-btn ${kind === k ? 'on' : ''}`}
              aria-pressed={kind === k}
              title={`Show the ${WORDS[k].many.toLowerCase()}`}
              onClick={() => setKind(k)}
            >
              {k === 'locations' ? 'Location bible' : 'Characters'}
            </button>
          ))}
        </span>
        <span className="spacer" />
        <label className="small photos-use" title="What the Use button does with a photo, for the shot open in the Shot list">
          {shot ? `AI video for ${label}:` : 'AI video:'}
          <select className="small" value={useAs} onChange={(e) => setUseAs(e.target.value as UseAs)} aria-label="Use photos as">
            {(Object.keys(USE_AS) as UseAs[]).map((k) => (
              <option key={k} value={k}>
                {USE_AS[k]}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!shot && <p className="muted small pad">Open a shot in the Shot list to use these photos as its first or last frame.</p>}
      {sent && <p className="ok small pad">{sent}. It shows in the shot&rsquo;s AI video section.</p>}
      {error && <p className="error small pad">{error}</p>}
      <div className="photos-body">
        <div className="photos-list">
          {groups.map((g) => (
            <button
              key={g.name}
              className={`photos-group ${g.name === name ? 'on' : ''}`}
              onClick={() => setPicked((p) => ({ ...p, [kind]: g.name }))}
              title={g.name}
            >
              {g.photos[0] ? <img src={g.photos[0].url} alt="" /> : <span className="photos-noimg" />}
              <span className="photos-name">{g.name}</span>
              <span className="small muted">{g.photos.length}</span>
            </button>
          ))}
          <form
            className="photos-add"
            onSubmit={(e) => {
              e.preventDefault()
              add()
            }}
          >
            <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder={`New ${w.one}…`} aria-label={`New ${w.one} name`} />
            <button className="btn small" type="submit" disabled={!newName.trim()} title={`Add a folder for a new ${w.one}`}>
              Add
            </button>
          </form>
        </div>
        {!group ? (
          <div className="photos-empty">
            <p className="muted">
              {kind === 'locations'
                ? 'Add a location, then drop photos of it here. The agent uses them to keep sets the same from scene to scene.'
                : 'Add a character, then drop reference photos of them here: face, wardrobe, props.'}
            </p>
          </div>
        ) : (
          <div
            className={`photos-detail ${dragOver ? 'drag-over' : ''}`}
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes('Files')) {
                e.preventDefault()
                setDragOver(true)
              }
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault()
              setDragOver(false)
              const paths = [...e.dataTransfer.files].map((f) => window.storyframe.pathForFile(f)).filter(Boolean)
              if (paths.length) void run(() => window.storyframe.photosImport(root, kind, group.name, paths))
            }}
          >
            <div className="photos-head">
              {renaming !== null ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault()
                    const to = renaming.trim()
                    setRenaming(null)
                    if (to && to !== group.name) void run(() => window.storyframe.photosRenameGroup(root, kind, group.name, to), to)
                  }}
                >
                  <input autoFocus value={renaming} onChange={(e) => setRenaming(e.target.value)} onBlur={() => setRenaming(null)} aria-label="New name" />
                </form>
              ) : (
                <b className="photos-title" title="Double-click to rename" onDoubleClick={() => setRenaming(group.name)}>
                  {group.name}
                </b>
              )}
              <span className="spacer" />
              <button
                className="btn small"
                onClick={() => void run(() => window.storyframe.photosImport(root, kind, group.name))}
                title="Add photos from your computer"
              >
                Add photos…
              </button>
              <button className="btn small" onClick={() => setRenaming(group.name)} title={`Rename this ${w.one}`}>
                Rename
              </button>
              <button
                className="btn small danger"
                onClick={() => void run(() => window.storyframe.photosRemoveGroup(root, kind, group.name), '')}
                title={`Move this ${w.one} and its photos to the project's Trash`}
              >
                Remove
              </button>
            </div>
            <textarea className="photos-notes" value={notes} onChange={(e) => setNotes(e.target.value)} onBlur={saveNotes} placeholder={w.notes} rows={3} />
            {bigPhoto ? (
              <div className="photos-big">
                <img src={bigPhoto.url} alt={bigPhoto.file} onClick={() => setBig(null)} title="Click to go back to all photos" />
                <div className="photos-big-bar">
                  <span className="small muted">{bigPhoto.file}</span>
                  <span className="spacer" />
                  {useButton(bigPhoto.file)}
                  <button className="btn small" onClick={() => setBig(null)} title="Back to all photos">
                    Back
                  </button>
                  <button
                    className="btn small danger"
                    onClick={() => {
                      setBig(null)
                      void run(() => window.storyframe.photosRemove(root, kind, group.name, bigPhoto.file))
                    }}
                    title="Move this photo to the project's Trash"
                  >
                    Remove photo
                  </button>
                </div>
              </div>
            ) : group.photos.length ? (
              <div className="photos-grid">
                {group.photos.map((p) => (
                  <div key={p.file} className="photos-cell">
                    <button className="photos-thumb" onClick={() => setBig(p.file)} title={p.file}>
                      <img src={p.url} alt={p.file} loading="lazy" />
                      {roleOf(p.file).length > 0 && <span className="photos-role">{roleOf(p.file).join(' · ')}</span>}
                    </button>
                    {useButton(p.file, 'btn small photos-use-btn')}
                  </div>
                ))}
              </div>
            ) : (
              <div className="photos-empty">
                <p className="muted">Drop photos here, or click Add photos.</p>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
