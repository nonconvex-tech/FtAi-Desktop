import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconPlayerPlay } from "@tabler/icons-react"
import { useState, type CSSProperties, type ReactNode } from "react"
import { Button } from "../components/Button"
import { Page, Rule, Rules, Section, SpecRow } from "../docs/kit"
import { cn } from "../lib/cn"

const meta = { title: "基础/动效 Motion" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

const DURATIONS = [
  { token: "--duration-instant", ms: 0, use: "hover 变色、键盘触发、连续悬停的 Tooltip" },
  { token: "--duration-press", ms: 60, use: "按下的收缩" },
  { token: "--duration-fast", ms: 100, use: "退场淡出、图标切换" },
  { token: "--duration-base", ms: 160, use: "开关、勾选、菜单与 Tooltip 进场、按压回弹" },
  { token: "--duration-moderate", ms: 220, use: "Toast、折叠、Tabs 指示条、侧栏尺寸" },
  { token: "--duration-slow", ms: 300, use: "对话框进场、页面级切换" },
  { token: "--duration-slower", ms: 450, use: "大面积舞台变化，少用" },
]

/** 小球沿轨道移动：点一次去、再点一次回，用来比较时长和曲线的手感 */
function Track({ duration, easing, playing }: { duration: string; easing: string; playing: boolean }) {
  return (
    <div className="relative h-6 w-full min-w-48 rounded-full bg-muted">
      <div
        className="absolute top-1 left-1 size-4 rounded-full bg-primary"
        style={{
          transform: playing ? "translateX(calc(var(--track-w, 240px) - 24px))" : "translateX(0)",
          transition: `transform ${duration} ${easing}`,
        }}
      />
    </div>
  )
}

function DurationTable() {
  const [playing, setPlaying] = useState(false)
  return (
    <div className="flex flex-col gap-3">
      <div>
        <Button variant="secondary" size="sm" icon={<IconPlayerPlay />} onClick={() => setPlaying((p) => !p)}>
          {playing ? "回到起点" : "一起播放"}
        </Button>
      </div>
      <div className="rounded-lg border border-border bg-background px-6" style={{ "--track-w": "260px" } as CSSProperties}>
        {DURATIONS.map((d) => (
          <SpecRow key={d.token} name={d.token.replace("--duration-", "")} value={`${d.ms}ms`}>
            <div className="w-[260px]">
              <Track duration={`var(${d.token})`} easing="var(--ease-enter)" playing={playing} />
            </div>
            <span className="text-small text-muted-foreground">{d.use}</span>
          </SpecRow>
        ))}
      </div>
    </div>
  )
}

/* ── 缓动曲线：cubic-bezier 用参数方程直接取点；linear() 用它自己的折线点 ── */
type Curve = { name: string; css: string; points: [number, number][]; use: string }

function bezier(x1: number, y1: number, x2: number, y2: number): [number, number][] {
  const pts: [number, number][] = []
  for (let i = 0; i <= 48; i++) {
    const t = i / 48
    const mt = 1 - t
    const x = 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t
    const y = 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t
    pts.push([x, y])
  }
  return pts
}
const SPRING_Y = [0, 0.0419, 0.1434, 0.2749, 0.4153, 0.5505, 0.6717, 0.7746, 0.8578, 0.922, 0.9689, 1.0013, 1.0219, 1.0333, 1.0379, 1.038, 1.035, 1.0304, 1.0251, 1.0197, 1.0148, 1.0105, 1.0069, 1.0041, 1]
const CURVES: Curve[] = [
  { name: "enter", css: "var(--ease-enter)", points: bezier(0.22, 1, 0.36, 1), use: "进场与落位：起步快、收尾柔。沿用应用现有曲线" },
  { name: "exit", css: "var(--ease-exit)", points: bezier(0.4, 0, 1, 1), use: "退场：加速离开，时长比进场短一档" },
  { name: "move", css: "var(--ease-move)", points: bezier(0.65, 0, 0.35, 1), use: "同屏位移与尺寸：指示条、侧栏、面板" },
  { name: "spring", css: "var(--ease-spring)", points: SPRING_Y.map((y, i) => [i / (SPRING_Y.length - 1), y]), use: "落定时刻：开关滑块、对勾、按压回弹，约 4% 过冲" },
]

function CurvePlot({ points }: { points: [number, number][] }) {
  const W = 120
  const H = 120
  const pad = 12
  const sy = (y: number) => H - pad - y * (H - pad * 2) * 0.88
  const sx = (x: number) => pad + x * (W - pad * 2)
  const d = points.map(([x, y], i) => `${i ? "L" : "M"}${sx(x).toFixed(1)},${sy(y).toFixed(1)}`).join(" ")
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label="缓动曲线" className="shrink-0 rounded-md bg-surface">
      <line x1={pad} y1={sy(1)} x2={W - pad} y2={sy(1)} stroke="var(--border)" strokeDasharray="2 3" />
      <line x1={pad} y1={sy(0)} x2={W - pad} y2={sy(0)} stroke="var(--border)" />
      <path d={d} fill="none" stroke="var(--primary)" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

function CurveTable() {
  const [playing, setPlaying] = useState(false)
  return (
    <div className="flex flex-col gap-3">
      <div>
        <Button variant="secondary" size="sm" icon={<IconPlayerPlay />} onClick={() => setPlaying((p) => !p)}>
          {playing ? "回到起点" : "以 450ms 播放"}
        </Button>
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2" style={{ "--track-w": "220px" } as CSSProperties}>
        {CURVES.map((c) => (
          <div key={c.name} className="flex gap-4 rounded-lg border border-border bg-background p-4">
            <CurvePlot points={c.points} />
            <div className="flex min-w-0 flex-col gap-2">
              <code className="text-small text-foreground">--ease-{c.name}</code>
              <span className="text-small text-muted-foreground">{c.use}</span>
              <div className="mt-auto w-[220px]">
                <Track duration="var(--duration-slower)" easing={c.css} playing={playing} />
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

const RECIPES = [
  ["按钮按下", "缩到 0.97（图标 0.92），60ms", "弹回，160ms spring", "背景同时深一档，瞬时"],
  ["hover / 键盘高亮", "瞬时", "瞬时", "不加过渡，指针到哪颜色就到哪"],
  ["Tooltip", "400ms 延迟后 fade + scale 0.96，160ms", "立即消失", "相邻目标连续悬停：零延迟、零动画；反色底"],
  ["菜单 / 弹层", "从触发点长出：fade + scale 0.96 + 4px，160ms enter", "淡出 100ms exit", "右键菜单不播进场动画"],
  ["对话框", "遮罩淡入 220ms；内容上浮 8px + scale 0.97，300ms enter", "160ms exit", "确认是异步时保持打开到完成"],
  ["Toast", "上方 8px 落下 + 淡入，220ms enter", "淡出 + 缩到 0.96，160ms", "最多叠 3 条，悬停展开并暂停；用 transition，连续触发可中途改向"],
  ["开关 / 勾选", "滑块与对勾 160ms spring", "同左", "按下时滑块拉宽，松开回弹"],
  ["Tabs / 分段", "指示条滑到新位置，220ms move", "—", "内容切换不做动画"],
  ["折叠展开", "高度 + 淡入 220ms move", "160ms", "箭头随内容一起转"],
  ["加载", "等待 >300ms 才显示，显示后 ≥400ms", "内容到达时淡入", "spinner 0.8s 一圈"],
  ["错误", "左右抖动 320ms，幅度递减", "—", "减少动态效果时换成描边闪一次"],
]

function Simulated({ reduced, children }: { reduced: boolean; children: ReactNode }) {
  const vars = reduced
    ? ({ "--press-scale": 1, "--press-scale-icon": 1, "--enter-scale": 1, "--enter-offset": "0px" } as CSSProperties)
    : undefined
  return (
    <div className="flex flex-wrap items-center gap-3" style={vars}>
      {children}
    </div>
  )
}

function ReducedDemo() {
  const [reduced, setReduced] = useState(false)
  return (
    <div className="flex flex-col gap-4 rounded-lg border border-border bg-background p-6">
      <label className="flex items-center gap-2 text-control">
        <input type="checkbox" checked={reduced} onChange={(e) => setReduced(e.target.checked)} />
        模拟「减少动态效果」
      </label>
      <Simulated reduced={reduced}>
        <Button variant="primary" size="lg">
          按住看缩放
        </Button>
        <span className="text-small text-muted-foreground">{reduced ? "缩放归零，只剩底色变化" : "按下缩到 97%"}</span>
      </Simulated>
    </div>
  )
}

export const 动效: Story = {
  render: () => (
    <Page
      title="动效"
      lead="动效用来解释变化：东西从哪来、到哪去、操作有没有被接住。它要快、可打断、不挡路。工具栏「动效 → 慢放 ×5」可以把全部时长放慢观察。"
    >
      <Section title="五条原则">
        <Rules>
          <Rule>每次点击 100ms 内要有可见回应：按压缩放与底色变化就是回应，不等请求返回。</Rule>
          <Rule>hover、键盘高亮与键盘触发的操作不做动画。高频操作越快越好。</Rule>
          <Rule>只动 transform 与 opacity；进场用 enter 曲线，退场比进场短一档并用 exit 曲线。</Rule>
          <Rule>能被新输入打断：状态切换用 transition，连续触发时从当前位置改向，而不是跳回起点重播。</Rule>
          <Rule>「减少动态效果」时替换而不是取消：位移与缩放归零，保留淡入淡出与颜色变化。</Rule>
        </Rules>
      </Section>
      <Section title="时长" note="7 档，从 0 到 450ms。比现有的 11 种零散取值（120~780ms）少，也去掉了偏慢的 560ms 默认值。循环动画（spinner 0.8s、骨架光泽 1.6s、不确定进度 1.4s）的周期固定，不属于时长档。">
        <DurationTable />
      </Section>
      <Section title="缓动" note="4 条曲线覆盖全部场景，替换现有的 8 种写法。">
        <CurveTable />
      </Section>
      <Section title="组件配方">
        <div className="overflow-x-auto rounded-lg border border-border bg-background">
          <table className="w-full min-w-[720px] text-left text-small">
            <thead className="border-b border-border text-faint-foreground">
              <tr>
                {["场景", "进场 / 按下", "退场 / 松开", "备注"].map((h) => (
                  <th key={h} className="px-4 py-2 font-medium">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {RECIPES.map((r) => (
                <tr key={r[0]} className="border-b border-border-subtle last:border-b-0">
                  {r.map((c, i) => (
                    <td key={i} className={cn("px-4 py-2 align-top", i === 0 ? "font-medium text-foreground" : "text-muted-foreground")}>
                      {c}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>
      <Section title="减少动态效果" note="位移量都是 token：--press-scale、--enter-scale、--enter-offset 等在系统偏好打开时归零，组件不用各自判断。">
        <ReducedDemo />
      </Section>
    </Page>
  ),
}
