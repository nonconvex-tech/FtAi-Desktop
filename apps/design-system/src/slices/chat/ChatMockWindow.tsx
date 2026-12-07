import { useState } from "react"
import {
  IconAdjustmentsHorizontal,
  IconArchive,
  IconArrowLeft,
  IconArrowRight,
  IconArrowUp,
  IconArrowsDiagonal,
  IconBell,
  IconChartLine,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClock,
  IconCopy,
  IconCpu,
  IconDatabase,
  IconDevices,
  IconDots,
  IconEdit,
  IconFileCode,
  IconFolder,
  IconFolderOpen,
  IconGitBranch,
  IconGitCompare,
  IconGlobe,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
  IconLayoutSidebarRight,
  IconListCheck,
  IconListDetails,
  IconLoader2,
  IconMessageCircle,
  IconPinned,
  IconPlus,
  IconPuzzle,
  IconRobotFace,
  IconSearch,
  IconSettings,
  IconShieldCheck,
  IconTerminal2,
  IconUser,
} from "@tabler/icons-react"
import type { ChatSliceSceneId, ChatSliceVariant } from "./types"
import "./chat-slice.css"

function HomeDoorFilledSvg() {
  return (
    <svg viewBox="0 0 24 24" width={20} height={20} fill="currentColor" aria-hidden="true">
      <path d="M12.707 2.293l9 9c.63 .63 .184 1.707 -.707 1.707h-1v6a3 3 0 0 1 -3 3h-2v-7a2 2 0 0 0 -2 -2h-2a2 2 0 0 0 -2 2v7h-2a3 3 0 0 1 -3 -3v-6h-1c-.89 0 -1.337 -1.077 -.707 -1.707l9 -9a1 1 0 0 1 1.414 0z" />
    </svg>
  )
}

function BrandLogoSvg({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24.0702 24" className={className} aria-hidden="true">
      <path
        fill="currentColor"
        d="M23.5789 0H0.491228C0.21993 0 0 0.219289 0 0.489796V4.40816C0 4.67868 0.21993 4.89796 0.491228 4.89796H23.5789C23.8503 4.89796 24.0702 4.67868 24.0702 4.40816V0.489796C24.0702 0.219289 23.8503 0 23.5789 0Z"
      />
      <path
        fill="currentColor"
        d="M24.0702 9.3338C24.0702 8.88801 23.5215 8.67399 23.2182 9.00147L15.5094 17.3232C15.417 17.423 15.2871 17.48 15.1509 17.4806L10.3653 17.5029C10.2291 17.5035 10.0992 17.5606 10.0068 17.6604L4.89504 23.1779C4.6044 23.4916 4.82754 24 5.25587 24H23.579C23.8503 24 24.0702 23.7807 24.0702 23.5102V9.3338Z"
      />
      <path
        fill="currentColor"
        d="M18.8157 8.08163C19.2438 8.08163 19.4671 8.58965 19.1769 8.90346L14.4398 14.0256C14.3468 14.1261 14.2158 14.1833 14.0786 14.1833H9.29548C9.15831 14.1833 9.02737 14.2405 8.93438 14.3411L0.852325 23.0785C0.54909 23.4064 0 23.1925 0 22.7465V8.57143C0 8.30092 0.21993 8.08163 0.491228 8.08163H18.8157Z"
      />
    </svg>
  )
}

