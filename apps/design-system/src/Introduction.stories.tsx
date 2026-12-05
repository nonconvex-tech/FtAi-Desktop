import type { Meta, StoryObj } from "@storybook/react-vite"
import { Page, Rule, Rules, Section } from "./docs/kit"
import { cn } from "@ftai/design-system"

const meta = { title: "介绍/总览" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

const PRINCIPLES = [
  ["内容是主角", "中性色承担全部结构，只有一个强调蓝，状态色只出现在状态上。对话、行情、文档比界面本身更显眼。"],
  ["层级靠明度与间距", "表面五层、描边三档；阴影只给真正浮起的层。不靠加框、加色区分层级。"],
  ["每次点击都被接住", "100ms 内有可见回应：按下就缩放、底色就加深，不等请求返回。等待超过 300ms 才显示加载，显示后至少 400ms。"],
  ["动效解释变化", "只动 transform 与 opacity；快、可打断；hover 与键盘操作不做动画；「减少动态效果」时替换为淡入淡出。"],
  ["一处定义", "原子 → 语义 → 组件三层 token。组件只用语义层；Tailwind 默认调色板、字号、圆角已移除，写错在构建期就不生效。"],
]

const DIFF = [
  ["全局 token", ":root 312 条，约 79% 只被引用 0–2 次", "共 87 条：原子 24、语义 40、字体 / 层级 / 动效 23；组件几何回到组件旁"],
  ["动效时长 / 缓动", "11 种时长（120–780ms）、8 种缓动，默认 560ms", "7 档时长（0–450ms）、4 条曲线"],
  ["按钮尺寸", "11 档，相邻只差 4px，icon-lg 零使用", "5 档高度 + 图标按钮，旧档映射为弃用别名"],
  ["按压反馈", "只换底色；active 有时反而变浅；2 处手写 scale-95", "底色深一档 + 缩到 97%（图标 92%），弹簧回弹"],
  ["加载", "156 处手写 Loader2，Button 无 loading", "Spinner 组件 + Button loading（300ms 延迟 / 400ms 最短）"],
  ["焦点环", "outline 15% 透明度，白底约 1.3:1；另有 3 种写法", "2px 强调色实线 + 2px 间隙，≥ 3:1"],
  ["悬停底色", "5 套各自命名的 hover 底色", "hover / 选中 / 按下三档状态层"],
  ["字号", "9 档 + CSS 里 54 处手写 font-size；3 个 14px 档同值不同名", "7 档语义字号"],
  ["层叠", "z-index 10 种魔数，Toast z-[120]", "sticky / dock / overlay / toast 四档"],
  ["深色链接", "实心蓝兼作链接色，深底上约 3.9:1", "单独的 link token，深色下提亮"],
]

const PHASES = [
  ["1", "token 换值不换名", "应用的 index.css 直接引入 packages/design-system 的 tokens.css，状态层、动效、层级、link 等新 token 随之可用；旧名在应用里保留为别名。插件 SDK 公开的 token 名不变。（已完成）"],
  ["2", "基础组件内置交互", "Button 加按压与 loading、新增 Spinner / Badge / Skeleton / EmptyState / Tabs / SegmentedControl / Checkbox，并从插件 SDK 导出。插件不改代码就拿到新反馈。"],
  ["3", "替换手写与守卫棘轮", "替换 156 处手写 spinner、49 处插件手写按钮、7 处各自实现的 tablist。ui-style-guard 改成按文件计数只减不增，新规则先统计后拦截。"],
  ["4", "清理与收尾", "组件级 token 移回组件旁；按钮旧尺寸别名下线；自选插件（体量最大）最后分阶段迁移。"],
]

export const 总览: Story = {
  render: () => (
    <Page
      title="FtAi 设计系统"
      lead="这是渐进式视觉升级的目标：简洁、现代，每次操作都有及时、克制的回应。这里的组件是参考实现，用来对齐观感与手感；应用按下面四个阶段逐步靠拢，不做一次性重写。"
    >
      <Section title="五条原则">
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {PRINCIPLES.map(([title, text], i) => (
            <div key={title} className={cn("flex flex-col gap-1.5 rounded-lg border border-border bg-background p-5", i === 0 && "md:col-span-2")}>
              <span className="text-subtitle font-semibold text-foreground">{title}</span>
              <span className="text-small text-muted-foreground">{text}</span>
            </div>
          ))}
        </div>
      </Section>

      <Section title="与现状相比" note="现状数字来自对开源内核渲染进程与一方插件的静态扫描（2026-12-05），是上界参考。">
        <div className="overflow-x-auto rounded-lg border border-border bg-background">
          <table className="w-full min-w-[720px] text-left text-small">
            <thead className="border-b border-border text-faint-foreground">
              <tr>
                <th className="w-32 px-4 py-2 font-medium">方面</th>
                <th className="px-4 py-2 font-medium">现状</th>
                <th className="px-4 py-2 font-medium">目标</th>
              </tr>
            </thead>
            <tbody>
              {DIFF.map(([k, now, next]) => (
                <tr key={k} className="border-b border-border-subtle last:border-b-0">
                  <td className="px-4 py-2 align-top font-medium text-foreground">{k}</td>
                  <td className="px-4 py-2 align-top text-muted-foreground">{now}</td>
                  <td className="px-4 py-2 align-top text-foreground">{next}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      <Section title="渐进迁移的四个阶段">
        <ol className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {PHASES.map(([n, title, text]) => (
            <li key={n} className="flex gap-4 rounded-lg border border-border bg-background p-5">
              <span className="num grid size-7 shrink-0 place-items-center rounded-full bg-primary-subtle text-control font-semibold text-link">{n}</span>
              <div className="flex flex-col gap-1">
                <span className="text-body font-medium text-foreground">{title}</span>
                <span className="text-small text-muted-foreground">{text}</span>
              </div>
            </li>
          ))}
        </ol>
      </Section>

      <Section title="怎么看这套 Storybook">
        <Rules>
          <Rule>左侧「基础」是 token 与规则，「组件」是参考实现，「交互模式」是跨组件的反馈流程，「展板」是一页总览。</Rule>
          <Rule>顶部工具栏可切换浅色 / 深色主题；「动效 → 慢放 ×5」把全部时长放慢，便于观察按压、弹层与切换。</Rule>
          <Rule>Accessibility 面板会对当前故事做对比度与语义检查。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
