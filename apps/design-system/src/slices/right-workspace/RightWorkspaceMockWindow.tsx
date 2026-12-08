import { useEffect, useRef, useState } from "react"
import {
  IconArrowLeft,
  IconArrowRight,
  IconArrowsDiagonal,
  IconArrowsLeftRight,
  IconArrowUp,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconCopy,
  IconDatabase,
  IconDots,
  IconExternalLink,
  IconFileCode,
  IconFileSpreadsheet,
  IconFileText,
  IconFolder,
  IconGitCommit,
  IconGitCompare,
  IconGlobe,
  IconHistory,
  IconLayoutBottombar,
  IconLayoutSidebarLeftExpand,
  IconLayoutSidebarRight,
  IconMessages,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconShieldCheck,
  IconSubtask,
  IconWorldMap,
  IconX,
} from "@tabler/icons-react"
import type { RightWorkspaceSceneId, RightWorkspaceVariant } from "./types"
import "./right-workspace.css"

const DIFF_LINES = [
  { ln: 14, kind: "ctx", code: "def screen_leaders(df: pd.DataFrame) -> pd.DataFrame:" },
  { ln: 15, kind: "del", code: '    df["peg"] = df["pe_ttm"] / df["net_profit_yoy"]' },
  { ln: 15, kind: "add", code: '    growth = df["net_profit_yoy"].clip(lower=0.1)' },
  { ln: 16, kind: "add", code: '    df["peg"] = (df["pe_ttm"] / growth).round(2)' },
  { ln: 17, kind: "ctx", code: '    return df.query("peg < 1.2 and net_profit_yoy > 15")' },
]

