import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { Page, Section } from "../docs/kit"
import { cn } from "../lib/cn"
import { SliceCompare, type SliceCandidate } from "./SliceCompare"
import { RightWorkspaceMockWindow } from "./right-workspace/RightWorkspaceMockWindow"
import { RIGHT_WORKSPACE_SCENES, type RightWorkspaceSceneId } from "./right-workspace/types"

const meta = { title: "样板页/03c · 右侧工作区精修" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

const CHECKPOINTS = [
  "标签栏（TabsBar）与二层工具条减重：选中标签在浅色 #f9f9f9 壳上浮起为纯白微影标签（深色 #1f1f1f 微轮廓），圆角 6px → 8px，弱化标签间竖线、+ 按钮补柔和圆角悬停；面板二级工具栏由 40px 收精至 38px 并将底线减淡至 5.5% 发丝线",
  "文档预览阅读台（DocumentPreview）：浅色铺极轻中性托底 #f4f4f4（深色 #0d0d0d），让白色 PDF/Office 纸页配 6px 柔和纸角与自然轻投影清晰浮起，彻底消除白纸贴白底的边界发虚感",
  "文件面板打开方式（FileOpen）：拆分按钮升级为全胶囊左右拼接（与 03b 审批拆分按钮同源），目录树行高与选中态对齐 03 单侧栏透明轻遮罩",
  "内置浏览器（BrowserAddress / NewTab）：地址栏升级为全胶囊软凹槽（聚焦时转为纯白/深石墨清晰输入态），联想下拉与新标签页快捷工具卡片统一升级为 12px 纯白/深石墨现代卡片",
  "代码 Review 面板：范围切换升级为全胶囊轻按钮，吸顶段头与文件头用轻中性底色拉清层次，底部提交框升级为 12px 凹槽输入卡配全胶囊高对比提交按钮",
]

export function RightWorkspaceSliceBench() {
  const [scene, setScene] = useState<RightWorkspaceSceneId>("document-file")

  const baseline: SliceCandidate = {
    id: "baseline",
    label: "现状基准（03 壳层 + 现行右栏）",
    note: "6px 灰块标签 · 白纸贴纯白底无托底 · 6px 方角线框地址栏 · 新标签页深色融底 · Review 底部方角控件",
    render: () => <RightWorkspaceMockWindow variant="baseline" scene={scene} onSelectScene={setScene} />,
  }

  const candidates: SliceCandidate[] = [
    {
      id: "refined",
      label: "03c · 纯中性现代精修版",
      note: "浮起式 8px 标签与减重二层栏 · PDF 柔和托底纸页 · 全胶囊软凹槽地址栏与现代工具卡 · 清晰 Review 层次",
      render: () => <RightWorkspaceMockWindow variant="refined" scene={scene} onSelectScene={setScene} />,
    },
  ]

  const sceneSwitcher = (
    <div
      className="inline-flex flex-wrap items-center gap-1 rounded-md border border-border bg-background p-0.5 text-caption"
      role="tablist"
      aria-label="右侧工作区场景切换"
    >
      {RIGHT_WORKSPACE_SCENES.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          aria-selected={scene === item.id}
          onClick={() => setScene(item.id)}
          className={cn(
            "rounded-xs px-2.5 py-1 font-medium focus-ring",
            scene === item.id ? "bg-selected text-foreground" : "text-muted-foreground hover:bg-hover hover:text-foreground",
          )}
        >
          {item.label}
        </button>
      ))}
    </div>
  )

  return (
    <SliceCompare
      title="03c · 右侧工作区（标签条 · 文档预览 · 浏览器 · 代码 Review）"
      goal="在 03/03b 已定稿的主画布内，集中打磨右侧多标签工作区。除了上方三个场景按钮外，也可以直接在模拟窗口内点击右侧标签切换面板、开关目录树、点击浏览器地址栏查看联想浮层、或翻阅 PDF 研报。"
      baseline={baseline}
      candidates={candidates}
      checkpoints={CHECKPOINTS}
      toolbarExtra={sceneSwitcher}
      framePadding={false}
      defaultViewMode="single"
    />
  )
}

export const 右侧工作区方案对比: Story = {
  render: () => (
    <Page
      title="样板页 03c · 右侧工作区"
      lead="保持底层多标签保活、分栏拖拽与 Webview 同步机制不变，全面对齐纯中性外壳与纯白/深石墨现代内容层。"
    >
      <Section title="现状基准 vs 03c 精修版">
        <RightWorkspaceSliceBench />
      </Section>
    </Page>
  ),
}
