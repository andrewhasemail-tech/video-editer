import type { ReactNode } from 'react'

/** A panel whose feature lands in a later milestone: says what it will do and when. */
export function Coming(props: { title: string; milestone: number; children: ReactNode }): ReactNode {
  return (
    <div className="panel coming">
      <h2>{props.title}</h2>
      <div className="muted">{props.children}</div>
      <p className="tag">Arrives in milestone {props.milestone}</p>
    </div>
  )
}
