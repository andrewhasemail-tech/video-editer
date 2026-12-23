import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { FalBalance } from '../../shared/types'

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

const amount = (b: { balance: number; currency: string }): string => {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: b.currency }).format(b.balance)
  } catch {
    return `${b.balance.toFixed(2)} ${b.currency}`
  }
}

const EVERY_MS = 5 * 60_000
/** fal.ai can take a moment to take a finished clip off the balance. */
const SETTLE_MS = 45_000

/** The box for the fal.ai key that reads the balance: in the top bar's balance menu and in Video settings. */
export function FalBillingKey({ saved, onSaved }: { saved: boolean; onSaved?: () => void }): ReactNode {
  const [key, setKey] = useState('')
  const [error, setError] = useState<string | null>(null)
  const save = async (falBillingKey: string | null): Promise<void> => {
    setError(null)
    try {
      await window.storyframe.videoUpdateSettings({ falBillingKey })
      setKey('')
      onSaved?.()
    } catch (e) {
      setError(errText(e))
    }
  }
  return (
    <>
      <div className="row">
        <input
          type="password"
          placeholder="fal.ai billing key"
          value={key}
          onChange={(e) => setKey(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && key.trim()) void save(key)
          }}
          aria-label="fal.ai billing key"
          title="A fal.ai key of the kind “Billing”, from fal.ai/dashboard/keys. It only reads your balance and never makes clips. Stored encrypted on this computer"
        />
        <button className="btn small" disabled={!key.trim()} title="Save the billing key and show the balance" onClick={() => void save(key)}>
          Save
        </button>
        {saved && (
          <button className="btn small danger" title="Forget the billing key" onClick={() => void save(null)}>
            Remove
          </button>
        )}
      </div>
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
    </>
  )
}

/** The fal.ai balance in the top bar. It is read again after every clip and upscale, every few minutes, and when the window is opened again. */
export function FalBalanceBadge(): ReactNode {
  const [balance, setBalance] = useState<FalBalance | null>(null)
  const [hasKey, setHasKey] = useState(false)
  const [reading, setReading] = useState(false)
  const menu = useRef<HTMLDetailsElement>(null)
  const last = useRef(0)
  const turn = useRef(0)

  const read = useCallback(async (): Promise<void> => {
    const mine = ++turn.current
    last.current = Date.now()
    setReading(true)
    const next = await window.storyframe.falBalance().catch((e): FalBalance => ({ state: 'error', text: errText(e) }))
    const settings = await window.storyframe.videoSettings().catch(() => null)
    // A slower, older answer must not replace a newer one.
    if (mine !== turn.current) return
    setBalance(next)
    setHasKey(!!settings?.hasFalBillingKey)
    setReading(false)
  }, [])

  useEffect(() => {
    void read()
    let later: ReturnType<typeof setTimeout> | undefined
    const timer = setInterval(() => void read(), EVERY_MS)
    const stop = window.storyframe.onFalBalanceStale(() => {
      void read()
      clearTimeout(later)
      later = setTimeout(() => void read(), SETTLE_MS)
    })
    const focus = (): void => {
      if (Date.now() - last.current > 60_000) void read()
    }
    const away = (e: PointerEvent): void => {
      if (menu.current?.open && !menu.current.contains(e.target as Node)) menu.current.open = false
    }
    window.addEventListener('focus', focus)
    window.addEventListener('pointerdown', away)
    return () => {
      clearInterval(timer)
      clearTimeout(later)
      stop()
      window.removeEventListener('focus', focus)
      window.removeEventListener('pointerdown', away)
    }
  }, [read])

  const label =
    balance === null
      ? 'fal.ai …'
      : balance.state === 'ok'
        ? `fal.ai ${amount(balance)}`
        : balance.state === 'none'
          ? 'Add fal.ai billing key'
          : 'fal.ai balance ⚠'
  const title =
    balance?.state === 'ok'
      ? `The credit left on your fal.ai account${balance.account ? ` (${balance.account})` : ''}. Press for more`
      : balance?.state === 'error'
        ? balance.text
        : 'Show the credit left on your fal.ai account here'
  return (
    <details className="menu fal-balance" ref={menu}>
      <summary className={`btn${balance?.state === 'error' ? ' warn' : ''}`} title={title}>
        {label}
      </summary>
      <div className="menu-list">
        {balance?.state === 'ok' && (
          <div>
            <strong>{amount(balance)}</strong> <span className="muted small">left on fal.ai{balance.account ? ` (${balance.account})` : ''}</span>
          </div>
        )}
        {balance?.state === 'error' && (
          <p className="error small" role="alert">
            {balance.text}
          </p>
        )}
        <p className="muted small">
          {hasKey
            ? 'Billing key saved. Paste another to replace it.'
            : 'Paste your fal.ai billing key (made at fal.ai/dashboard/keys, kind “Billing”). It only reads the balance; clips keep using the key in Video settings.'}
        </p>
        <FalBillingKey saved={hasKey} />
        {balance?.state !== 'none' && (
          <button className="link small" disabled={reading} title="Ask fal.ai for the balance again" onClick={() => void read()}>
            {reading ? 'Reading…' : 'Refresh'}
          </button>
        )}
      </div>
    </details>
  )
}
