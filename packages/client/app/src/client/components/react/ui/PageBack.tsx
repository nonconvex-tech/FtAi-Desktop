import type { ReactNode } from 'react'
import { IconArrowLeft } from '@tabler/icons-react'
import { Button } from './Button'

/** 二级页标题上方的返回按钮；左移抵掉按钮自己的内边距，箭头与下方标题、卡片的左缘对齐。 */
export function PageBack({ onClick, children }: { onClick?: (() => void) | undefined; children: ReactNode }) {
  return <div className="mb-1.5">
    <Button variant="ghost" size="xs" className="-ml-2 text-muted-foreground hover:text-foreground" onClick={onClick}>
      <IconArrowLeft aria-hidden="true" />
      <span className="truncate">{children}</span>
    </Button>
  </div>
}
