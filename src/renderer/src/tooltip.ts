/**
 * Hover bubbles: every element with a `title` shows it in a styled bubble after a short pause,
 * instead of the browser's slow plain tooltip. The text moves to `data-tip` while the bubble is
 * used, so the browser's own tooltip does not show as well.
 */
const DELAY = 350

export function installTooltips(doc: Document = document): () => void {
  const tip = doc.createElement('div')
  tip.className = 'tip-bubble'
  tip.setAttribute('role', 'tooltip')
  tip.hidden = true
  doc.body.appendChild(tip)
  let target: HTMLElement | null = null
  let timer: number | undefined

  const hide = (): void => {
    window.clearTimeout(timer)
    target = null
    tip.hidden = true
  }

  const show = (el: HTMLElement): void => {
    const text = el.dataset.tip
    if (!text || !el.isConnected) return
    tip.textContent = text
    tip.hidden = false
    const r = el.getBoundingClientRect()
    const w = tip.offsetWidth
    const h = tip.offsetHeight
    const vw = doc.documentElement.clientWidth
    const vh = doc.documentElement.clientHeight
    let top = r.bottom + 8
    if (top + h > vh - 4) top = Math.max(4, r.top - h - 8) // no room below: show above
    const left = Math.min(Math.max(4, r.left + r.width / 2 - w / 2), vw - w - 4)
    tip.style.top = `${top}px`
    tip.style.left = `${left}px`
  }

  const over = (e: MouseEvent): void => {
    const el = (e.target as Element | null)?.closest?.('[title], [data-tip]') as HTMLElement | null
    if (!el) return hide()
    // React may set the title again when it changes: take the newest text.
    const title = el.getAttribute('title')
    if (title) {
      el.dataset.tip = title
      el.removeAttribute('title')
      if (!el.getAttribute('aria-label') && !el.getAttribute('aria-description')) el.setAttribute('aria-description', title)
    }
    if (el === target) return
    hide()
    target = el
    timer = window.setTimeout(() => target === el && show(el), DELAY)
  }

  const out = (e: MouseEvent): void => {
    if (!target) return
    const to = e.relatedTarget as Node | null
    if (to && target.contains(to)) return
    hide()
  }

  doc.addEventListener('mouseover', over)
  doc.addEventListener('mouseout', out)
  doc.addEventListener('mousedown', hide, true)
  doc.addEventListener('keydown', hide, true)
  doc.addEventListener('scroll', hide, true)
  window.addEventListener('blur', hide)
  return () => {
    hide()
    tip.remove()
    doc.removeEventListener('mouseover', over)
    doc.removeEventListener('mouseout', out)
    doc.removeEventListener('mousedown', hide, true)
    doc.removeEventListener('keydown', hide, true)
    doc.removeEventListener('scroll', hide, true)
    window.removeEventListener('blur', hide)
  }
}
