import { useEffect, useState, type ReactNode } from 'react'
import { falRoles, falSeconds, falSettingFields, usesScenes, type FalField, type FalMedia, type FalSpec, type FalValues } from '../../../shared/fal'

interface Files {
  /** The project's photos, to pick from for a picture setting. */
  photos: { ref: string; label: string }[]
  pick: (media: FalMedia) => Promise<string | null>
}

interface Props {
  name: string
  spec: FalSpec
  /** What this shot sets. */
  values: FalValues
  /** What every shot starts with. */
  kept: FalValues
  /** What the app fills in when nothing is set: the shot's length, widescreen, no sound. */
  app: FalValues
  files: Files
  /** The shot's prompt, which the first scene starts from. */
  prompt?: string
  price?: string
  onChange: (v: FalValues) => void
  onKeep: (v: FalValues | null) => void
}

/** Every setting the picked generator has, read from fal.ai's own description of it. */
export function FalSettings({ name, spec, values, kept, app, files, prompt, price, onChange, onKeep }: Props): ReactNode {
  const { main, more } = falSettingFields(spec)
  const roles = falRoles(spec)
  const all = { ...kept, ...values }
  const changed = more.filter((f) => values[f.key] !== undefined || kept[f.key] !== undefined).length
  const set = (key: string, v: unknown): void => {
    const { [key]: _, ...rest } = values
    onChange(v === undefined ? rest : { ...rest, [key]: v })
  }
  const row = (f: FalField): ReactNode => (
    <Field
      key={f.key}
      f={f}
      value={values[f.key]}
      fallback={f === roles.duration && usesScenes(spec, all) ? falSeconds(spec, 0, all) : (kept[f.key] ?? app[f.key])}
      note={
        f === roles.duration && usesScenes(spec, all)
          ? 'from the scenes'
          : kept[f.key] !== undefined
            ? 'kept'
            : f === roles.duration || f === roles.frames
              ? 'from the shot'
              : undefined
      }
      files={files}
      fresh={f === roles.scenes ? (n) => ({ prompt: n === 0 ? (prompt ?? '') : '' }) : undefined}
      onChange={(v) => set(f.key, v)}
    />
  )
  const mine = Object.keys(values).length > 0
  return (
    <div className="gen-settings">
      <div className="row">
        <strong className="small">{name} settings</strong>
        <span className="spacer" />
        {mine && (
          <>
            <button className="link small" title={`Start every shot made with ${name} from these settings`} onClick={() => onKeep({ ...kept, ...values })}>
              Keep for every shot
            </button>
            <button className="link small" title="Put this shot's settings back to where they started" onClick={() => onChange({})}>
              Reset
            </button>
          </>
        )}
        {!mine && Object.keys(kept).length > 0 && (
          <button className="link small" title={`Stop starting every ${name} shot from the settings you kept`} onClick={() => onKeep(null)}>
            Forget kept settings
          </button>
        )}
      </div>
      <div className="gen-fields">{main.map(row)}</div>
      {more.length > 0 && (
        <details className="small">
          <summary title="The generator's less common settings">
            More settings <span className="muted">({changed ? `${changed} of ${more.length} changed` : more.length})</span>
          </summary>
          <div className="gen-fields">{more.map(row)}</div>
        </details>
      )}
      {price && <p className="muted small">fal.ai’s price: {price}</p>}
    </div>
  )
}

const show = (v: unknown): string => (typeof v === 'boolean' ? (v ? 'on' : 'off') : String(v))

interface FieldProps {
  f: FalField
  value: unknown
  /** The value used when none is set here; without one, the generator's own default holds. */
  fallback?: unknown
  note?: string
  files: Files
  /** What a new row of a list starts with. */
  fresh?: (index: number) => unknown
  onChange: (v: unknown) => void
}

