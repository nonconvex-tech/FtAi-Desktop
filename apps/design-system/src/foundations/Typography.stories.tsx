import type { Meta, StoryObj } from "@storybook/react-vite"
import { Page, Rule, Rules, Section, SpecRow } from "../docs/kit"
import { cn } from "@ftai/design-system"

const meta = { title: "基础/文字 Typography" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

const SCALE = [
  { cls: "text-headline", spec: "24 / 32", role: "页面主标题", sample: "能力中心", weight: "font-semibold" },
  { cls: "text-title", spec: "20 / 28", role: "对话框大标题、引导页标题", sample: "连接你的数据源", weight: "font-semibold" },
  { cls: "text-subtitle", spec: "16 / 24", role: "区块标题、对话框标题", sample: "自动更新", weight: "font-semibold" },
  { cls: "text-body", spec: "14 / 22", role: "正文基准：消息、列表主文字、表单 label", sample: "帮我把上周的持仓变化整理成一张表。", weight: "" },
  { cls: "text-control", spec: "13 / 18", role: "控件文字：按钮、输入框、菜单项、侧栏行", sample: "新建对话", weight: "font-medium" },
  { cls: "text-small", spec: "12 / 18", role: "次级信息：描述、表单提示、紧凑面板", sample: "上次同步于 3 分钟前", weight: "" },
  { cls: "text-caption", spec: "11 / 16", role: "元信息：时间戳、路径、计数。最小档", sample: "2026-12-05 14:32 · 12 个文件", weight: "" },
]

export const 字阶: Story = {
  render: () => (
    <Page
      title="文字"
      lead="7 档语义字号，按角色取，不按像素取。现有的 nav、composer、chat 三个同为 14px 的档位合并成 body；10px 档取消，计数也用 11px。"
    >
      <Section title="字号阶梯" note="每档自带行高。中文正文行高约 1.57，比英文常用的 1.4 更松，避免方块字挤在一起。">
        <div className="rounded-lg border border-border bg-background px-6">
          {SCALE.map((s) => (
            <SpecRow key={s.cls} name={s.cls.replace("text-", "")} value={`${s.spec} · ${s.role}`}>
              <span className={cn(s.cls, s.weight, "text-foreground")}>{s.sample}</span>
            </SpecRow>
          ))}
        </div>
      </Section>

      <Section title="字重" note="400 正文、500 控件与强调、600 标题。默认字重是 400，不用 430 这类中间档：它只对可变西文字体生效，macOS 实测 430 下苹方仍是 Regular、西文变粗，中西混排粗细不一（Windows 未测）。">
        <div className="grid grid-cols-1 gap-3 rounded-lg border border-border bg-background p-6 md:grid-cols-3">
          {[
            ["font-normal", "400 Regular", "正文与描述"],
            ["font-medium", "500 Medium", "按钮、选中行、表头"],
            ["font-semibold", "600 Semibold", "标题，不用于正文"],
          ].map(([cls, name, use]) => (
            <div key={cls} className="flex flex-col gap-1">
              <span className={cn("text-subtitle", cls)}>持仓概览 Portfolio</span>
              <span className="text-small text-muted-foreground">{name}</span>
              <span className="text-caption text-faint-foreground">{use}</span>
            </div>
          ))}
          <div className="col-span-full flex flex-wrap items-baseline gap-6 border-t border-border-subtle pt-3">
            <span className="text-caption text-faint-foreground">430 与 400、500 对照：</span>
            <span className="text-body" style={{ fontWeight: 400 }}>
              400 帮我整理成表
            </span>
            <span className="text-body" style={{ fontWeight: 430 }}>
              430 帮我整理成表
            </span>
            <span className="text-body" style={{ fontWeight: 500 }}>
              500 帮我整理成表
            </span>
          </div>
        </div>
      </Section>

      <Section title="字体栈" note="西文字体在前，数字和英文用西文字形；中文按平台落到苹方或微软雅黑，不再靠系统默认回退。">
        <div className="flex flex-col gap-3 rounded-lg border border-border bg-background p-6">
          <div className="flex flex-col gap-1">
            <code className="text-small text-foreground">--font-sans</code>
            <span className="text-small text-muted-foreground">-apple-system → Segoe UI Variable → 苹方 → 冬青黑体 → 微软雅黑 UI → 思源黑体</span>
          </div>
          <div className="flex flex-col gap-1">
            <code className="text-small text-foreground">--font-mono</code>
            <span className="text-small text-muted-foreground">SF Mono → Cascadia Code → Menlo → Consolas；替换现有 5 处手写等宽栈</span>
          </div>
          <pre className="rounded-md bg-surface p-3 text-small leading-5 text-foreground">{`pnpm --dir upstream/apps/design-system storybook`}</pre>
        </div>
      </Section>

      <Section title="数字" note="表格、时间与 .num 默认等宽数字，行情列对齐不靠逐处补类。">
        <div className="grid grid-cols-2 gap-6 rounded-lg border border-border bg-background p-6">
          <div className="flex flex-col gap-1">
            <span className="text-caption text-faint-foreground">比例数字（不对齐）</span>
            {["1,111.11", "8,888.88", "10.01"].map((n) => (
              <span key={n} className="text-right text-body" style={{ fontVariantNumeric: "proportional-nums" }}>
                {n}
              </span>
            ))}
          </div>
          <div className="flex flex-col gap-1">
            <span className="text-caption text-faint-foreground">等宽数字 .num</span>
            {["1,111.11", "8,888.88", "10.01"].map((n) => (
              <span key={n} className="num text-right text-body">
                {n}
              </span>
            ))}
          </div>
        </div>
      </Section>

      <Section title="规则">
        <Rules>
          <Rule>同一行混排不同字号时用 items-baseline 按基线对齐。</Rule>
          <Rule>长文阅读区（消息正文）用 text-body 加 leading-reading（1.65）。</Rule>
          <Rule kind="dont">不要写 text-[13px] 这类任意字号；Tailwind 默认的 text-sm、text-lg 也已移除。</Rule>
          <Rule kind="dont">不要用 600 写正文强调，正文强调用 500。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
