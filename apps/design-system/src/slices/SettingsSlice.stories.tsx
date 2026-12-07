import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { Page, Section } from "../docs/kit"
import { cn } from "../lib/cn"
import generalDark from "./baselines/settings/general-dark.png"
import generalLight from "./baselines/settings/general-light.png"
import keybindingsDark from "./baselines/settings/keybindings-dark.png"
import keybindingsLight from "./baselines/settings/keybindings-light.png"
import modelsDark from "./baselines/settings/models-dark.png"
import modelsLight from "./baselines/settings/models-light.png"
import networkDark from "./baselines/settings/network-dark.png"
import networkLight from "./baselines/settings/network-light.png"
import { SliceCompare, type SliceCandidate } from "./SliceCompare"
import { SettingsMockPage } from "./settings/SettingsMockPage"
import { PureCardSettingsWindow } from "./settings/variants/pure-card"
import { SETTINGS_TABS, type SettingsTabId } from "./settings/variants/types"

const meta = { title: "样板页/01 · 设置页" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

const BASELINE_SHOTS: Partial<Record<SettingsTabId, { light: string; dark: string }>> = {
  general: { light: generalLight, dark: generalDark },
  models: { light: modelsLight, dark: modelsDark },
  network: { light: networkLight, dark: networkDark },
  keybindings: { light: keybindingsLight, dark: keybindingsDark },
}

const CHECKPOINTS = [
  "主内容区与卡片严格纯白（#FFFFFF），100% 保留柔和 16px 圆角卡片、全胶囊按钮与全胶囊分段控件",
  "简洁现代做减法：无多余装饰徽标、无满屏水平横线、无灰蒙蒙色块，清晰外框与轻柔内缝层次分明",
  "现代字阶与黄金列宽（740px）：打破满屏 14px，控件退半档，深墨黑白对比利落、深色哑光石墨清晰易读",
  "表单与列表系统理顺：账户额度三列纯文字聚焦、模型 2×5 双列一屏全览、网络三组统一且快速填写单行齐整",
]

/**
 * 样板页 01 · 纯白现代设置窗口对照工作台：
 * - 严格保留「纯白主内容区 #FFFFFF + 柔和 16px 白卡 + 全胶囊按钮与分段」核心基因；
 * - 聚焦对比度、现代字阶、740px 列宽、账户额度锚点、模型 2×5 网格与网络统一表单的系统级提升。
 */
export function SettingsSliceBench() {
  const [tab, setTab] = useState<SettingsTabId>("account")

  const baseline: SliceCandidate = {
    id: "baseline",
    label: "现状基准（f1240a1）",
    note: "纯白底但描边偏淡 + 满屏 14px + 896px 宽列 + 臃肿列表与拆散网络表单",
    render: () => <SettingsMockPage variant="baseline" tab={tab} onSelectTab={setTab} />,
  }

  const candidates: SliceCandidate[] = [
    {
      id: "pure-modern",
      label: "纯白现代版",
      note: "严格纯白画布 + 保留 16px 白卡与全胶囊按钮/分段 + 现代字阶与表单/网格重构",
      render: () => <PureCardSettingsWindow tab={tab} onSelectTab={setTab} />,
    },
  ]

  const tabSwitcher = (
    <div className="inline-flex items-center gap-1 rounded-md border border-border bg-background p-0.5 text-caption" role="tablist" aria-label="设置页签">
      {SETTINGS_TABS.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          aria-selected={tab === item.id}
          onClick={() => setTab(item.id)}
          className={cn(
            "rounded-xs px-2.5 py-1 font-medium focus-ring",
            tab === item.id ? "bg-selected text-foreground" : "text-muted-foreground hover:bg-hover hover:text-foreground",
          )}
        >
          {item.label}
        </button>
      ))}
    </div>
  )

  return (
    <SliceCompare
      title="01 · 设置页纯白现代升级对照（保留全胶囊按钮与纯白卡片）"
      goal="严守「主内容区纯白 #FFFFFF」「保留全胶囊按钮与分段圆角」「简洁现代零多余横线与装饰」，按 1:1 真实窗口比例在「现状基准」与「纯白现代版」间原地瞬切对比。"
      baseline={baseline}
      candidates={candidates}
      checkpoints={CHECKPOINTS}
      toolbarExtra={tabSwitcher}
      framePadding={false}
      defaultViewMode="single"
    />
  )
}

export const 设置页整屏对照: Story = {
  render: () => (
    <Page
      title="样板页 01 · 纯白现代设置窗口"
      lead="保留纯白画布、柔和圆角卡片与全胶囊按钮基因，从对比度、字阶、比例与表单结构做系统级现代精修。"
    >
      <Section title="现状基准 vs 纯白现代版">
        <SettingsSliceBench />
      </Section>
    </Page>
  ),
}

export const 实机基线截图总览: Story = {
  render: () => {
    const [theme, setTheme] = useState<"light" | "dark">("light")
    const shotTabs = SETTINGS_TABS.filter((item) => Boolean(BASELINE_SHOTS[item.id]))
    return (
      <Page
        title="01 · 设置页实机基线（f1240a1）"
        lead="由隔离开发版 Electron（1280×800，未登录态）采集的真实页面截图，留档作为视觉升级的客观对照基准。"
      >
        <div className="flex items-center gap-2">
          {(
            [
              ["light", "浅色实机"],
              ["dark", "深色实机"],
            ] as const
          ).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              onClick={() => setTheme(mode)}
              className={cn(
                "rounded-full border px-3 py-1 text-caption font-medium focus-ring",
                theme === mode ? "border-primary bg-primary-subtle text-link" : "border-border bg-surface text-muted-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          {shotTabs.map((item) => (
            <figure key={item.id} className="flex flex-col gap-2 rounded-lg border border-border bg-surface p-3">
              <figcaption className="flex items-center justify-between text-control font-medium text-foreground">
                <span>{item.label}</span>
                <span className="text-caption text-faint-foreground">{theme === "light" ? "浅色" : "深色"} · f1240a1</span>
              </figcaption>
              <img
                src={BASELINE_SHOTS[item.id]![theme]}
                alt={`${item.label}（${theme}）`}
                className="w-full rounded-md border border-border-subtle"
              />
            </figure>
          ))}
        </div>
      </Page>
    )
  },
}
