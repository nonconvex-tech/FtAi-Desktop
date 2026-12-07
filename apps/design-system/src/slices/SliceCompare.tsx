import { useState, type ReactNode } from "react"
import { cn } from "../lib/cn"

export interface SliceCandidate {
  id: string
  label: string
  note: string
  /** 渲染候选界面；传入当前局部主题便于内部需要感知主题的场景 */
  render: (theme: "light" | "dark") => ReactNode
}

export interface SliceCompareProps {
  /** 样板编号与标题，例如「01 · 设置页」 */
  title: string
  /** 本页竖切要解决的核心观感与体验问题 */
  goal: string
  /** 现状对照面板（可放真实截图或现状还原稿） */
  baseline: SliceCandidate
  /** 一个或多个竖切候选方案 */
  candidates: SliceCandidate[]
  /** 整屏验收关注点：看整体密度、层级与手感，不再盯孤立数字 */
  checkpoints: string[]
  /** 可选：挂载在方案栏右侧的联动切换器（例如设置页的多页签同步切换） */
  toolbarExtra?: ReactNode
  /** 画布容器是否自带默认内边距；整页自带页面底色与内边距时可设为 false */
  framePadding?: boolean
  /** 默认视图模式：整窗双栏样板适合默认「单屏瞬切」，窄卡片样板适合「并排对比」 */
  defaultViewMode?: ViewMode
}

type ViewMode = "split" | "single"
type ThemeMode = "light" | "dark"

/**
 * 样板页对比工作台：支持「单屏瞬切（原地对比）」与「并排对照（现状 vs 候选）」，
 * 并可在展板内独立切换浅色 / 深色主题，确保视觉评审基于整屏真实语境。
 */
export function SliceCompare({
  title,
  goal,
  baseline,
  candidates,
  checkpoints,
  toolbarExtra,
  framePadding = true,
  defaultViewMode = "split",
}: SliceCompareProps) {
  const [viewMode, setViewMode] = useState<ViewMode>(defaultViewMode)
  const [theme, setTheme] = useState<ThemeMode>("light")
  const [activeId, setActiveId] = useState<string>(candidates[0]?.id ?? baseline.id)

  const selectedCandidate = candidates.find((c) => c.id === activeId) ?? candidates[0]
  const allTabs = [baseline, ...candidates]
  const singlePanel = allTabs.find((t) => t.id === activeId) ?? baseline

  return (
    <div className="flex flex-col gap-4 rounded-xl border border-border bg-surface p-5">
      {/* 顶栏：样板信息 + 对比模式/主题切换 */}
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border-subtle pb-4">
        <div className="flex max-w-[680px] flex-col gap-1">
          <h3 className="text-subtitle font-semibold text-foreground">{title}</h3>
          <p className="text-small text-muted-foreground">{goal}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-md border border-border bg-background p-0.5 text-caption" role="group" aria-label="对比视图">
            {(
              [
                ["single", "整窗原地瞬切"],
                ["split", "并排对比"],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                onClick={() => {
                  setViewMode(mode)
                  if (mode === "split" && activeId === baseline.id && candidates[0]) {
                    setActiveId(candidates[0].id)
                  }
                }}
                className={cn(
                  "rounded-xs px-2.5 py-1 font-medium focus-ring",
                  viewMode === mode ? "bg-selected text-foreground" : "text-muted-foreground hover:bg-hover hover:text-foreground",
                )}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="inline-flex rounded-md border border-border bg-background p-0.5 text-caption" role="group" aria-label="局部主题">
            {(
              [
                ["light", "浅色"],
                ["dark", "深色"],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                onClick={() => setTheme(mode)}
                className={cn(
                  "rounded-xs px-2.5 py-1 font-medium focus-ring",
                  theme === mode ? "bg-selected text-foreground" : "text-muted-foreground hover:bg-hover hover:text-foreground",
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* 方案切换条 + 可选的联动页签栏 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {(viewMode === "single" ? allTabs : candidates).map((item) => {
            const active = item.id === (viewMode === "single" ? singlePanel.id : selectedCandidate?.id)
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveId(item.id)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-caption font-medium focus-ring",
                  active
                    ? "border-primary bg-primary-subtle text-link"
                    : "border-border bg-background text-muted-foreground hover:bg-hover hover:text-foreground",
                )}
              >
                <span>{item.label}</span>
              </button>
            )
          })}
        </div>
        {toolbarExtra}
      </div>

      {/* 画布区：按模式展示并排或单屏 */}
      {viewMode === "split" && selectedCandidate ? (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          <SliceFrame item={baseline} theme={theme} tag="现状基准" padded={framePadding} />
          <SliceFrame item={selectedCandidate} theme={theme} tag="竖切候选" highlight padded={framePadding} />
        </div>
      ) : (
        <SliceFrame
          item={singlePanel}
          theme={theme}
          tag={singlePanel.id === baseline.id ? "现状基准" : "竖切候选"}
          highlight={singlePanel.id !== baseline.id}
          padded={framePadding}
        />
      )}

      {/* 整屏验收关注点 */}
      {checkpoints.length > 0 && (
        <div className="flex flex-col gap-2 border-t border-border-subtle pt-3">
          <span className="text-caption font-medium text-faint-foreground">整屏验收要点</span>
          <ul className="grid grid-cols-1 gap-1.5 text-small text-muted-foreground md:grid-cols-2">
            {checkpoints.map((cp) => (
              <li key={cp} className="flex items-start gap-2">
                <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-primary" />
                <span>{cp}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

function SliceFrame({
  item,
  theme,
  tag,
  highlight,
  padded,
}: {
  item: SliceCandidate
  theme: ThemeMode
  tag: string
  highlight?: boolean
  padded: boolean
}) {
  return (
    <div className="flex flex-col overflow-hidden rounded-lg border border-border bg-background">
      <div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-surface px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "shrink-0 rounded-xs px-1.5 py-0.5 text-caption font-medium",
              highlight ? "bg-primary-subtle text-link" : "bg-muted text-muted-foreground",
            )}
          >
            {tag}
          </span>
          <span className="truncate text-control font-medium text-foreground">{item.label}</span>
        </div>
        <span className="truncate text-caption text-faint-foreground">{item.note}</span>
      </div>
      <div className={cn(theme === "dark" && "dark", "min-h-[420px] flex-1 bg-background text-foreground", padded && "p-4")}>
        {item.render(theme)}
      </div>
    </div>
  )
}
