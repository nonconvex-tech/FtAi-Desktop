import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconMessageCircle } from "@tabler/icons-react"
import type { ReactNode } from "react"
import { Page, Rule, Rules, Section } from "../docs/kit"
import { cn } from "@ftai/design-system"

const meta = { title: "基础/交互状态 States" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

/*
 * 这一页把各状态「定格」画出来对照，所以直接写各状态的类，不依赖真实的 :hover / :active。
 * 真实可交互的版本见各组件页。
 */

const STATES = ["静止", "悬停", "按下", "键盘聚焦", "选中", "禁用", "加载"] as const
type State = (typeof STATES)[number]

const OUTLINE = "outline-2 outline-offset-2 outline-ring outline-solid"

function ButtonAt({ state, variant }: { state: State; variant: "primary" | "secondary" | "ghost" }) {
  const base = "relative inline-flex h-control-md items-center justify-center rounded-full px-3.5 text-control font-medium"
  const tone = {
    primary: { rest: "bg-primary text-primary-foreground", hover: "bg-primary-hover text-primary-foreground", press: "bg-primary-pressed text-primary-foreground" },
    secondary: { rest: "bg-muted text-foreground", hover: "bg-muted-hover text-foreground", press: "bg-muted-pressed text-foreground" },
    ghost: { rest: "text-foreground", hover: "bg-hover text-foreground", press: "bg-pressed text-foreground" },
  }[variant]
  const cls = {
    静止: tone.rest,
    悬停: tone.hover,
    按下: cn(tone.press, "scale-[0.97]"),
    键盘聚焦: cn(tone.rest, OUTLINE),
    选中: variant === "ghost" ? "bg-selected text-foreground" : tone.rest,
    禁用: cn(tone.rest, "opacity-40"),
    加载: tone.rest,
  }[state]
  return (
    <span className={cn(base, cls)}>
      <span className={cn(state === "加载" && "opacity-0")}>保存</span>
      {state === "加载" && (
        <span className="absolute inset-0 grid place-items-center">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" className="animate-spin" aria-hidden>
            <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeOpacity="0.2" strokeWidth="1.5" />
            <path d="M8 1.75a6.25 6.25 0 0 1 6.25 6.25" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </span>
      )}
    </span>
  )
}

function RowAt({ state }: { state: State }) {
  const cls = {
    静止: "",
    悬停: "bg-hover",
    按下: "bg-pressed",
    // 行常贴着滚动容器的边，外扩的焦点框会被裁掉，所以向内收 2px
    键盘聚焦: "outline-2 -outline-offset-2 outline-ring outline-solid",
    选中: "bg-selected font-medium text-foreground [&_svg]:text-foreground",
    禁用: "opacity-40",
    加载: "",
  }[state]
  return (
    <span className={cn("flex h-control-md w-40 items-center gap-2 rounded-md px-2 text-control text-foreground [&_svg]:text-muted-foreground", cls)}>
      <IconMessageCircle size={16} aria-hidden />
      <span className="truncate">季度复盘</span>
      {state === "加载" && <span className="ml-auto size-1.5 rounded-full bg-primary" />}
    </span>
  )
}

function InputAt({ state }: { state: State }) {
  const cls = {
    静止: "border-input",
    悬停: "border-[color-mix(in_oklab,var(--foreground)_28%,transparent)]",
    按下: "border-ring shadow-[0_0_0_3px_color-mix(in_oklab,var(--ring)_22%,transparent)]",
    键盘聚焦: "border-ring shadow-[0_0_0_3px_color-mix(in_oklab,var(--ring)_22%,transparent)]",
    选中: "border-input",
    禁用: "border-input opacity-40",
    加载: "border-input",
  }[state]
  return (
    <span className={cn("flex h-control-md w-40 items-center rounded-md border bg-card px-2.5 text-control", cls)}>
      <span className={state === "静止" || state === "悬停" ? "text-faint-foreground" : "text-foreground"}>
        {state === "静止" || state === "悬停" ? "工作区名称" : "研究笔记"}
      </span>
    </span>
  )
}

function Matrix({ label, render }: { label: string; render: (s: State) => ReactNode }) {
  return (
    <>
      <div className="flex items-center text-small font-medium text-foreground">{label}</div>
      {STATES.map((s) => (
        <div key={s} className="flex items-center">
          {render(s)}
        </div>
      ))}
    </>
  )
}

export const 状态对照: Story = {
  render: () => (
    <Page
      title="交互状态"
      lead="每个可交互元素都有同一组状态，表达方式固定：悬停与按下靠底色一档一档加深，按钮按下再加缩放，键盘聚焦用强调色外框，选中用状态层加字重，禁用统一 40% 不透明度。"
      className="max-w-[1240px]"
    >
      <Section title="状态矩阵">
        <div className="overflow-x-auto rounded-lg border border-border bg-background p-6">
          <div className="grid min-w-[1100px] grid-cols-[120px_repeat(7,minmax(0,1fr))] gap-x-4 gap-y-5">
            <div />
            {STATES.map((s) => (
              <div key={s} className="text-caption text-faint-foreground">
                {s}
              </div>
            ))}
            <Matrix label="主要按钮" render={(s) => <ButtonAt state={s} variant="primary" />} />
            <Matrix label="次要按钮" render={(s) => <ButtonAt state={s} variant="secondary" />} />
            <Matrix label="幽灵按钮" render={(s) => <ButtonAt state={s} variant="ghost" />} />
            <Matrix label="列表行" render={(s) => <RowAt state={s} />} />
            <Matrix label="输入框" render={(s) => <InputAt state={s} />} />
          </div>
        </div>
      </Section>
      <Section title="反馈的时间线" note="以「点击保存」为例，用户在每个时刻看到什么。">
        <ol className="grid grid-cols-1 gap-3 md:grid-cols-4">
          {[
            ["0ms", "按下", "底色深一档、按钮缩到 97%。在请求发出之前，手就知道点中了。"],
            ["0–300ms", "等待", "按钮已拦截重复点击（aria-busy），外观不变。多数请求在这里结束，不闪 spinner。"],
            ["300ms+", "加载", "文字淡出、spinner 淡入，宽度不变；出现后至少停留 400ms。"],
            ["完成", "结果", "成功：对勾弹出 1.2 秒后复原，或直接看到结果本身；失败：按钮复原、轻提示说明原因并给出重试。"],
          ].map(([t, name, text]) => (
            <li key={t} className="flex flex-col gap-1 rounded-lg border border-border bg-background p-4">
              <span className="num text-caption text-faint-foreground">{t}</span>
              <span className="text-control font-medium text-foreground">{name}</span>
              <span className="text-small text-muted-foreground">{text}</span>
            </li>
          ))}
        </ol>
      </Section>
      <Section title="规则">
        <Rules>
          <Rule>键盘聚焦的外框 2px、间隙 2px、强调色实线，对底色 ≥ 3:1。现有的 15% 软环在白底上约 1.3:1，键盘用户几乎看不见。</Rule>
          <Rule>选中与悬停可以叠加：选中行再悬停仍是选中底色，不再加深。</Rule>
          <Rule>实心底（主色、危险）的悬停与按下在浅色、深色里都比静止更暗，一档比一档深，上面的白字对比只升不降。</Rule>
          <Rule>贴着容器边缘的列表行，焦点框向内收 2px，避免被滚动容器裁掉。</Rule>
          <Rule kind="dont">不要用改变字号、边框粗细或位移表达悬停，会让周围内容跳动。</Rule>
          <Rule kind="dont">禁用控件不要隐藏：保留位置，在 Tooltip 里说明为什么不可用。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