function Field({ f, value, fallback, note, files, fresh, onChange }: FieldProps): ReactNode {
  const usual = fallback ?? f.default
  const label = (
    <span>
      {f.label}
      {f.required && usual === undefined && <span className="muted"> (needed)</span>}
    </span>
  )
  const help = f.help ?? f.label
  switch (f.kind) {
    case 'boolean':
      return (
        <label className="gen-check" title={help}>
          <input type="checkbox" checked={typeof value === 'boolean' ? value : usual === true} onChange={(e) => onChange(e.target.checked)} />
          {label}
        </label>
      )
    case 'choice':
      return (
        <label title={help}>
          {label}
          <select
            value={value === undefined ? '' : String(value)}
            onChange={(e) => onChange(e.target.value === '' ? undefined : f.options!.find((o) => String(o) === e.target.value))}
          >
            <option value="">{usual === undefined ? 'Up to the generator' : `${show(usual)} (${note ?? 'default'})`}</option>
            {f.options!.map((o) => (
              <option key={String(o)} value={String(o)}>
                {String(o)}
              </option>
            ))}
          </select>
        </label>
      )
    case 'number':
    case 'integer':
      return <NumberField f={f} label={label} help={help} value={value} usual={usual} note={note} onChange={onChange} />
    case 'text':
      return (
        <label title={help} className={f.long ? 'wide' : undefined}>
          {label}
          {f.long ? (
            <textarea
              rows={2}
              maxLength={f.maxLength}
              value={typeof value === 'string' ? value : ''}
              placeholder={usual ? String(usual) : ''}
              onChange={(e) => onChange(e.target.value || undefined)}
            />
          ) : (
            <input
              type="text"
              maxLength={f.maxLength}
              value={typeof value === 'string' ? value : ''}
              placeholder={usual ? String(usual) : ''}
              onChange={(e) => onChange(e.target.value || undefined)}
            />
          )}
        </label>
      )
    case 'media':
      return (
        <div className="wide" title={help}>
          {label}
          <MediaField f={f} value={value} files={files} onChange={onChange} />
        </div>
      )
    case 'group':
      return (
        <fieldset className="wide gen-group" title={help}>
          <legend>{f.label}</legend>
          <GroupFields f={f} value={value} files={files} onChange={onChange} />
        </fieldset>
      )
    case 'list': {
      const list = Array.isArray(value) ? value : []
      const full = list.length >= (f.maxItems ?? 50)
      const put = (next: unknown[]): void => onChange(next.length ? next : undefined)
      return (
        <div className="wide gen-listfield" title={help}>
          <div className="row">
            {label}
            <span className="muted small">
              {list.length || ''}
              {f.maxItems ? ` ${list.length ? 'of' : ''} up to ${f.maxItems}` : ''}
            </span>
            <button
              className="btn small"
              disabled={full}
              title={full ? `${f.label}: that is as many as it takes` : `Add to ${f.label.toLowerCase()}`}
              onClick={() => put([...list, fresh?.(list.length) ?? (f.item!.kind === 'group' ? {} : '')])}
            >
              Add
            </button>
          </div>
          {list.map((v, i) => (
            <div key={i} className="gen-item">
              <span className="muted small">{i + 1}</span>
              <div className="gen-item-body">
                {f.item!.kind === 'group' ? (
                  <GroupFields f={f.item!} value={v} files={files} onChange={(x) => put(list.map((y, j) => (j === i ? (x ?? {}) : y)))} />
                ) : f.item!.kind === 'media' ? (
                  <MediaField f={f.item!} value={v} files={files} onChange={(x) => put(list.map((y, j) => (j === i ? (x ?? '') : y)))} />
                ) : (
                  <Field f={f.item!} value={v} files={files} onChange={(x) => put(list.map((y, j) => (j === i ? (x ?? '') : y)))} />
                )}
              </div>
              <button
                className="btn small"
                title={`Take out row ${i + 1}`}
                aria-label={`Take out row ${i + 1}`}
                onClick={() => put(list.filter((_, j) => j !== i))}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )
    }
  }
}

function GroupFields({ f, value, files, onChange }: { f: FalField; value: unknown; files: Files; onChange: (v: unknown) => void }): ReactNode {
  const now = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as FalValues
  return (
    <div className="gen-fields">
      {f.fields!.map((x) => (
        <Field
          key={x.key}
          f={x}
          value={now[x.key]}
          files={files}
          onChange={(v) => {
            const { [x.key]: _, ...rest } = now
            const next = v === undefined ? rest : { ...rest, [x.key]: v }
            onChange(Object.keys(next).length ? next : undefined)
          }}
        />
      ))}
    </div>
  )
}

/** Keeps what is typed until it is a number in range, so "1" on the way to "12" is not pulled up to the minimum. */
function NumberField({
  f,
  label,
  help,
  value,
  usual,
  note,
  onChange
}: Pick<FieldProps, 'f' | 'value' | 'note' | 'onChange'> & { label: ReactNode; help: string; usual: unknown }): ReactNode {
  const [typed, setTyped] = useState(value === undefined ? '' : String(value))
  useEffect(() => setTyped((t) => (value === undefined ? (t && !inRange(f, t) ? t : '') : Number(t) === value ? t : String(value))), [value, f])
  const bad = typed !== '' && !inRange(f, typed)
  const range =
    f.min !== undefined && f.max !== undefined ? `${f.min} to ${f.max}` : f.min !== undefined ? `${f.min} or more` : f.max !== undefined ? `up to ${f.max}` : ''
  return (
    <label title={[help, range].filter(Boolean).join('\n')}>
      {label}
      <input
        type="text"
        inputMode="decimal"
        value={typed}
        aria-invalid={bad}
        placeholder={usual === undefined ? range || 'Up to the generator' : `${show(usual)} (${note ?? 'default'})`}
        onChange={(e) => {
          setTyped(e.target.value)
          onChange(inRange(f, e.target.value) ? Number(e.target.value) : undefined)
        }}
      />
      {bad && (
        <span className="warn small">
          {f.kind === 'integer' ? 'A whole number' : 'A number'}
          {range && `, ${range}`}
        </span>
      )}
    </label>
  )
}

const inRange = (f: FalField, t: string): boolean => {
  const n = t.trim() ? Number(t) : NaN
  return Number.isFinite(n) && (f.kind !== 'integer' || Number.isInteger(n)) && n >= (f.min ?? -Infinity) && n <= (f.max ?? Infinity)
}

const PICK: Record<FalMedia, string> = { image: 'Pick a picture…', video: 'Pick a video…', audio: 'Pick a sound…', file: 'Pick a file…' }

function MediaField({ f, value, files, onChange }: { f: FalField; value: unknown; files: Files; onChange: (v: unknown) => void }): ReactNode {
  const [error, setError] = useState<string | null>(null)
  const media = f.media ?? 'file'
  const now = typeof value === 'string' ? value : ''
  const pick = (): void => {
    setError(null)
    files.pick(media).then(
      (ref) => ref && onChange(ref),
      (e) => setError(e instanceof Error ? e.message : String(e))
    )
  }
  return (
    <div className="row gen-media">
      {media === 'image' && (
        <select
          value={files.photos.some((p) => p.ref === now) ? now : ''}
          aria-label={`${f.label}: one of the project's photos`}
          title="Use one of the project's photos"
          onChange={(e) => onChange(e.target.value || undefined)}
        >
          <option value="">{now && !files.photos.some((p) => p.ref === now) ? now.replace(/^Media\//, '') : 'None'}</option>
          {files.photos.map((p) => (
            <option key={p.ref} value={p.ref}>
              {p.label}
            </option>
          ))}
        </select>
      )}
      {media !== 'image' && <span className={now ? 'small' : 'muted small'}>{now ? now.replace(/^Media\//, '') : 'None'}</span>}
      <button className="btn small" title="Pick a file from this computer. It is copied into the project's Media folder" onClick={pick}>
        {PICK[media]}
      </button>
      {now && (
        <button className="btn small" title="Leave this empty" onClick={() => onChange(undefined)}>
          Clear
        </button>
      )}
      {error && <span className="error small">{error}</span>}
    </div>
  )
}