export function ChatMockWindow({
  variant,
  scene,
  onSelectScene,
}: {
  variant: ChatSliceVariant
  scene: ChatSliceSceneId
  onSelectScene?: (scene: ChatSliceSceneId) => void
}) {
  const isPlanC = variant === "plan-c-plus"
  const [sidebarOpenOverride, setSidebarOpenOverride] = useState<boolean | null>(null)
  const [summaryOpen, setSummaryOpen] = useState(true)
  const [trajectoryOpen, setTrajectoryOpen] = useState(true)
  const [projectOpen, setProjectOpen] = useState<Record<string, boolean>>({ p1: true, p2: false })
  const [activeSession, setActiveSession] = useState("s1")
  const [draft, setDraft] = useState("")
  const [markBouncing, setMarkBouncing] = useState(false)
  const [approved, setApproved] = useState(false)
  const [panelTab, setPanelTab] = useState<"changes" | "files" | "terminal">("changes")
  const [capTab, setCapTab] = useState<"plugins" | "packs" | "skills" | "mcp">("plugins")
  const [moreOpen, setMoreOpen] = useState(false)
  const [copiedCmd, setCopiedCmd] = useState(false)

  const isNewChat = scene === "new-chat"
  const isPlugins = scene === "plugins"
  const isSettings = scene === "settings"
  const isSplit = scene === "split-collapsed"
  const isApprovalScene = scene === "approval-attention"
  const isApprovalCard = isApprovalScene && !approved

  // 现状切到插件页时无侧栏；方案 C+ 切到插件页时单侧栏常驻不跳变
  const defaultSidebarOpen = isPlanC ? !isSplit : !isSplit && !isPlugins
  const sidebarExpanded = sidebarOpenOverride ?? defaultSidebarOpen
  const showSummary = scene === "active-chat" && summaryOpen && !isSplit

  const currentTitle = isNewChat
    ? ""
    : isApprovalScene
      ? "迁移数据导出脚本并校验测试"
      : isSplit
        ? "整理侧栏状态机与键盘导航"
        : "梳理季度经营指标与现金流拆解"

  function go(next: ChatSliceSceneId) {
    setSidebarOpenOverride(null)
    setMoreOpen(false)
    if (next === "approval-attention") setApproved(false)
    onSelectScene?.(next)
  }

  /* ── 输入框区块（新对话空态居中与对话底部共用） ── */
  const composerBlock = isApprovalCard ? (
    <div className="vch-approval-card" role="region" aria-label="待审批操作">
      <div className="vch-approval-head">
        <div className="vch-approval-title">
          <IconShieldCheck size={16} style={{ color: "var(--vch-success)" }} />
          <span>请求执行终端命令</span>
        </div>
        <span style={{ fontSize: 11.5, color: "var(--vch-muted)", fontVariantNumeric: "tabular-nums" }}>1 / 1</span>
      </div>
      <div className="vch-approval-body">
        <div style={{ fontSize: 12.5, color: "var(--vch-muted)" }}>
          在工作区 <span className="vch-inline-code">acme-analytics</span> 中运行导出校验测试，不写入远端数据库。
        </div>
        <div className="vch-approval-code">
          pnpm --filter acme-analytics exec vitest run tests/export-metrics.test.ts
        </div>
      </div>
      <div className="vch-approval-footer">
        <button type="button" className="vch-pill-btn is-ghost" onClick={() => setApproved(true)}>
          拒绝
        </button>
        <div style={{ display: "flex", gap: 6 }}>
          <button type="button" className="vch-pill-btn" onClick={() => setApproved(true)}>
            本会话始终允许
          </button>
          <button type="button" className="vch-pill-btn is-primary" onClick={() => setApproved(true)}>
            允许一次
          </button>
        </div>
      </div>
    </div>
  ) : (
    <>
      {isNewChat && (
        <div className="vch-composer-cap">
          <button type="button" className="vch-cap-chip">
            <IconFolder size={14} stroke={1.7} />
            <span>acme-analytics</span>
          </button>
          <button type="button" className="vch-cap-chip is-muted">
            <IconGitBranch size={13} stroke={1.7} />
            <span>本地 · main</span>
          </button>
        </div>
      )}

      {scene === "active-chat" && (
        <div className="vch-status-cap">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <IconListCheck size={14} style={{ color: "var(--vch-brand-fg)" }} />
            <span>待办清单 · 已完成 2 / 3（生成回款敏感性表）</span>
          </span>
          <span>展开 ▾</span>
        </div>
      )}

      <div className="vch-composer-card">
        <textarea
          className="vch-composer-input"
          rows={2}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={
            isApprovalScene && approved
              ? "已批准运行 · 可继续输入补充指令"
              : "输入问题、粘贴截图，或键入 / 调用命令与技能…"
          }
        />
        <div className="vch-composer-toolbar">
          <div className="vch-tool-group">
            <button type="button" className="vch-tool-btn is-icon" aria-label="添加内容">
              <IconPlus size={16} stroke={1.8} />
            </button>
            <button type="button" className="vch-tool-btn">
              <IconShieldCheck size={14} stroke={1.7} />
              {!isSplit && <span>替我审批</span>}
            </button>
            <button type="button" className="vch-tool-btn is-active">
              <IconDatabase size={14} stroke={1.7} />
              {!isSplit && <span>数据</span>}
              <span className="vch-data-count">2</span>
            </button>
          </div>
          <div className="vch-tool-group">
            <span className="vch-context-ring" title="上下文占用 38%" />
            <button type="button" className="vch-tool-btn is-active">
              <span>Claude Sonnet 4</span>
              {!isSplit && <span style={{ color: "var(--vch-muted)" }}>高</span>}
              <IconChevronDown size={13} />
            </button>
            <button
              type="button"
              className="vch-send-btn"
              disabled={draft.trim().length === 0 && !isNewChat}
              aria-label="发送"
            >
              <IconArrowUp size={15} stroke={2.4} />
            </button>
          </div>
        </div>
      </div>
    </>
  )

  /* ── 会话列表区块（按项目 / 需要处理） ── */
  const sessionListContent = isApprovalScene ? (
    <>
      <section>
        <div className="vch-sec-head">
          <span>今天 · 需要处理</span>
        </div>
        <div className="vch-sec-list">
          <button type="button" className="vch-row is-multiline" data-active="true" onClick={() => setApproved(false)}>
            <div className="vch-row-title-wrap">
              <span className="vch-row-title">迁移数据导出脚本并校验测试</span>
              <span className="vch-row-sub">acme-analytics</span>
            </div>
            <span className="vch-status-pill is-approval" style={{ marginTop: 1 }}>待审批</span>
          </button>
          <button type="button" className="vch-row is-multiline">
            <div className="vch-row-title-wrap">
              <span className="vch-row-title">确认季度报告图表配色方案</span>
              <span className="vch-row-sub">docs-portal</span>
            </div>
            <span className="vch-status-pill is-question" style={{ marginTop: 1 }}>待输入</span>
          </button>
          <button type="button" className="vch-row is-multiline" onClick={() => go("active-chat")}>
            <div className="vch-row-title-wrap">
              <span className="vch-row-title">梳理季度经营指标与现金流拆解</span>
              <span className="vch-row-sub">acme-analytics</span>
            </div>
            <span className="vch-unread-dot" style={{ marginTop: 6 }} />
          </button>
        </div>
      </section>
      <section>
        <div className="vch-sec-head">
          <span>昨天</span>
        </div>
        <div className="vch-sec-list">
          <button type="button" className="vch-row is-multiline">
            <div className="vch-row-title-wrap">
              <span className="vch-row-title">批量排查 CI 构建缓存失效问题</span>
              <span className="vch-row-sub">data-pipeline</span>
            </div>
            <span className="vch-device-tag" style={{ marginTop: 1 }}>
              <span className="vch-device-dot" />
              dev-box-01
            </span>
          </button>
        </div>
      </section>
    </>
  ) : (
    <>
      <section>
        <div className="vch-sec-head">
          <span>置顶</span>
        </div>
        <div className="vch-sec-list">
          <button
            type="button"
            className="vch-row"
            data-active={!isNewChat && !isPlugins && !isSettings && activeSession === "s-pin"}
            onClick={() => {
              setActiveSession("s-pin")
              go("active-chat")
            }}
          >
            <span className="vch-row-title">季度目标复盘与优先级清单</span>
            <IconClock size={13} stroke={1.6} className="vch-row-status-hide" style={{ color: "var(--vch-faint)", flexShrink: 0 }} />
            <span className="vch-row-hover-actions">
              <span className="vch-row-mini-icon"><IconPinned size={12} /></span>
              <span className="vch-row-mini-icon"><IconArchive size={12} /></span>
            </span>
          </button>
        </div>
      </section>

      <section>
        <div className="vch-sec-head">
          <span>项目</span>
          <div className="vch-sec-head-actions">
            <IconAdjustmentsHorizontal size={13} stroke={1.7} />
            <IconPlus size={13} stroke={1.7} />
          </div>
        </div>
        <div className="vch-sec-list">
          <button
            type="button"
            className="vch-row"
            onClick={() => setProjectOpen((prev) => ({ ...prev, p1: !prev.p1 }))}
          >
            {projectOpen.p1 ? (
              <IconFolderOpen size={16} stroke={1.6} style={{ flexShrink: 0 }} />
            ) : (
              <IconFolder size={16} stroke={1.6} style={{ flexShrink: 0 }} />
            )}
            <span className="vch-row-title">acme-analytics</span>
          </button>

          {projectOpen.p1 && (
            <div className="vch-tree-children">
              <button
                type="button"
                className="vch-row is-nested"
                data-active={scene === "active-chat" && activeSession === "s1"}
                onClick={() => {
                  setActiveSession("s1")
                  go("active-chat")
                }}
              >
                <span className="vch-row-title">梳理季度经营指标与现金流拆解</span>
                <span className="vch-row-hover-actions">
                  <span className="vch-row-mini-icon"><IconPinned size={12} /></span>
                  <span className="vch-row-mini-icon"><IconArchive size={12} /></span>
                </span>
              </button>

              <button
                type="button"
                className="vch-row is-nested"
                onClick={() => go("approval-attention")}
              >
                <span className="vch-row-title">迁移数据导出脚本并校验测试</span>
                <IconLoader2 size={14} className="animate-spin vch-row-status-hide" style={{ color: "var(--vch-muted)", flexShrink: 0 }} />
                <span className="vch-row-hover-actions">
                  <span className="vch-row-mini-icon"><IconPinned size={12} /></span>
                  <span className="vch-row-mini-icon"><IconArchive size={12} /></span>
                </span>
              </button>

              <button
                type="button"
                className="vch-row is-nested"
                data-active={isSplit}
                onClick={() => go("split-collapsed")}
              >
                <span className="vch-row-title">整理侧栏状态机与键盘导航</span>
                <span className="vch-unread-dot vch-row-status-hide" aria-label="未读" />
                <span className="vch-row-hover-actions">
                  <span className="vch-row-mini-icon"><IconPinned size={12} /></span>
                  <span className="vch-row-mini-icon"><IconArchive size={12} /></span>
                </span>
              </button>
            </div>
          )}

          <button
            type="button"
            className="vch-row"
            onClick={() => setProjectOpen((prev) => ({ ...prev, p2: !prev.p2 }))}
          >
            {projectOpen.p2 ? (
              <IconFolderOpen size={16} stroke={1.6} style={{ flexShrink: 0 }} />
            ) : (
              <IconFolder size={16} stroke={1.6} style={{ flexShrink: 0 }} />
            )}
            <span className="vch-row-title">docs-portal</span>
            {!projectOpen.p2 && <span className="vch-status-pill is-question">待输入</span>}
          </button>

          {projectOpen.p2 && (
            <div className="vch-tree-children">
              <button type="button" className="vch-row is-nested">
                <span className="vch-row-title">确认季度报告图表配色方案</span>
                <span className="vch-status-pill is-question">待输入</span>
              </button>
            </div>
          )}

          <button type="button" className="vch-row">
            <IconFolder size={16} stroke={1.6} style={{ flexShrink: 0 }} />
            <span className="vch-row-title">data-pipeline</span>
            <span className="vch-device-tag">
              <span className="vch-device-dot" />
              dev-box-01
            </span>
          </button>
        </div>
      </section>

      <section>
        <div className="vch-sec-head">
          <span>对话</span>
        </div>
        <div className="vch-sec-list">
          <button type="button" className="vch-row">
            <span className="vch-row-title">对比两份季度宏观纪要的核心分歧</span>
            <span className="vch-row-hover-actions">
              <span className="vch-row-mini-icon"><IconPinned size={12} /></span>
              <span className="vch-row-mini-icon"><IconArchive size={12} /></span>
            </span>
          </button>
          <button type="button" className="vch-row">
            <span className="vch-row-title">把会议录音要点整理成行动项表格</span>
            <span className="vch-row-hover-actions">
              <span className="vch-row-mini-icon"><IconPinned size={12} /></span>
              <span className="vch-row-mini-icon"><IconArchive size={12} /></span>
            </span>
          </button>
        </div>
      </section>
    </>
  )

  /* ── 设置子侧栏（共用） ── */
  const settingsSidebarContent = (
    <>
      <div className="vch-subsidebar-title">设置</div>
      <div style={{ padding: "0 2px 6px" }}>
        <button type="button" className="vch-row" onClick={() => go("new-chat")}>
          <IconArrowLeft size={15} stroke={1.7} />
          <span>返回应用</span>
        </button>
      </div>
      <div className="vch-sidebar-scroll">
        <section>
          <div className="vch-sec-head"><span>应用</span></div>
          <div className="vch-sec-list">
            <button type="button" className="vch-row" data-active="true"><IconSettings size={15} stroke={1.6} /><span>通用</span></button>
            <button type="button" className="vch-row"><IconUser size={15} stroke={1.6} /><span>账号与额度</span></button>
            <button type="button" className="vch-row"><IconCpu size={15} stroke={1.6} /><span>模型</span></button>
            <button type="button" className="vch-row"><IconDatabase size={15} stroke={1.6} /><span>数据源</span></button>
          </div>
        </section>
      </div>
    </>
  )

  /* ── 右侧主工作区内容（对话 / 插件 / 设置 / 分屏） ── */
  const mainWorkspaceContent = isPlugins ? (
    <div className="vch-embedded-page">
      <div className="vch-embedded-col">
        <div className="vch-embedded-head">
          <div>
            <h1 className="vch-embedded-h1">插件</h1>
            <p className="vch-embedded-desc">扩展工作区的工具、视图与数据源能力；切入能力中心时左侧单侧栏稳定常驻。</p>
          </div>
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              height: 32,
              padding: "0 12px",
              borderRadius: 10,
              border: "1px solid var(--vch-border-card)",
              fontSize: 12.5,
              color: "var(--vch-muted)",
            }}
          >
            <IconSearch size={14} />
            <span>搜索插件…</span>
          </div>
        </div>

        <div className="vch-embedded-card">
          <div className="vch-embedded-row">
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 500 }}>知识网络索引</div>
              <div style={{ fontSize: 12, color: "var(--vch-muted)", marginTop: 2 }}>从工作区笔记与对话轨迹沉淀结构化知识图谱</div>
            </div>
            <span className="vch-status-pill is-question">可更新至 1.4.0</span>
          </div>
          <div className="vch-embedded-row">
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 500 }}>本地模拟账本</div>
              <div style={{ fontSize: 12, color: "var(--vch-muted)", marginTop: 2 }}>自建组合跟踪、持仓复盘与回测工具</div>
            </div>
            <span style={{ fontSize: 12, color: "var(--vch-muted)" }}>已启用</span>
          </div>
        </div>

        <div style={{ fontSize: 13, fontWeight: 500, color: "var(--vch-muted)" }}>市场精选</div>
        <div className="vch-embedded-grid">
          <div className="vch-embedded-cell">
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 500 }}>Open Design</div>
              <div style={{ fontSize: 12, color: "var(--vch-muted)", marginTop: 2 }}>在本地驱动可视化设计稿审阅与切片</div>
            </div>
            <button type="button" className="vch-pill-btn">安装</button>
          </div>
          <div className="vch-embedded-cell">
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 500 }}>Code Review Assistant</div>
              <div style={{ fontSize: 12, color: "var(--vch-muted)", marginTop: 2 }}>按仓库规则自动生成 PR 变更清单与风险点</div>
            </div>
            <button type="button" className="vch-pill-btn">安装</button>
          </div>
          <div className="vch-embedded-cell">
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 500 }}>Markdown Publish</div>
              <div style={{ fontSize: 12, color: "var(--vch-muted)", marginTop: 2 }}>一键将对话纪要导出为静态站点与文档</div>
            </div>
            <button type="button" className="vch-pill-btn">安装</button>
          </div>
          <div className="vch-embedded-cell">
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 500 }}>Thinking Guard</div>
              <div style={{ fontSize: 12, color: "var(--vch-muted)", marginTop: 2 }}>监测长轮次推理流并提示无效循环</div>
            </div>
            <button type="button" className="vch-pill-btn">安装</button>
          </div>
        </div>
      </div>
    </div>
  ) : isSettings ? (
    <div className="vch-embedded-page">
      <div className="vch-embedded-col" style={{ maxWidth: 740 }}>
        <div>
          <h1 className="vch-embedded-h1">通用</h1>
          <p className="vch-embedded-desc">外观、语言与工作区默认行为；点击左侧「返回应用」即回到统一导航侧栏。</p>
        </div>
        <div className="vch-embedded-card">
          <div className="vch-embedded-row">
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 500 }}>外观模式</div>
              <div style={{ fontSize: 12, color: "var(--vch-muted)", marginTop: 2 }}>跟随系统或固定浅色 / 深色主题</div>
            </div>
            <span style={{ fontSize: 12.5, color: "var(--vch-muted)" }}>浅色 / 深色 / 跟随系统</span>
          </div>
          <div className="vch-embedded-row">
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 500 }}>界面语言</div>
              <div style={{ fontSize: 12, color: "var(--vch-muted)", marginTop: 2 }}>切换所有界面与系统提示语言</div>
            </div>
            <span style={{ fontSize: 12.5, color: "var(--vch-muted)" }}>简体中文</span>
          </div>
          <div className="vch-embedded-row">
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 500 }}>发送快捷键</div>
              <div style={{ fontSize: 12, color: "var(--vch-muted)", marginTop: 2 }}>Enter 直接发送，Shift + Enter 换行</div>
            </div>
            <span style={{ fontSize: 12.5, color: "var(--vch-muted)" }}>Enter</span>
          </div>
        </div>
      </div>
    </div>
  ) : (
    <>
      <section className={`vch-chat-col ${showSummary ? "has-summary" : ""}`}>
        {isNewChat ? (
          isPlanC ? (
            /* 方案 C+ 空态：标题 + 输入框自然居中聚合 */
            <div className="vch-intro-centered">
              <div className="vch-intro-hero">
                <button
                  type="button"
                  className={`vch-intro-mark ${markBouncing ? "is-bouncing" : ""}`}
                  aria-label="播放品牌微动效"
                  onClick={() => {
                    setMarkBouncing(true)
                    window.setTimeout(() => setMarkBouncing(false), 320)
                  }}
                >
                  <BrandLogoSvg />
                </button>
                <h1 className="vch-intro-title">今天想推进什么任务？</h1>
              </div>
              <div className="vch-composer-shell">{composerBlock}</div>
            </div>
          ) : (
            /* 现状基准空态：标题居中，输入框沉在底边 */
            <>
              <div className="vch-intro-stage-baseline">
                <button
                  type="button"
                  className={`vch-intro-mark ${markBouncing ? "is-bouncing" : ""}`}
                  aria-label="播放品牌微动效"
                  onClick={() => {
                    setMarkBouncing(true)
                    window.setTimeout(() => setMarkBouncing(false), 320)
                  }}
                >
                  <BrandLogoSvg />
                </button>
                <h1 className="vch-intro-title">今天想推进什么任务？</h1>
              </div>
              <div className="vch-composer-dock">
                <div className="vch-composer-shell">{composerBlock}</div>
              </div>
            </>
          )
        ) : (
          <>
            <div className="vch-chat-scroll">
              <div className="vch-chat-inner">
                <div className="vch-user-row">
                  <div className="vch-user-bubble">
                    {isApprovalScene
                      ? "帮我把 scripts/export-metrics.mjs 迁移到新接口，然后本地跑一遍导出单测确认字段对齐。"
                      : "帮我读取本季度的财务拆解表，对比营收增速与经营现金流净额的变化，找出波动最大的两个业务线。"}
                  </div>
                </div>

                <div className="vch-assistant">
                  <button
                    type="button"
                    className="vch-turn-toggle"
                    aria-expanded={trajectoryOpen}
                    onClick={() => setTrajectoryOpen((v) => !v)}
                  >
                    <span>已处理 12 秒</span>
                    {trajectoryOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                  </button>

                  {trajectoryOpen && (
                    <div className="vch-traj-list">
                      <div className="vch-traj-item">
                        <IconSearch size={13} />
                        <span>检索工作区文件：reports/q3-breakdown.csv、docs/metrics-schema.md</span>
                      </div>
                      <div className="vch-cmd-card">
                        <div className="vch-cmd-head">
                          <span>zsh · 0.4s</span>
                          <button
                            type="button"
                            className="vch-cmd-copy"
                            onClick={() => {
                              setCopiedCmd(true)
                              window.setTimeout(() => setCopiedCmd(false), 1200)
                            }}
                          >
                            {copiedCmd ? <IconCheck size={11} /> : <IconCopy size={11} />}
                            <span>{copiedCmd ? "已复制" : "复制"}</span>
                          </button>
                        </div>
                        <div className="vch-cmd-body">
                          $ pnpm --filter acme-analytics test:metrics{"\n"}
                          ✓ schema validation (4/4) · 182ms
                        </div>
                      </div>
                    </div>
                  )}

                  <hr className="vch-turn-divider" />

                  <div className="vch-prose">
                    {isApprovalScene ? (
                      <p>
                        已将 <span className="vch-inline-code">scripts/export-metrics.mjs</span> 的请求层切换至新版批量查询端点，并补齐字段映射。接下来需要运行本地单测验证导出结果是否与既有快照一致。
                      </p>
                    ) : (
                      <>
                        <p>
                          已完成本季度经营数据与现金流明细核对。整体营收同比增长 <strong>14.2%</strong>，但经营性现金流净额环比回落 <strong>6.8%</strong>，主要集中在以下两条业务线：
                        </p>
                        <ul>
                          <li>
                            <strong>云服务订阅</strong>：季度末集中签约带动应收账款增加，回款周期由 <span className="vch-inline-code">32d</span> 拉长至 <span className="vch-inline-code">41d</span>。
                          </li>
                          <li>
                            <strong>硬件交付线</strong>：为保障四季度备货提前锁价，存货采购流出增加约 1,840 万元。
                          </li>
                        </ul>
                      </>
                    )}
                  </div>

                  <div className="vch-msg-actions">
                    <button type="button" className="vch-msg-action-btn" aria-label="复制回复">
                      <IconCopy size={14} stroke={1.7} />
                    </button>
                    <button type="button" className="vch-msg-action-btn" aria-label="分叉对话">
                      <IconGitBranch size={14} stroke={1.7} />
                    </button>
                    <span>刚刚 · Claude Sonnet 4</span>
                  </div>
                </div>
              </div>
            </div>

            {showSummary && (
              <aside className="vch-summary-card" aria-label="对话摘要">
                <div className="vch-summary-sec">
                  <div className="vch-summary-title"><span>acme-analytics</span></div>
                  <button type="button" className="vch-summary-row" onClick={() => go("split-collapsed")}>
                    <IconGitCompare size={14} style={{ color: "var(--vch-muted)" }} />
                    <span>变更</span>
                    <span className="vch-summary-meta">3 个文件</span>
                  </button>
                  <button type="button" className="vch-summary-row" onClick={() => go("split-collapsed")}>
                    <IconFolder size={14} style={{ color: "var(--vch-muted)" }} />
                    <span>文件</span>
                  </button>
                </div>
                <div className="vch-summary-sec">
                  <div className="vch-summary-title"><span>子 Agent</span><span>1</span></div>
                  <button type="button" className="vch-summary-row">
                    <IconRobotFace size={14} style={{ color: "var(--vch-muted)" }} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>口径核对助手</span>
                    <span className="vch-summary-meta">已完成</span>
                  </button>
                </div>
                <div className="vch-summary-sec">
                  <div className="vch-summary-title"><span>产出</span><span>2</span></div>
                  <button type="button" className="vch-summary-row">
                    <IconFileCode size={14} style={{ color: "var(--vch-muted)" }} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>q3-cashflow-summary.md</span>
                  </button>
                </div>
              </aside>
            )}

            <div className="vch-composer-dock">
              <div className="vch-composer-shell">{composerBlock}</div>
            </div>
          </>
        )}
      </section>

      {isSplit && (
        <aside className="vch-side-panel" aria-label="右侧工作区">
          <div className="vch-diff-body">
            {panelTab === "changes" && (
              <>
                <div className="vch-diff-file">
                  <div className="vch-diff-head">
                    <span>AppShell.tsx</span>
                    <span style={{ fontSize: 11, color: "var(--vch-success)", fontVariantNumeric: "tabular-nums" }}>+24 -38</span>
                  </div>
                  <div className="vch-diff-lines">
                    <div className="vch-diff-line is-del">- &lt;nav className=&quot;app-shell-rail&quot; /&gt;</div>
                    <div className="vch-diff-line is-add">+ &lt;UnifiedSidebar /&gt;</div>
                    <div className="vch-diff-line">  &lt;main className=&quot;app-shell-canvas&quot;&gt;</div>
                  </div>
                </div>
                <div className="vch-diff-file">
                  <div className="vch-diff-head">
                    <span>Sidebar.tsx</span>
                    <span style={{ fontSize: 11, color: "var(--vch-success)", fontVariantNumeric: "tabular-nums" }}>+16 -4</span>
                  </div>
                  <div className="vch-diff-lines">
                    <div className="vch-diff-line is-add">+ &lt;PrimaryNavSection /&gt;</div>
                    <div className="vch-diff-line is-add">+ &lt;SidebarAccountFooter /&gt;</div>
                  </div>
                </div>
              </>
            )}
            {panelTab === "files" && (
              <div className="vch-diff-file">
                <div className="vch-diff-head"><span>src/client/components/react/AppShell.tsx</span></div>
                <div className="vch-diff-lines">
                  <div className="vch-diff-line">184  // 保留全宽顶栏，左侧统一单侧栏</div>
                  <div className="vch-diff-line">185  // 右侧为独立四圆角纯白画布</div>
                </div>
              </div>
            )}
            {panelTab === "terminal" && (
              <div className="vch-cmd-card">
                <div className="vch-cmd-head"><span>zsh · acme-analytics</span><span>运行中</span></div>
                <div className="vch-cmd-body">
                  $ pnpm typecheck{"\n"}
                  ✓ Renderer &amp; Preload boundary check passed{"\n"}
                  $ _
                </div>
              </div>
            )}
          </div>
        </aside>
      )}
    </>
  )

  return (
    <div className="vch-root" data-variant={variant}>
      <div className="vch-window">
        {/* ── 保留的全宽顶栏（44px） ── */}
        <header className={`vch-titlebar ${sidebarExpanded ? "is-sidebar-open" : ""}`}>
          <div className="vch-traffic" aria-hidden="true">
            <span className="vch-dot is-red" />
            <span className="vch-dot is-yellow" />
            <span className="vch-dot is-green" />
          </div>

          <div className="vch-win-nav">
            <button type="button" className="vch-win-btn" aria-label="后退">
              <IconArrowLeft size={16} stroke={1.7} />
            </button>
            <button type="button" className="vch-win-btn" disabled aria-label="前进">
              <IconArrowRight size={16} stroke={1.7} />
            </button>
            {(isPlanC || !isPlugins) && (
              <button
                type="button"
                className="vch-win-btn"
                aria-label={sidebarExpanded ? "收起侧栏" : "展开侧栏"}
                onClick={() => setSidebarOpenOverride(!sidebarExpanded)}
              >
                {sidebarExpanded ? (
                  <IconLayoutSidebarLeftCollapse size={16} stroke={1.7} />
                ) : (
                  <IconLayoutSidebarLeftExpand size={16} stroke={1.7} />
                )}
              </button>
            )}
            {!sidebarExpanded && !isSettings && !isPlugins && (
              <button type="button" className="vch-win-btn" aria-label="新对话" onClick={() => go("new-chat")}>
                <IconEdit size={16} stroke={1.7} />
              </button>
            )}
          </div>

          {isNewChat ? (
            <div className="vch-toolbar-slot is-empty">
              <div className="vch-toolbar-actions">
                <button type="button" className="vch-win-btn" aria-label="展开工作区">
                  <IconArrowsDiagonal size={15} stroke={1.7} />
                </button>
                <button type="button" className="vch-win-btn" aria-label="打开右侧工作区" onClick={() => go("split-collapsed")}>
                  <IconLayoutSidebarRight size={16} stroke={1.7} />
                </button>
              </div>
            </div>
          ) : isPlugins ? (
            <div className="vch-toolbar-slot">
              <div className="vch-cap-tabs" role="tablist" aria-label="能力中心分类">
                {(
                  [
                    ["plugins", "插件"],
                    ["packs", "能力包"],
                    ["skills", "技能"],
                    ["mcp", "MCP"],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    className="vch-cap-tab"
                    aria-selected={capTab === id}
                    onClick={() => setCapTab(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          ) : isSettings ? (
            <div className="vch-toolbar-slot">
              <span className="vch-thread-title">设置 / 通用</span>
            </div>
          ) : (
            <div className={`vch-toolbar-slot ${isSplit ? "is-split" : ""}`}>
              <div className={isSplit ? "vch-toolbar-main" : "flex min-w-0 flex-1 items-center gap-1.5"}>
                <button type="button" className="vch-win-btn" aria-label="所属项目">
                  <IconFolder size={15} stroke={1.7} />
                </button>
                <span className="vch-thread-title">{currentTitle}</span>
                <div className="vch-toolbar-actions">
                  {!isSplit && (
                    <button type="button" className="vch-toolbar-pill">
                      <IconGitBranch size={13} stroke={1.7} />
                      <span>本地 · main</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="vch-win-btn"
                    aria-label="对话摘要"
                    aria-pressed={showSummary}
                    onClick={() => setSummaryOpen((v) => !v)}
                  >
                    <IconListDetails size={16} stroke={1.7} />
                  </button>
                  {!isSplit && (
                    <button type="button" className="vch-win-btn" aria-label="打开右侧工作区" onClick={() => go("split-collapsed")}>
                      <IconLayoutSidebarRight size={16} stroke={1.7} />
                    </button>
                  )}
                </div>
              </div>

              {isSplit && (
                <div className="vch-toolbar-tabs">
                  <button type="button" className="vch-tab-pill" aria-selected={panelTab === "changes"} onClick={() => setPanelTab("changes")}>
                    <IconGitCompare size={13} stroke={1.7} />
                    <span>变更 (3)</span>
                  </button>
                  <button type="button" className="vch-tab-pill" aria-selected={panelTab === "files"} onClick={() => setPanelTab("files")}>
                    <IconFileCode size={13} stroke={1.7} />
                    <span>AppShell.tsx</span>
                  </button>
                  <button type="button" className="vch-tab-pill" aria-selected={panelTab === "terminal"} onClick={() => setPanelTab("terminal")}>
                    <IconTerminal2 size={13} stroke={1.7} />
                    <span>终端</span>
                  </button>
                  <div className="vch-toolbar-actions">
                    <button type="button" className="vch-win-btn" aria-label="关闭右侧工作区" onClick={() => go("active-chat")}>
                      <IconLayoutSidebarRight size={16} stroke={1.7} />
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </header>

        {/* ── 主体：方案 C+（单侧栏 + 独立四圆角纯白画布） vs 现状基准（Rail + 共用大卡） ── */}
        {isPlanC ? (
          <div className="vch-body">
            {sidebarExpanded && (
              <aside className="vch-sidebar" aria-label="主导航侧栏">
                {isSettings ? (
                  settingsSidebarContent
                ) : (
                  <>
                    <div className="vch-sidebar-head">
                      <span className="vch-brand-wordmark">
                        <BrandLogoSvg className="vch-brand-mark" />
                        <span>FtAi</span>
                        <span className="vch-beta-pill">Beta</span>
                      </span>
                      <div className="vch-head-tools">
                        <button
                          type="button"
                          className="vch-attn-btn"
                          aria-pressed={isApprovalScene}
                          onClick={() => go(isApprovalScene ? "active-chat" : "approval-attention")}
                        >
                          <IconBell size={15} stroke={1.7} />
                          <span>2</span>
                        </button>
                        <button type="button" className="vch-win-btn" style={{ width: 26, height: 26 }} aria-label="搜索会话">
                          <IconSearch size={15} stroke={1.7} />
                        </button>
                      </div>
                    </div>

                    {/* 一级入口竖排组（与「新对话」完全同构） */}
                    <nav className="vch-primary-nav" aria-label="主要功能">
                      <button type="button" className="vch-row" data-active={isNewChat} onClick={() => go("new-chat")}>
                        <IconEdit size={16} stroke={1.65} style={{ flexShrink: 0 }} />
                        <span className="vch-row-title">新对话</span>
                      </button>
                      <button type="button" className="vch-row" data-active={isPlugins} onClick={() => go("plugins")}>
                        <IconPuzzle size={16} stroke={1.65} style={{ flexShrink: 0 }} />
                        <span className="vch-row-title">插件</span>
                      </button>
                      <button type="button" className="vch-row">
                        <IconClock size={16} stroke={1.65} style={{ flexShrink: 0 }} />
                        <span className="vch-row-title">已安排</span>
                      </button>
                      <button type="button" className="vch-row">
                        <IconChartLine size={16} stroke={1.65} style={{ flexShrink: 0 }} />
                        <span className="vch-row-title">自选</span>
                      </button>
                      <button
                        type="button"
                        className="vch-row"
                        aria-expanded={moreOpen}
                        onClick={() => setMoreOpen((v) => !v)}
                      >
                        <IconDots size={16} stroke={1.65} style={{ flexShrink: 0, color: "var(--vch-muted)" }} />
                        <span className="vch-row-title" style={{ color: "var(--vch-muted)" }}>更多</span>
                      </button>

                      {moreOpen && (
                        <div className="vch-more-popover" role="menu">
                          <button type="button" className="vch-row" onClick={() => setMoreOpen(false)}>
                            <IconMessageCircle size={15} stroke={1.6} />
                            <span className="vch-row-title">消息助手</span>
                          </button>
                          <button type="button" className="vch-row" onClick={() => setMoreOpen(false)}>
                            <IconGlobe size={15} stroke={1.6} />
                            <span className="vch-row-title">站点发布</span>
                          </button>
                        </div>
                      )}
                    </nav>

                    <div className="vch-sidebar-scroll">{sessionListContent}</div>

                    {/* 底部固定脚栏：账号 + 设备 + 设置 */}
                    <div className="vch-sidebar-footer">
                      <button type="button" className="vch-account-trigger" onClick={() => go("settings")}>
                        <span className="vch-avatar">L</span>
                        <span className="vch-row-title">Lin Shen</span>
                      </button>
                      <div className="vch-footer-icons">
                        <button type="button" className="vch-footer-icon-btn" aria-label="设备">
                          <IconDevices size={17} stroke={1.6} />
                          <span className="vch-footer-online-dot" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="vch-footer-icon-btn"
                          aria-label="设置"
                          aria-current={isSettings ? "page" : undefined}
                          onClick={() => go("settings")}
                        >
                          <IconSettings size={17} stroke={1.6} />
                        </button>
                      </div>
                    </div>
                  </>
                )}
              </aside>
            )}

            <main className="vch-canvas">
              <div className="vch-main-split">{mainWorkspaceContent}</div>
            </main>
          </div>
        ) : (
          /* ── 现状基准（52px Icon Rail + 侧栏主区共卡） ── */
          <div className="vch-body">
            <nav className="vch-rail" aria-label="一级导航">
              <div className="vch-rail-group">
                <button
                  type="button"
                  className="vch-rail-btn"
                  aria-current={!isPlugins && !isSettings ? "page" : undefined}
                  aria-label="首页"
                  onClick={() => go("new-chat")}
                >
                  <HomeDoorFilledSvg />
                </button>
                <button
                  type="button"
                  className="vch-rail-btn"
                  aria-current={isPlugins ? "page" : undefined}
                  aria-label="插件"
                  onClick={() => go("plugins")}
                >
                  <IconPuzzle size={20} stroke={1.6} />
                </button>
                <button type="button" className="vch-rail-btn" aria-label="已安排">
                  <IconClock size={20} stroke={1.6} />
                </button>
                <button type="button" className="vch-rail-btn" aria-label="自选">
                  <IconChartLine size={20} stroke={1.6} />
                </button>
              </div>
              <div className="vch-rail-group">
                <button type="button" className="vch-rail-btn" aria-label="设备">
                  <IconDevices size={20} stroke={1.6} />
                </button>
                <button
                  type="button"
                  className="vch-rail-btn"
                  aria-current={isSettings ? "page" : undefined}
                  aria-label="设置"
                  onClick={() => go("settings")}
                >
                  <IconSettings size={20} stroke={1.6} />
                </button>
                <button type="button" className="vch-rail-btn" aria-label="账号">
                  <span className="vch-avatar">L</span>
                </button>
              </div>
            </nav>

            <div className="vch-baseline-surface">
              {sidebarExpanded && (
                <aside className="vch-sidebar" aria-label="会话侧栏">
                  {isSettings ? (
                    settingsSidebarContent
                  ) : (
                    <>
                      <div className="vch-sidebar-head">
                        <span className="vch-brand-wordmark">
                          <BrandLogoSvg className="vch-brand-mark" />
                          <span>FtAi</span>
                          <span className="vch-beta-pill">Beta</span>
                        </span>
                        <div className="vch-head-tools">
                          <button
                            type="button"
                            className="vch-attn-btn"
                            aria-pressed={isApprovalScene}
                            onClick={() => go(isApprovalScene ? "active-chat" : "approval-attention")}
                          >
                            <IconBell size={15} stroke={1.7} />
                            <span>2</span>
                          </button>
                          <button type="button" className="vch-win-btn" style={{ width: 26, height: 26 }} aria-label="搜索会话">
                            <IconSearch size={15} stroke={1.7} />
                          </button>
                        </div>
                      </div>
                      <button type="button" className="vch-row" onClick={() => go("new-chat")}>
                        <IconEdit size={16} stroke={1.6} />
                        <span>新对话</span>
                      </button>
                      <div className="vch-sidebar-scroll">{sessionListContent}</div>
                    </>
                  )}
                </aside>
              )}

              <main className={`vch-baseline-main ${!sidebarExpanded ? "is-full" : ""}`}>
                {mainWorkspaceContent}
              </main>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