export function RightWorkspaceMockWindow({
  variant,
  scene,
  onSelectScene,
}: {
  variant: RightWorkspaceVariant
  scene: RightWorkspaceSceneId
  onSelectScene?: (scene: RightWorkspaceSceneId) => void
}) {
  const [treeOpen, setTreeOpen] = useState(true)
  const [pageNum, setPageNum] = useState(1)
  const [hudVisible, setHudVisible] = useState(false)
  const hudTimer = useRef<number | null>(null)
  const pageRefs = useRef<(HTMLElement | null)[]>([])
  const [browserMode, setBrowserMode] = useState<"newtab" | "article">("newtab")

  useEffect(() => () => {
    if (hudTimer.current !== null) window.clearTimeout(hudTimer.current)
  }, [])

  function showHudBriefly() {
    setHudVisible(true)
    if (hudTimer.current !== null) window.clearTimeout(hudTimer.current)
    hudTimer.current = window.setTimeout(() => {
      hudTimer.current = null
      setHudVisible(false)
    }, 1000)
  }

  function jumpToPage(next: number) {
    const target = Math.max(1, Math.min(3, next))
    setPageNum(target)
    pageRefs.current[target - 1]?.scrollIntoView({ behavior: "smooth", block: "start" })
  }
  const [addrFocused, setAddrFocused] = useState(false)
  const [diffOpen, setDiffOpen] = useState<Record<string, boolean>>({ f1: true, f2: false })
  const [reviewTreeOpen, setReviewTreeOpen] = useState(true)
  const [reviewSelected, setReviewSelected] = useState("scripts/valuation_screen.py")
  const [commitMsg, setCommitMsg] = useState("feat(screen): 防止净利增速为 0 时 PEG 除零")

  const tabs: { id: RightWorkspaceSceneId; label: string; icon: typeof IconFileText }[] = [
    { id: "document-file", label: "2026Q3_先进制造研报.pdf", icon: IconFileText },
    { id: "browser", label: browserMode === "newtab" ? "新标签页" : "巨潮资讯 · 业绩公告", icon: IconWorldMap },
    { id: "review", label: "审阅 · 3", icon: IconGitCompare },
  ]

  return (
    <div className="vrw-root" data-variant={variant}>
      <div className="vrw-window">
        {/* 全宽顶栏：左窗口导航 + 中对话标题 + 右多标签栏与面板控制 */}
        <header className="vrw-titlebar">
          <div className="vrw-traffic" aria-hidden="true">
            <span className="vrw-dot is-red" />
            <span className="vrw-dot is-yellow" />
            <span className="vrw-dot is-green" />
          </div>
          <div className="vrw-win-nav">
            <button type="button" className="vrw-win-btn" aria-label="展开侧栏">
              <IconLayoutSidebarLeftExpand size={17} stroke={1.7} />
            </button>
            <button type="button" className="vrw-win-btn" aria-label="后退">
              <IconArrowLeft size={16} stroke={1.7} />
            </button>
            <button type="button" className="vrw-win-btn" aria-label="前进" disabled>
              <IconArrowRight size={16} stroke={1.7} />
            </button>
          </div>

          <div className="vrw-split-header">
            <div className="vrw-main-bar">
              <span className="vrw-main-title">先进制造龙头 Q3 估值与研报核验</span>
            </div>

            <div className="vrw-tabs-bar">
              <div className="vrw-tab-track" role="tablist" aria-label="右侧工作区标签">
                {tabs.map((tab) => {
                  const Icon = tab.icon
                  const active = scene === tab.id
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      className="vrw-tab"
                      onClick={() => onSelectScene?.(tab.id)}
                    >
                      <Icon size={14} stroke={1.7} style={{ flexShrink: 0 }} />
                      <span className="vrw-tab-label">{tab.label}</span>
                      <span className="vrw-tab-close" aria-hidden="true">
                        <IconX size={11} />
                      </span>
                    </button>
                  )
                })}
                <button
                  type="button"
                  className="vrw-tab-add"
                  aria-label="新建标签页"
                  onClick={() => {
                    setBrowserMode("newtab")
                    onSelectScene?.("browser")
                  }}
                >
                  <IconPlus size={15} stroke={1.7} />
                </button>
              </div>

              <div className="vrw-panel-controls">
                <button type="button" className="vrw-win-btn" aria-label="交换分栏">
                  <IconArrowsLeftRight size={15} stroke={1.7} />
                </button>
                <button type="button" className="vrw-win-btn" aria-label="进入完整视图">
                  <IconArrowsDiagonal size={15} stroke={1.7} />
                </button>
                <button type="button" className="vrw-win-btn" aria-label="底部终端面板">
                  <IconLayoutBottombar size={15} stroke={1.7} />
                </button>
                <button type="button" className="vrw-win-btn" aria-pressed="true" aria-label="收起右栏">
                  <IconLayoutSidebarRight size={15} stroke={1.7} />
                </button>
              </div>
            </div>
          </div>
        </header>

        {/* 主画布：左对话 + 右多标签工作区 */}
        <div className="vrw-body">
          <div className="vrw-surface">
            {/* 左半：03b 定稿风格对话列 */}
            <section className="vrw-chat-pane">
              <div className="vrw-chat-feed">
                <div className="vrw-bubble">
                  帮我核对一下这份 Q3 先进制造研报里的盈利预测表，并把筛选脚本的除零边界修掉。
                </div>
                <div className="vrw-reply">
                  <p style={{ margin: 0 }}>
                    已在右侧为你同步打开了研报 PDF 原文、公告网页与本轮代码审阅。核对要点如下：
                  </p>
                  <p style={{ margin: 0, color: "var(--vrw-muted)", fontSize: 13 }}>
                    1. 研报第 1 页核心结论与财报披露口径一致，光模块龙头 Q3 归母净利同比 +78.9%；
                    <br />
                    2. <code style={{ fontFamily: "ui-monospace, monospace", fontSize: 12 }}>valuation_screen.py</code> 已补充增速下限保护，可直接在右侧 Review 面板逐行确认。
                  </p>
                  <div className="vrw-chat-card" style={{ cursor: "pointer" }} onClick={() => onSelectScene?.("document-file")}>
                    <IconFileText size={16} style={{ color: "var(--vrw-brand)", flexShrink: 0 }} />
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: 13, fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        2026Q3_先进制造研报.pdf
                      </div>
                      <div style={{ fontSize: 11.5, color: "var(--vrw-muted)" }}>PDF 文档 · 12 页</div>
                    </div>
                  </div>
                </div>
              </div>

              <div className="vrw-composer-mini">
                <div style={{ fontSize: 13, color: "var(--vrw-faint)", padding: "2px 4px" }}>
                  继续追问或引用右侧文档片段…
                </div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--vrw-muted)" }}>
                    <IconPlus size={15} />
                    <IconShieldCheck size={14} />
                    <IconDatabase size={14} />
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span style={{ fontSize: 12, color: "var(--vrw-muted)" }}>DeepSeek V4</span>
                    <span
                      style={{
                        width: 26,
                        height: 26,
                        borderRadius: 9999,
                        background: "var(--vrw-fg)",
                        color: "var(--vrw-page-bg)",
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        opacity: 0.25,
                      }}
                    >
                      <IconArrowUp size={14} />
                    </span>
                  </div>
                </div>
              </div>
            </section>

            {/* 右半：三大高频面板场景 */}
            <section className="vrw-right-pane">
              {scene === "document-file" && (
                <>
                  <header className="vrw-subbar">
                    <div className="vrw-crumb">
                      <span style={{ color: "var(--vrw-muted)" }}>quant-research</span>
                      <span style={{ color: "var(--vrw-faint)" }}>›</span>
                      <span style={{ color: "var(--vrw-muted)" }}>reports</span>
                      <span style={{ color: "var(--vrw-faint)" }}>›</span>
                      <span style={{ fontWeight: 500 }}>2026Q3_先进制造研报.pdf</span>
                      <button type="button" className="vrw-win-btn" style={{ width: 24, height: 24 }} aria-label="复制路径">
                        <IconCopy size={13} />
                      </button>
                    </div>
                    <div className="vrw-subbar-actions">
                      <button type="button" className="vrw-win-btn" aria-label="刷新">
                        <IconRefresh size={14} stroke={1.7} />
                      </button>
                      <div className="vrw-open-split">
                        <button type="button" className="vrw-open-main">
                          <IconExternalLink size={13} />
                          <span>打开</span>
                        </button>
                        <button type="button" className="vrw-open-caret" aria-label="选择打开方式">
                          <IconChevronDown size={12} />
                        </button>
                      </div>
                      <button type="button" className="vrw-win-btn" aria-label="文件选项">
                        <IconDots size={14} />
                      </button>
                      <button
                        type="button"
                        className="vrw-win-btn"
                        aria-pressed={treeOpen}
                        aria-label="切换文件目录树"
                        onClick={() => setTreeOpen((v) => !v)}
                      >
                        <IconSubtask size={15} stroke={1.7} />
                      </button>
                    </div>
                  </header>

                  <div className="vrw-file-split">
                    {/* PDF 阅读区：真实实现为 Chrome/Preview 风格从上到下连续多页滚动，右上胶囊同步当前页并支持快跳 */}
                    <div
                      className="vrw-doc-stage"
                      onScroll={(event) => {
                        const host = event.currentTarget
                        const mid = host.scrollTop + host.clientHeight * 0.35
                        let current = 1
                        pageRefs.current.forEach((node, idx) => {
                          if (node && node.offsetTop <= mid) current = idx + 1
                        })
                        if (current !== pageNum) setPageNum(current)
                        if (variant === "refined") showHudBriefly()
                      }}
                    >
                      {/* baseline 保留常驻右上角悬浮翻页胶囊；refined 平时隐藏，仅滚动瞬间浮出纯页码并 1s 后淡出 */}
                      {variant === "baseline" ? (
                        <div className="vrw-pager">
                          <button
                            type="button"
                            className="vrw-win-btn"
                            style={{ width: 22, height: 22, borderRadius: 9999, color: "inherit" }}
                            disabled={pageNum <= 1}
                            onClick={() => jumpToPage(pageNum - 1)}
                          >
                            <IconChevronLeft size={13} />
                          </button>
                          <span style={{ padding: "0 6px" }}>{pageNum} / 3</span>
                          <button
                            type="button"
                            className="vrw-win-btn"
                            style={{ width: 22, height: 22, borderRadius: 9999, color: "inherit" }}
                            disabled={pageNum >= 3}
                            onClick={() => jumpToPage(pageNum + 1)}
                          >
                            <IconChevronRight size={13} />
                          </button>
                        </div>
                      ) : (
                        <div className={`vrw-page-hud ${hudVisible ? "is-visible" : ""}`} aria-hidden={!hudVisible}>
                          {pageNum} / 3
                        </div>
                      )}

                      <article
                        ref={(el) => { pageRefs.current[0] = el }}
                        className="vrw-doc-paper"
                      >
                        <div className="vrw-paper-tag">INDUSTRY RESEARCH · Q3 2026</div>
                        <h2 className="vrw-paper-h1">先进制造龙头三季报综述：盈利韧性与估值分位拆解</h2>
                        <div className="vrw-paper-meta">发布日期：2026-10-28 · 样本覆盖：42 家细分龙头 · 第 1 页</div>
                        <p className="vrw-paper-p">
                          2026 年前三季度，光通信、动力电池与工控自动化三大方向持续领跑制造业资本开支周期。头部企业毛利率较上半年回升 1.4 个百分点，
                          海外订单占比提升有效对冲了国内价格竞争压力。
                        </p>
                        <div className="vrw-paper-metrics">
                          <div className="vrw-paper-kpi">
                            <div className="vrw-paper-kpi-label">样本营收同比中位数</div>
                            <div className="vrw-paper-kpi-val">+16.4%</div>
                          </div>
                          <div className="vrw-paper-kpi">
                            <div className="vrw-paper-kpi-label">归母净利同比中位数</div>
                            <div className="vrw-paper-kpi-val">+22.8%</div>
                          </div>
                          <div className="vrw-paper-kpi">
                            <div className="vrw-paper-kpi-label">PE (TTM) 历史分位</div>
                            <div className="vrw-paper-kpi-val">34.2%</div>
                          </div>
                        </div>
                        <p className="vrw-paper-p">
                          从估值与盈利增速匹配度看，剔除极端值后板块平均 PEG 回落至 0.94，处于近三年 30% 分位以下。建议优先跟踪经营性现金流连续四个季度转正、
                          且研发费用率保持在 8% 以上的龙头标的。
                        </p>
                      </article>

                      <article
                        ref={(el) => { pageRefs.current[1] = el }}
                        className="vrw-doc-paper"
                      >
                        <div className="vrw-paper-tag">SECTION 02 · SUBSECTOR BREAKDOWN</div>
                        <h2 className="vrw-paper-h1" style={{ fontSize: 16 }}>核心细分行业盈利与订单能见度对比</h2>
                        <div className="vrw-paper-meta">盈利预测口径：一致预期均值 · 第 2 页</div>
                        <p className="vrw-paper-p">
                          1. 光通信板块：800G / 1.6T 高速光模块交付节奏快于年初指引，头部厂商三季度单季净利润同比增速均超过 60%，存货周转天数环比改善。
                        </p>
                        <p className="vrw-paper-p">
                          2. 动力与储能电池：海外大储项目放量叠加碳酸锂成本企稳，龙头单位 Wh 净利维持高位，资本开支进入自由现金流收获期。
                        </p>
                        <p className="vrw-paper-p">
                          3. 工控与自动化：国内通用制造需求温和复苏，伺服与 PLC 国产替代率稳步抬升，出海欧洲与东南亚市场成为增量主引擎。
                        </p>
                      </article>

                      <article
                        ref={(el) => { pageRefs.current[2] = el }}
                        className="vrw-doc-paper"
                      >
                        <div className="vrw-paper-tag">SECTION 03 · RISK &amp; METHODOLOGY</div>
                        <h2 className="vrw-paper-h1" style={{ fontSize: 16 }}>筛选口径说明与风险提示</h2>
                        <div className="vrw-paper-meta">附表与参数约定 · 第 3 页</div>
                        <p className="vrw-paper-p">
                          本报告量化筛选脚本在计算 PEG 指标时对归母净利增速设置 0.1% 下限保护，防止微利或亏损标的导致估值倍数失真。
                        </p>
                        <p className="vrw-paper-p">
                          风险提示：海外关税政策变化、原材料价格大幅波动及下游资本开支不及预期，均可能影响一致预期兑现节奏。
                        </p>
                      </article>
                    </div>

                    {treeOpen && (
                      <aside className="vrw-tree-pane" aria-label="工作区文件树">
                        <div style={{ fontSize: 11.5, color: "var(--vrw-muted)", padding: "2px 8px 6px", fontWeight: 500 }}>
                          quant-research
                        </div>
                        <div className="vrw-tree-row"><IconFolder size={14} /><span>scripts</span></div>
                        <div className="vrw-tree-row" style={{ paddingLeft: 22 }}><IconFileCode size={14} /><span>valuation_screen.py</span></div>
                        <div className="vrw-tree-row"><IconFolder size={14} /><span>reports</span></div>
                        <div className="vrw-tree-row is-active" style={{ paddingLeft: 22 }}><IconFileText size={14} /><span>2026Q3_先进制造研报.pdf</span></div>
                        <div className="vrw-tree-row" style={{ paddingLeft: 22 }}><IconFileSpreadsheet size={14} /><span>Q3_龙头估值对比.xlsx</span></div>
                      </aside>
                    )}
                  </div>
                </>
              )}

              {scene === "browser" && (
                <>
                  <header className="vrw-subbar">
                    <button type="button" className="vrw-win-btn" disabled aria-label="后退"><IconArrowLeft size={15} /></button>
                    <button type="button" className="vrw-win-btn" disabled aria-label="前进"><IconArrowRight size={15} /></button>
                    <button type="button" className="vrw-win-btn" aria-label="刷新"><IconRefresh size={14} /></button>
                    <button type="button" className="vrw-win-btn" aria-label="页内查找"><IconSearch size={14} /></button>

                    <div className="vrw-addr-wrap">
                      <input
                        type="text"
                        className="vrw-addr-input"
                        readOnly
                        value={browserMode === "newtab" ? "" : "cninfo.com.cn/new/disclosure/detail?stock=300308"}
                        placeholder="搜索或输入网址"
                        onFocus={() => setAddrFocused(true)}
                        onBlur={() => setAddrFocused(false)}
                      />
                      {addrFocused && (
                        <div className="vrw-omnibox" role="listbox">
                          <div className="vrw-omni-row is-hi" onMouseDown={() => setBrowserMode("article")}>
                            <IconGlobe size={14} style={{ color: "var(--vrw-muted)" }} />
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div>巨潮资讯 · 中际旭创 2026 年第三季度报告</div>
                              <div style={{ fontSize: 11, color: "var(--vrw-muted)" }}>cninfo.com.cn/new/disclosure/detail?stock=300308</div>
                            </div>
                          </div>
                          <div className="vrw-omni-row" onMouseDown={() => setBrowserMode("newtab")}>
                            <IconHistory size={14} style={{ color: "var(--vrw-muted)" }} />
                            <span>先进制造 Q3 业绩预告汇总</span>
                          </div>
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      className="vrw-win-btn"
                      aria-label="切换新标签页与网页预览"
                      onClick={() => setBrowserMode((m) => (m === "newtab" ? "article" : "newtab"))}
                    >
                      <IconExternalLink size={14} />
                    </button>
                  </header>

                  {browserMode === "newtab" ? (
                    <div className="vrw-newtab">
                      <div style={{ textAlign: "center" }}>
                        <div style={{ fontSize: 17, fontWeight: 600 }}>内置浏览器</div>
                        <div style={{ marginTop: 4, fontSize: 12.5, color: "var(--vrw-muted)" }}>
                          输入网址查阅研报与公告，或点击下方工作区工具（也可点击地址栏体验联想浮层）
                        </div>
                      </div>

                      <div className="vrw-tool-grid">
                        <button type="button" className="vrw-tool-tile" onClick={() => setBrowserMode("article")}>
                          <IconGlobe size={16} style={{ color: "var(--vrw-muted)" }} />
                          <span>打开研报公告示例</span>
                        </button>
                        <button type="button" className="vrw-tool-tile" onClick={() => onSelectScene?.("review")}>
                          <IconGitCompare size={16} style={{ color: "var(--vrw-muted)" }} />
                          <span>代码审阅</span>
                          <span className="vrw-kbd">⌘⇧R</span>
                        </button>
                        <button type="button" className="vrw-tool-tile" onClick={() => onSelectScene?.("document-file")}>
                          <IconFileText size={16} style={{ color: "var(--vrw-muted)" }} />
                          <span>文件与文档</span>
                          <span className="vrw-kbd">⌘O</span>
                        </button>
                        <button type="button" className="vrw-tool-tile">
                          <IconMessages size={16} style={{ color: "var(--vrw-muted)" }} />
                          <span>新建侧边对话</span>
                        </button>
                      </div>

                      <div className="vrw-services-box">
                        <div style={{ textAlign: "center", fontSize: 11.5, color: "var(--vrw-muted)", fontWeight: 500 }}>
                          本机运行中的服务 · 2
                        </div>
                        <div className="vrw-services-list">
                          <div className="vrw-service-row">
                            <span>localhost:8501</span>
                            <span style={{ color: "var(--vrw-muted)" }}>streamlit · 因子看板</span>
                          </div>
                          <div className="vrw-service-row">
                            <span>localhost:6107</span>
                            <span style={{ color: "var(--vrw-muted)" }}>vite · design-system</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="vrw-web-article">
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                        <span style={{ fontSize: 11.5, color: "var(--vrw-muted)" }}>公告原文 · 300308.SZ</span>
                        <button
                          type="button"
                          className="vrw-scope-btn"
                          style={{ fontSize: 11.5, color: "var(--vrw-muted)" }}
                          onClick={() => setBrowserMode("newtab")}
                        >
                          返回新标签页
                        </button>
                      </div>
                      <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>2026 年第三季度报告摘要</h3>
                      <p style={{ margin: 0, fontSize: 13, lineHeight: 1.7, color: "var(--vrw-muted)" }}>
                        报告期内，受益于高速光模块需求持续放量，公司前三季度实现营业收入同比 +62.4%，归属于上市公司股东的净利润同比 +78.9%，
                        经营活动产生的现金流量净额保持稳健增长。
                      </p>
                    </div>
                  )}
                </>
              )}

              {scene === "review" && (
                <>
                  <header className="vrw-subbar">
                    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                      <button type="button" className="vrw-scope-btn">
                        <span>已暂存</span>
                        <span className="vrw-count-pill">3</span>
                        <IconChevronDown size={13} style={{ color: "var(--vrw-muted)" }} />
                      </button>
                      <span style={{ fontSize: 11.5, fontVariantNumeric: "tabular-nums", color: "var(--vrw-success)" }}>+142</span>
                      <span style={{ fontSize: 11.5, fontVariantNumeric: "tabular-nums", color: "var(--vrw-destructive)" }}>−28</span>
                    </div>
                    <div className="vrw-subbar-actions">
                      <button type="button" className="vrw-win-btn" aria-label="刷新"><IconRefresh size={14} /></button>
                      <button
                        type="button"
                        className="vrw-win-btn"
                        aria-pressed={reviewTreeOpen}
                        aria-label="切换变更文件树"
                        onClick={() => setReviewTreeOpen((v) => !v)}
                      >
                        <IconSubtask size={15} stroke={1.7} />
                      </button>
                      <button type="button" className="vrw-win-btn" aria-label="视图选项"><IconDots size={14} /></button>
                    </div>
                  </header>

                  <div className="vrw-file-split">
                    <div style={{ display: "flex", flexDirection: "column", flex: 1, minWidth: 0, minHeight: 0 }}>
                      <div className="vrw-review-scroll">
                        <div className="vrw-review-group-head">
                          <span>已暂存更改 · 3</span>
                          <span style={{ fontWeight: 400 }}>全部取消暂存</span>
                        </div>

                        <button
                          type="button"
                          className="vrw-review-file-head"
                          onClick={() => {
                            setReviewSelected("scripts/valuation_screen.py")
                            setDiffOpen((s) => ({ ...s, f1: !s.f1 }))
                          }}
                        >
                          <IconChevronRight
                            size={13}
                            style={{ color: "var(--vrw-muted)", transform: diffOpen.f1 ? "rotate(90deg)" : "none" }}
                          />
                          <IconFileCode size={14} style={{ color: "var(--vrw-muted)" }} />
                          <span style={{ fontFamily: "ui-monospace, monospace", fontSize: 12, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>scripts/valuation_screen.py</span>
                          <span style={{ fontSize: 11.5, fontVariantNumeric: "tabular-nums", color: "var(--vrw-success)" }}>+86</span>
                          <span style={{ fontSize: 11.5, fontVariantNumeric: "tabular-nums", color: "var(--vrw-destructive)" }}>−12</span>
                        </button>

                        {diffOpen.f1 && (
                          <div className="vrw-diff-code">
                            {DIFF_LINES.map((line, idx) => (
                              <div
                                key={idx}
                                className={`vrw-diff-line ${line.kind === "add" ? "is-add" : line.kind === "del" ? "is-del" : ""}`}
                              >
                                <span className="vrw-diff-ln">{line.ln}</span>
                                <span className="vrw-diff-sign">{line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}</span>
                                <span>{line.code}</span>
                              </div>
                            ))}
                          </div>
                        )}

                        <button
                          type="button"
                          className="vrw-review-file-head"
                          onClick={() => {
                            setReviewSelected("reports/q3_sector_compare.md")
                            setDiffOpen((s) => ({ ...s, f2: !s.f2 }))
                          }}
                        >
                          <IconChevronRight
                            size={13}
                            style={{ color: "var(--vrw-muted)", transform: diffOpen.f2 ? "rotate(90deg)" : "none" }}
                          />
                          <IconFileText size={14} style={{ color: "var(--vrw-muted)" }} />
                          <span style={{ fontFamily: "ui-monospace, monospace", fontSize: 12, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>reports/q3_sector_compare.md</span>
                          <span style={{ fontSize: 11.5, fontVariantNumeric: "tabular-nums", color: "var(--vrw-success)" }}>+48</span>
                          <span style={{ fontSize: 11.5, fontVariantNumeric: "tabular-nums", color: "var(--vrw-destructive)" }}>−9</span>
                        </button>

                        <button
                          type="button"
                          className="vrw-review-file-head"
                          onClick={() => setReviewSelected("config/watchlist_factors.json")}
                        >
                          <IconChevronRight size={13} style={{ color: "var(--vrw-muted)" }} />
                          <IconFileCode size={14} style={{ color: "var(--vrw-muted)" }} />
                          <span style={{ fontFamily: "ui-monospace, monospace", fontSize: 12, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>config/watchlist_factors.json</span>
                          <span style={{ fontSize: 11.5, fontVariantNumeric: "tabular-nums", color: "var(--vrw-success)" }}>+8</span>
                          <span style={{ fontSize: 11.5, fontVariantNumeric: "tabular-nums", color: "var(--vrw-destructive)" }}>−7</span>
                        </button>
                      </div>

                      <footer className="vrw-review-footer">
                        <textarea
                          className="vrw-commit-box"
                          value={commitMsg}
                          onChange={(e) => setCommitMsg(e.target.value)}
                          placeholder="输入提交说明（⌘Enter 提交）…"
                        />
                        <button type="button" className="vrw-commit-btn">
                          <IconGitCommit size={15} />
                          <span>提交 3 个文件</span>
                        </button>
                      </footer>
                    </div>

                    {/* 审阅面板内嵌过滤文件树（ReviewTree）：仅显示变更文件与祖先目录 */}
                    {reviewTreeOpen && (
                      <aside className="vrw-tree-pane vrw-review-tree" aria-label="审阅变更文件树">
                        <div className="vrw-tree-row">
                          <IconFolder size={14} />
                          <span>scripts</span>
                          <span className="vrw-dir-dot" />
                        </div>
                        <button
                          type="button"
                          className={`vrw-tree-row ${reviewSelected === "scripts/valuation_screen.py" ? "is-active" : ""}`}
                          style={{ paddingLeft: 20 }}
                          onClick={() => {
                            setReviewSelected("scripts/valuation_screen.py")
                            setDiffOpen((s) => ({ ...s, f1: true }))
                          }}
                        >
                          <IconFileCode size={14} />
                          <span>valuation_screen.py</span>
                          <span className="vrw-status-code is-m">M</span>
                        </button>
                        <div className="vrw-tree-row">
                          <IconFolder size={14} />
                          <span>reports</span>
                          <span className="vrw-dir-dot" />
                        </div>
                        <button
                          type="button"
                          className={`vrw-tree-row ${reviewSelected === "reports/q3_sector_compare.md" ? "is-active" : ""}`}
                          style={{ paddingLeft: 20 }}
                          onClick={() => setReviewSelected("reports/q3_sector_compare.md")}
                        >
                          <IconFileText size={14} />
                          <span>q3_sector_compare.md</span>
                          <span className="vrw-status-code is-a">A</span>
                        </button>
                        <div className="vrw-tree-row">
                          <IconFolder size={14} />
                          <span>config</span>
                          <span className="vrw-dir-dot" />
                        </div>
                        <button
                          type="button"
                          className={`vrw-tree-row ${reviewSelected === "config/watchlist_factors.json" ? "is-active" : ""}`}
                          style={{ paddingLeft: 20 }}
                          onClick={() => setReviewSelected("config/watchlist_factors.json")}
                        >
                          <IconFileCode size={14} />
                          <span>watchlist_factors.json</span>
                          <span className="vrw-status-code is-m">M</span>
                        </button>
                      </aside>
                    )}
                  </div>
                </>
              )}
            </section>
          </div>
        </div>
      </div>
    </div>
  )
}
