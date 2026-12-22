import type { ReactNode } from 'react'

/** 顶栏路径里可点的上级。 */
export function Crumb({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return <button type="button" className="focus-ring min-w-0 truncate rounded-md text-muted-foreground hover:text-foreground" onClick={onClick}>
    {children}
  </button>
}
