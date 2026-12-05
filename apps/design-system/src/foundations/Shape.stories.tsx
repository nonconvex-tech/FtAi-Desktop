import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconFolder, IconMessageCircle, IconSearch, IconSettings } from "@tabler/icons-react"
import type { ReactNode } from "react"
import { Page, Rule, Rules, Section, SpecRow } from "../docs/kit"
import { cn } from "@ftai/design-system"

const meta = { title: "基础/尺寸、圆角与层级 Shape" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

const HEIGHTS = [
  { name: "control-xs", px: 24, use: "密集列表行内的图标按钮、徽标行", old: "3xs、icon-2xs" },
  { name: "control-sm", px: 28, use: "标题栏、工具条、菜单项、紧凑列表行", old: "2xs、icon-xs" },
  { name: "control-md", px: 32, use: "默认：按钮、输入框、侧栏行、设置行控件", old: "xs" },
  { name: "control-lg", px: 36, use: "表单主操作、空状态引导", old: "sm、icon-sm" },
  { name: "control-xl", px: 40, use: "登录、引导等单一主操作", old: "default、lg、icon、icon-lg" },
]

export const 尺寸与密度: Story = {
  render: () => (
    <Page
      title="尺寸与密度"
      lead="4px 网格。控件高度 5 档，相邻差 4px，默认 32px。现有 Button 的 11 个尺寸档收成 5 档，旧档按下表对应，SDK 里保留为弃用别名过渡。"
    >
      <Section title="控件高度">
        <div className="rounded-lg border border-border bg-background px-6">
          {HEIGHTS.map((h) => (
            <SpecRow key={h.name} name={h.name} value={`${h.px}px · 旧档 ${h.old}`}>
              <div className="flex items-center gap-3">
                <div className="rounded-sm bg-primary-subtle" style={{ height: h.px, width: h.px * 3 }} />
                <span className="text-small text-muted-foreground">{h.use}</span>
              </div>
            </SpecRow>
          ))}
        </div>
      </Section>
      <Section title="间距" note="组件内间距取 4 / 6 / 8 / 12，区块之间取 16 / 24 / 32 / 40。同一组里间距相等，组与组之间至少翻倍。">
        <div className="flex flex-wrap items-end gap-4 rounded-lg border border-border bg-background p-6">
          {[4, 6, 8, 12, 16, 24, 32, 40].map((n) => (
            <div key={n} className="flex flex-col items-center gap-1">
              <div className="bg-primary/70" style={{ width: n, height: n }} />
              <span className="num text-caption text-faint-foreground">{n}</span>
            </div>
          ))}
        </div>
      </Section>
      <Section title="图标" note="只用 Tabler。16px 为基准；随控件档位缩放：xs 14、sm/md 16、lg 18、xl 20。装饰图标 aria-hidden，靠图标表意的控件必须有可访问名称。">
        <div className="flex flex-wrap items-center gap-6 rounded-lg border border-border bg-background p-6 text-muted-foreground">
          {[14, 16, 18, 20].map((s) => (
            <div key={s} className="flex flex-col items-center gap-2">
              <div className="flex gap-2">
                <IconMessageCircle size={s} aria-hidden />
                <IconFolder size={s} aria-hidden />
                <IconSearch size={s} aria-hidden />
                <IconSettings size={s} aria-hidden />
              </div>
              <span className="num text-caption text-faint-foreground">{s}px</span>
            </div>
          ))}
        </div>
      </Section>
    </Page>
  ),
}

const RADII = [
  { cls: "rounded-xs", px: 4, use: "复选框、快捷键、行内代码" },
  { cls: "rounded-sm", px: 6, use: "紧凑弹层里的项、小标签" },
  { cls: "rounded-md", px: 8, use: "输入框、菜单项、列表行、Tooltip" },
  { cls: "rounded-lg", px: 12, use: "卡片、弹层、代码块" },
  { cls: "rounded-xl", px: 16, use: "对话框、输入框外壳、页面容器" },
  { cls: "rounded-full", px: 9999, use: "按钮、徽标、开关、头像" },
]

function Nested({ outer, pad, inner, label }: { outer: number; pad: number; inner: number; label: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2">
      <div className="w-44 border border-border bg-popover shadow-overlay" style={{ borderRadius: outer, padding: pad }}>
        {["新建对话", "重命名", "移到工作区"].map((t, i) => (
          <div key={t} className={cn("flex h-control-sm items-center px-2 text-control", i === 0 && "bg-hover")} style={{ borderRadius: inner }}>
            {t}
          </div>
        ))}
      </div>
      <span className="text-caption text-faint-foreground">{label}</span>
    </div>
  )
}

export const 圆角: Story = {
  render: () => (
    <Page title="圆角" lead="6 档。按同心原则嵌套：内圆角 = 外圆角 − 内边距。按钮保持胶囊形，与 macOS 26 的按钮形态一致。">
      <Section title="档位">
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
          {RADII.map((r) => (
            <div key={r.cls} className="flex items-center gap-3 rounded-lg border border-border bg-background p-4">
              <div className={cn("size-12 shrink-0 border border-border-strong bg-muted", r.cls)} />
              <div className="flex min-w-0 flex-col">
                <code className="text-small text-foreground">{r.cls.replace("rounded-", "")}</code>
                <span className="num text-caption text-faint-foreground">{r.px === 9999 ? "胶囊" : `${r.px}px`}</span>
                <span className="text-caption text-faint-foreground">{r.use}</span>
              </div>
            </div>
          ))}
        </div>
      </Section>
      <Section title="同心嵌套" note="弹层 12px 圆角、4px 内边距，里面的项就是 8px。外圆角与内圆角相等时，转角处会显得内项更「胖」。">
        <div className="flex flex-wrap justify-center gap-10 rounded-lg border border-border bg-surface p-8">
          <Nested outer={12} pad={4} inner={8} label="12 − 4 = 8 ✓" />
          <Nested outer={12} pad={4} inner={12} label="内外都是 12 ✗" />
        </div>
      </Section>
    </Page>
  ),
}

export const 层级: Story = {
  render: () => (
    <Page
      title="层级与阴影"
      lead="只有真正浮起的层才有阴影，三档：raised、overlay、modal。内容区卡片靠描边划界。深色下黑色投影看不出，改用顶部高光与外圈描边把层托起来。"
    >
      <Section title="阴影三档">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {(["", "dark"] as const).map((theme) => (
            <div key={theme || "light"} className={cn(theme, "grid grid-cols-3 gap-4 rounded-lg bg-background p-6 text-foreground")}>
              {[
                ["shadow-raised", "raised", "输入框外壳、悬浮工具条"],
                ["shadow-overlay", "overlay", "菜单、弹层、Toast"],
                ["shadow-modal", "modal", "对话框"],
              ].map(([cls, name, use]) => (
                <div key={cls} className={cn("flex h-28 flex-col justify-end gap-0.5 rounded-lg bg-popover p-3", cls)}>
                  <code className="text-small">{name}</code>
                  <span className="text-caption text-faint-foreground">{use}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
      </Section>
      <Section title="层叠顺序" note="浮层统一一档，同档按挂载先后叠放（后开的在上，弹层里的 tooltip 自然盖住弹层）。Toast 单独一档，要盖过模态。">
        <div className="rounded-lg border border-border bg-background px-6">
          {[
            ["--z-sticky", "10", "吸顶表头、悬浮滚动提示"],
            ["--z-dock", "30", "底部面板、画中画"],
            ["--z-overlay", "50", "菜单、弹层、Tooltip、对话框"],
            ["--z-toast", "100", "全局提示"],
          ].map(([name, v, use]) => (
            <SpecRow key={name} name={name} value={v}>
              <span className="text-small text-muted-foreground">{use}</span>
            </SpecRow>
          ))}
        </div>
      </Section>
      <Section title="规则">
        <Rules>
          <Rule>嵌在消息流、设置页里的卡片只用 border，不加阴影。</Rule>
          <Rule kind="dont">不要在组件里写 z-[60]、z-[120] 这类数值；新档位先加进 token 并写明理由。</Rule>
          <Rule>实心或选中态用 Tabler 的 *Filled 图标，不给线框图标加 fill 伪造；同名图标选对：置顶 IconPinned、调节 IconAdjustmentsHorizontal、左右切换 IconArrowsLeftRight。</Rule>
          <Rule>滚动条默认看不见，指针进入滚动区才显出 thumb；单轴滚动只开一个方向，另一轴的内容自己换行或截断。</Rule>
          <Rule kind="dont">不要手写 ::-webkit-scrollbar：设了 scrollbar-color 后 Chromium 会忽略它。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
