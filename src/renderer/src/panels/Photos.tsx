import type { IDockviewPanelProps } from 'dockview-react'
import { useEffect, useState, type ReactNode } from 'react'
import type { PhotoKind, PhotoLibrary } from '../../../shared/types'
import { photoPlace, placeName, type PhotoPlace } from '../../../shared/video'
import { useProject } from '../store'
import { PhotoPlaceMenu, SendToShot, useOpenShot } from './PhotoPlaceMenu'

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
const WORDS: Record<PhotoKind, { one: string; many: string; notes: string }> = {
  locations: { one: 'location', many: 'Locations', notes: 'What this place is, where it is, time of day, details to keep the same in every scene…' },
  characters: { one: 'character', many: 'Characters', notes: 'Who they are, age, look, wardrobe, details to keep the same in every shot…' }
}

/** The project's photos: a location bible and a reference folder for each character. */
export function PhotosPanel({ api }: IDockviewPanelProps): ReactNode {
  const { root, selectedShotId } = useProject()
  const { shot, label, place } = useOpenShot()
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

  // Each photo has its own menu: the open shot's first frame, last frame or a numbered reference.
  const [sent, setSent] = useState<string | null>(null)
  useEffect(() => setSent(null), [selectedShotId])
  const refFor = (file: string): string => `${kind === 'locations' ? 'Locations' : 'Characters'}/${group?.name}/${file}`
  const send = (file: string, to: PhotoPlace | null): void => {
    place(refFor(file), to)
    setSent(to ? `Set as ${label}'s ${placeName(to).toLowerCase()}. It shows in the shot’s AI video section.` : `No longer used in ${label}.`)
  }
  const roleOf = (file: string): string | null => {
    const at = shot && photoPlace(shot, refFor(file))
    return at ? placeName(at) : null
  }
  const useMenu = (file: string, cls = 'small'): ReactNode => (
    <PhotoPlaceMenu className={cls} shot={shot} label={label} photo={refFor(file)} onPlace={(to) => send(file, to)} />
  )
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
      </div>
      {!shot && <p className="muted small pad">Open a shot in the Shot list to use these photos as its first frame, last frame or references.</p>}
      {sent && <p className="ok small pad">{sent}</p>}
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
                  <SendToShot shot={shot} label={label} photo={refFor(bigPhoto.file)} onPlace={(to) => send(bigPhoto.file, to)} />
                  {useMenu(bigPhoto.file)}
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
                      {roleOf(p.file) && <span className="photos-role">{roleOf(p.file)}</span>}
                    </button>
                    {useMenu(p.file, 'small photos-use-btn')}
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
