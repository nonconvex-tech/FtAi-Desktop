import { IconChevronRight } from "@tabler/icons-react"
import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { cn } from "@ftai/design-system"

/**
 * 折叠区：标题行整行可点，内容用 grid-template-rows 0fr → 1fr 展开，不用测量高度。
 * 这是少数允许动布局属性的地方：内容要把下方推开，transform 做不到。箭头与内容同一时长同一曲线。
 */
export function Disclosure({ title, meta, children, defaultOpen = false }: { title: ReactNode; meta?: ReactNode; children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen)
  const id = useId()
  const bodyRef = useRef<HTMLDivElement>(null)
  // 收起时内容设为 inert：不可聚焦、不被读屏读到。React 18 不认识 inert 属性，直接写 DOM
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.inert = !open
  }, [open])
  return (
    <div className="flex flex-col">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((o) => !o)}
        className="focus-ring flex h-control-md items-center gap-2 rounded-md px-2 text-left text-control text-foreground hover:bg-hover active:bg-pressed"
      >
        <IconChevronRight
          size={14}
          aria-hidden
          className={cn("shrink-0 text-faint-foreground transition-transform duration-(--duration-moderate) ease-move", open && "rotate-90")}
        />
        <span className="min-w-0 flex-1 truncate font-medium">{title}</span>
        {meta && <span className="text-caption text-faint-foreground">{meta}</span>}
      </button>
      <div
        id={id}
        className={cn(
          "grid transition-[grid-template-rows,opacity] duration-(--duration-moderate) ease-move",
          open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
        )}
      >
        <div ref={bodyRef} className="min-h-0 overflow-hidden">
          <div className="pt-1 pr-2 pb-2 pl-8">{children}</div>
        </div>
      </div>
    </div>
  )
}
