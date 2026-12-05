import type { ReactNode } from "react"
import { cn } from "@ftai/design-system"

/*
 * 故事页的排版原语：所有故事用同一套标题、分区与说明的写法，页面本身也遵守设计系统。
 */

export function Page({ title, lead, children, className }: { title: string; lead?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={cn("mx-auto flex w-full max-w-[960px] flex-col gap-10 p-8", className)}>
      <header className="flex flex-col gap-2">
        <h1 className="text-headline font-semibold tracking-tight text-foreground">{title}</h1>
        {lead && <p className="max-w-[640px] text-body text-muted-foreground">{lead}</p>}
      </header>
      {children}
    </div>
  )
}

export function Section({ title, note, children, className }: { title: string; note?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("flex flex-col gap-4", className)}>
      <div className="flex flex-col gap-1">
        <h2 className="text-subtitle font-semibold text-foreground">{title}</h2>
        {note && <p className="max-w-[640px] text-small text-muted-foreground">{note}</p>}
      </div>
      {children}
    </section>
  )
}

/** 浅色描边的演示台面：组件放在上面看，不加阴影 */
export function Stage({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex flex-wrap items-center gap-3 rounded-lg border border-border bg-background p-6", className)}>
      {children}
    </div>
  )
}

/** 一行规格：左侧名称与取值，右侧示例 */
export function SpecRow({ name, value, children }: { name: ReactNode; value?: ReactNode; children?: ReactNode }) {
  return (
    <div className="grid grid-cols-[minmax(0,200px)_minmax(0,1fr)] items-center gap-6 border-b border-border-subtle py-3 last:border-b-0">
      <div className="flex flex-col">
        <span className="text-control font-medium text-foreground">{name}</span>
        {value && <span className="num font-mono text-caption text-faint-foreground">{value}</span>}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-3">{children}</div>
    </div>
  )
}

/** 写给读者的规则：一句话，前面一个小圆点区分「要」与「不要」 */
export function Rule({ kind = "do", children }: { kind?: "do" | "dont"; children: ReactNode }) {
  return (
    <li className="flex gap-2 text-small text-muted-foreground">
      <span
        aria-hidden
        className={cn("mt-[7px] size-1.5 shrink-0 rounded-full", kind === "do" ? "bg-success" : "bg-destructive")}
      />
      <span>
        <span className="sr-only">{kind === "do" ? "要：" : "不要："}</span>
        {children}
      </span>
    </li>
  )
}

export function Rules({ children }: { children: ReactNode }) {
  return <ul className="flex flex-col gap-1.5">{children}</ul>
}
