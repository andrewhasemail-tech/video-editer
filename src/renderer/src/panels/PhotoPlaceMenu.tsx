import type { ReactNode } from 'react'
import { findNode, listScenes } from '../../../shared/binder'
import { shotLabel, type Shot } from '../../../shared/shots'
import { MAX_REF_PHOTOS, photoPlace, photoPlaces, placeName, placePhoto, shotReferences, type PhotoPlace } from '../../../shared/video'
import { useProject } from '../store'

/** The shot open in the Shot list, and a way to give a photo a place in it. */
export function useOpenShot(): { shot: Shot | null; label: string; place: (ref: string, to: PhotoPlace | null) => void } {
  const { meta, selectedId, shots, selectedShotId, updateShots } = useProject()
  const index = shots && selectedShotId ? shots.findIndex((x) => x.id === selectedShotId) : -1
  const shot = shots?.[index] ?? null
  const label = shot ? shotLabel(listScenes(meta.binder).findIndex((x) => x.id === (selectedId && findNode(meta.binder, selectedId)?.id)) + 1, index) : ''
  const place = (ref: string, to: PhotoPlace | null): void => {
    if (shot) updateShots((list) => list.map((x) => (x.id === shot.id ? { ...x, ...placePhoto(x, ref, to) } : x)))
  }
  return { shot, label, place }
}

interface MenuProps {
  shot: Shot | null
  label: string
  photo: string
  onPlace: (to: PhotoPlace | null) => void
  className?: string
  /** Which place to show, for a photo that is both the first and the last frame. */
  at?: PhotoPlace
}

/** A photo's place in the shot: first frame, last frame, or reference 1, 2… for as many photos as are picked. */
export function PhotoPlaceMenu({ shot, label, photo, onPlace, className = 'small', at }: MenuProps): ReactNode {
  const now = at ?? (shot ? photoPlace(shot, photo) : null)
  return (
    <select
      className={`${className} ${now ? 'on' : ''}`}
      value={now ?? ''}
      disabled={!shot}
      aria-label={`Use this photo in ${label || 'the shot'}`}
      title={shot ? `What this photo is in ${label}'s AI video: its first frame, last frame, or a numbered reference` : 'Open a shot in the Shot list first'}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => {
        const v = e.target.value
        onPlace(v === '' ? null : v === 'first' || v === 'last' ? v : Number(v))
      }}
    >
      <option value="">{now ? `Take out of ${label}` : shot ? `Use in ${label} as…` : 'Use in shot…'}</option>
      {shot &&
        photoPlaces(shot, photo).map((p) => (
          <option key={p} value={p}>
            {placeName(p)}
          </option>
        ))}
    </select>
  )
}

/** Sends the photo to the open shot as its next reference. Gone once the shot has it: the menu takes over. */
export function SendToShot({ shot, label, photo, onPlace }: MenuProps): ReactNode {
  if (shot && photoPlace(shot, photo)) return null
  const next = shot ? shotReferences(shot).length + 1 : 1
  const full = next > MAX_REF_PHOTOS
  return (
    <button
      className="btn small"
      disabled={!shot || full}
      title={
        !shot
          ? 'Open a shot in the Shot list first'
          : full
            ? `${label} already has ${MAX_REF_PHOTOS} references`
            : `Add this photo to ${label} in the Shot list as reference ${next}. You can change what it is afterwards`
      }
      onClick={() => onPlace(next)}
    >
      {shot ? `Send to ${label}` : 'Send to shot'}
    </button>
  )
}
