import { useState } from "react"
import {
  IconArrowLeft,
  IconArrowRight,
  IconArrowUp,
  IconChartLine,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconClock,
  IconCopy,
  IconDatabase,
  IconDevices,
  IconDots,
  IconDownload,
  IconEdit,
  IconFileDiff,
  IconFileSpreadsheet,
  IconFileText,
  IconFolder,
  IconFolderOpen,
  IconGitBranch,
  IconGitCompare,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarRight,
  IconListDetails,
  IconMessageQuestion,
  IconPencil,
  IconPlus,
  IconPuzzle,
  IconRobotFace,
  IconSettings,
  IconShieldCheck,
  IconShieldQuestion,
  IconSparkles,
  IconTerminal,
  IconTerminal2,
} from "@tabler/icons-react"
import type { ChatStreamSceneId, ChatStreamVariant } from "./types"
import "./chat-stream.css"

const FINANCIAL_ROWS = [
  { name: "宁德时代", code: "300750.SZ", pe: "18.4x", revYoy: "+14.8%", netYoy: "+21.3%", chg: "+3.42%", up: true },
  { name: "迈瑞医疗", code: "300760.SZ", pe: "24.6x", revYoy: "+9.2%", netYoy: "+11.6%", chg: "+1.18%", up: true },
  { name: "汇川技术", code: "300124.SZ", pe: "29.1x", revYoy: "+18.5%", netYoy: "+15.2%", chg: "-0.84%", up: false },
  { name: "中际旭创", code: "300308.SZ", pe: "22.9x", revYoy: "+62.4%", netYoy: "+78.9%", chg: "+5.06%", up: true },
]

const CHANGED_FILES = [
  { path: "scripts/valuation_screen.py", added: 86, removed: 12 },
  { path: "reports/q3_sector_compare.md", added: 48, removed: 9 },
  { path: "config/watchlist_factors.json", added: 8, removed: 7 },
]

const QUESTIONS = [
  {
    id: "q1",
    header: "估值口径",
    question: "生成季度对比底稿时，优先采用哪套盈利预测口径？",
    options: [
      { label: "Wind 一致预期（推荐）", desc: "取近 90 日覆盖机构均值，适合横向估值分位对比" },
      { label: "TTM 滚动实际财务数据", desc: "严格基于已披露财报计算，不含卖方预测假设" },
      { label: "两套口径并列输出", desc: "表格同时保留 PE(TTM) 与 PE(FY1)，并标出预期差" },
    ],
  },
  {
    id: "q2",
    header: "导出格式",
    question: "需要同步产出哪些可交付文件？",
    options: [
      { label: "Excel 模型底稿 + Markdown 简报", desc: "保留动态公式与核心结论摘要，便于复核" },
      { label: "仅生成对话内结论表格", desc: "不写入本地工作区文件" },
    ],
  },
]

export function ChatStreamMockWindow({
  variant,
  scene,
}: {
  variant: ChatStreamVariant
  scene: ChatStreamSceneId
}) {
  const [summaryOpen, setSummaryOpen] = useState(true)
  const [trajOpen, setTrajOpen] = useState(true)
  const [cmdOpen, setCmdOpen] = useState(true)
  const [diffExpanded, setDiffExpanded] = useState(true)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [splitMenuOpen, setSplitMenuOpen] = useState(false)
  const [approvalDecision, setApprovalDecision] = useState<string | null>(null)

  const [qStep, setQStep] = useState(0)
  const [selectedOpts, setSelectedOpts] = useState<Record<string, string>>({
    q1: QUESTIONS[0].options[0].label,
    q2: QUESTIONS[1].options[0].label,
  })
  const [manualDraft, setManualDraft] = useState("")
  const [manualFocused, setManualFocused] = useState(false)

  const showSummary = scene === "report-data" && summaryOpen
  const activeQuestion = QUESTIONS[qStep]

  function triggerCopy(key: string) {
    setCopiedKey(key)
    window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1400)
  }

  const threadTitle =
    scene === "report-data"
      ? "先进制造龙头 Q3 估值与盈利增速拆解"
      : scene === "approval"
        ? "批量回测脚本执行与研报导出"
        : "制定三季报筛选模板与导出口径"

  return (
    <div className="vcs-root" data-variant={variant}>
      <div className="vcs-window">
        {/* 全宽顶栏（03 定稿） */}
        <header className="vcs-titlebar">
          <div className="vcs-traffic" aria-hidden="true">
            <span className="vcs-dot is-red" />
            <span className="vcs-dot is-yellow" />
            <span className="vcs-dot is-green" />
          </div>
          <div className="vcs-win-nav">
            <button type="button" className="vcs-win-btn" aria-label="收起侧栏">
              <IconLayoutSidebarLeftCollapse size={17} stroke={1.7} />
            </button>
            <button type="button" className="vcs-win-btn" aria-label="后退">
              <IconArrowLeft size={16} stroke={1.7} />
            </button>
            <button type="button" className="vcs-win-btn" aria-label="前进">
              <IconArrowRight size={16} stroke={1.7} />
            </button>
          </div>
          <div className="vcs-toolbar-slot">
            <span className="vcs-thread-title">{threadTitle}</span>
            <span className="vcs-thread-project">quant-research</span>
            <div className="vcs-toolbar-actions">
              {scene === "report-data" && (
                <button
                  type="button"
                  className="vcs-win-btn"
                  aria-label="切换对话摘要"
                  aria-pressed={summaryOpen}
                  onClick={() => setSummaryOpen((v) => !v)}
                >
                  <IconListDetails size={16} stroke={1.7} />
                </button>
              )}
              <button type="button" className="vcs-win-btn" aria-label="展开右栏">
                <IconLayoutSidebarRight size={16} stroke={1.7} />
              </button>
            </div>
          </div>
        </header>

        <div className="vcs-body">
          {/* 左侧单栏（03 已定稿外壳上下文） */}
          <aside className="vcs-sidebar" aria-label="侧栏导航">
            <div className="vcs-nav-list">
              <div className="vcs-nav-row"><IconEdit size={16} stroke={1.7} /><span>新对话</span></div>
              <div className="vcs-nav-row"><IconPuzzle size={16} stroke={1.7} /><span>插件</span></div>
              <div className="vcs-nav-row"><IconClock size={16} stroke={1.7} /><span>定时任务</span></div>
              <div className="vcs-nav-row"><IconChartLine size={16} stroke={1.7} /><span>自选</span></div>
              <div className="vcs-nav-row"><IconDots size={16} stroke={1.7} /><span>更多</span></div>
            </div>
            <div className="vcs-sec-head">quant-research</div>
            <div className="vcs-session-list">
              <div className="vcs-session-row is-active"><span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{threadTitle}</span></div>
              <div className="vcs-session-row"><span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>半导体设备景气度追踪</span></div>
              <div className="vcs-session-row"><span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>红利低波组合月度再平衡</span></div>
              <div className="vcs-session-row"><span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>港股互联网回购节奏梳理</span></div>
            </div>
            <div className="vcs-sidebar-footer">
              <div className="vcs-account">
                <span className="vcs-avatar">林</span>
                <span>林舟</span>
              </div>
              <div style={{ display: "flex", gap: 4 }}>
                <span className="vcs-win-btn"><IconDevices size={16} stroke={1.7} /></span>
                <span className="vcs-win-btn"><IconSettings size={16} stroke={1.7} /></span>
              </div>
            </div>
          </aside>

          {/* 主对话独立四圆角画布 */}
          <main className="vcs-canvas">
            {/* 右上摘要浮卡 */}
            {showSummary && (
              <aside className="vcs-summary" aria-label="对话摘要">
                <section className="vcs-summary-sec">
                  <div className="vcs-summary-sec-head">
                    <span>quant-research</span>
                  </div>
                  <button type="button" className="vcs-summary-row">
                    <IconGitCompare size={15} stroke={1.7} style={{ color: "var(--vcs-muted)" }} />
                    <span>变更</span>
                    <span className="vcs-summary-meta">3 个文件</span>
                  </button>
                  <button type="button" className="vcs-summary-row">
                    <IconFolder size={15} stroke={1.7} style={{ color: "var(--vcs-muted)" }} />
                    <span>文件</span>
                  </button>
                </section>
                <section className="vcs-summary-sec">
                  <div className="vcs-summary-sec-head">
                    <span>子 Agent</span>
                    <span className="vcs-summary-meta">1</span>
                  </div>
                  <button type="button" className="vcs-summary-row">
                    <IconRobotFace size={15} stroke={1.7} style={{ color: "var(--vcs-muted)" }} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>财报口径核验</span>
                    <span className="vcs-summary-meta">已完成</span>
                  </button>
                </section>
                <section className="vcs-summary-sec">
                  <div className="vcs-summary-sec-head">
                    <span>产出</span>
                    <span className="vcs-summary-meta">2</span>
                  </div>
                  <button type="button" className="vcs-summary-row">
                    <IconFileSpreadsheet size={15} stroke={1.7} style={{ color: "var(--vcs-muted)" }} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>Q3_龙头估值对比.xlsx</span>
                  </button>
                  <button type="button" className="vcs-summary-row">
                    <IconFileText size={15} stroke={1.7} style={{ color: "var(--vcs-muted)" }} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>q3_sector_compare.md</span>
                  </button>
                </section>
              </aside>
            )}

            {/* 消息滚动流 */}
            <div className={`vcs-scroll ${showSummary ? "has-summary" : ""}`}>
              <div className="vcs-column">
                {scene === "report-data" && (
                  <>
                    {/* 用户气泡 */}
                    <div className="vcs-user-row">
                      <div className="vcs-user-bubble">
                        调用 <span className="vcs-mention-chip">@市场数据</span> 拉取这四家先进制造龙头的最新估值与 Q3 增速，按{" "}
                        <span className="vcs-mention-chip">
                          <IconSparkles size={11} />
                          研报拆解
                        </span>{" "}
                        模板整理成对比表并生成筛选脚本。
                      </div>
                    </div>

                    {/* 助手消息 */}
                    <article className="vcs-assistant">
                      <button
                        type="button"
                        className="vcs-turn-head"
                        aria-expanded={trajOpen}
                        onClick={() => setTrajOpen((v) => !v)}
                      >
                        <span>已处理 14 秒</span>
                        <IconChevronRight
                          size={14}
                          style={{ transform: trajOpen ? "rotate(90deg)" : "none", transition: "transform 140ms ease" }}
                        />
                      </button>

                      {trajOpen && (
                        <div className="vcs-traj-list">
                          <div className="vcs-traj-row" style={{ cursor: "default" }}>
                            <IconDatabase size={14} stroke={1.7} />
                            <span>查询市场数据 · A 股财务与估值快照（4 只标的）</span>
                          </div>
                          <div>
                            <button
                              type="button"
                              className="vcs-traj-row"
                              aria-expanded={cmdOpen}
                              onClick={() => setCmdOpen((v) => !v)}
                            >
                              <IconTerminal2 size={14} stroke={1.7} />
                              <span>运行了</span>
                              <span style={{ fontFamily: "ui-monospace, monospace", fontSize: 12 }}>
                                python3 scripts/valuation_screen.py --quarter 2026Q3
                              </span>
                              <IconChevronRight
                                size={13}
                                style={{ transform: cmdOpen ? "rotate(90deg)" : "none" }}
                              />
                            </button>
                            {cmdOpen && (
                              <div className="vcs-traj-detail" style={{ marginTop: 6 }}>
                                <div className="vcs-cmd-card">
                                  <div className="vcs-cmd-head">
                                    <div className="vcs-cmd-meta">
                                      <IconTerminal size={12} />
                                      <span>zsh</span>
                                      <span>1.2s</span>
                                    </div>
                                    <button
                                      type="button"
                                      className="vcs-mini-copy"
                                      onClick={() => triggerCopy("cmd")}
                                    >
                                      {copiedKey === "cmd" ? <IconCheck size={12} /> : <IconCopy size={12} />}
                                      <span>{copiedKey === "cmd" ? "已复制" : "复制命令"}</span>
                                    </button>
                                  </div>
                                  <div className="vcs-cmd-body">
                                    <div className="vcs-cmd-prompt">
                                      <span className="vcs-cmd-dollar">$</span>
                                      <span>python3 scripts/valuation_screen.py --quarter 2026Q3</span>
                                    </div>
                                    <div className="vcs-cmd-out">
                                      Loaded 4 tickers · exported Q3_龙头估值对比.xlsx (18.4 KB)
                                    </div>
                                  </div>
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
                      )}

                      <hr className="vcs-turn-divider" />

                      {/* 正文 + Markdown 表格 + 代码块 */}
                      <div className="vcs-prose">
                        <p>
                          已完成 4 家核心标的的 Q3 财报与当日估值快照比对。整体看，光模块与动力电池龙头盈利增速显著跑赢估值扩张，
                          <span className="vcs-inline-code">PEG &lt; 1.0</span> 区间仍有较强性价比：
                        </p>

                        {/* 表格卡片 */}
                        <div className="vcs-table-card">
                          <div className="vcs-table-head">
                            <span className="vcs-block-label">表格</span>
                            <div className="vcs-table-actions">
                              <button
                                type="button"
                                className="vcs-mini-copy"
                                onClick={() => triggerCopy("table")}
                              >
                                {copiedKey === "table" ? <IconCheck size={12} /> : <IconCopy size={12} />}
                                <span>{copiedKey === "table" ? "已复制" : "复制"}</span>
                              </button>
                              <button type="button" className="vcs-icon-btn" aria-label="导出 CSV" style={{ width: 22, height: 22 }}>
                                <IconDownload size={13} />
                              </button>
                            </div>
                          </div>
                          <div className="vcs-table-wrap">
                            <table className="vcs-table">
                              <thead>
                                <tr>
                                  <th>标的</th>
                                  <th>代码</th>
                                  <th className="is-num">PE (TTM)</th>
                                  <th className="is-num">营收同比</th>
                                  <th className="is-num">归母净利同比</th>
                                  <th className="is-num">当日涨跌</th>
                                </tr>
                              </thead>
                              <tbody>
                                {FINANCIAL_ROWS.map((row) => (
                                  <tr key={row.code}>
                                    <td style={{ fontWeight: 500 }}>{row.name}</td>
                                    <td style={{ color: "var(--vcs-muted)", fontFamily: "ui-monospace, monospace", fontSize: 11.5 }}>{row.code}</td>
                                    <td className="is-num">{row.pe}</td>
                                    <td className="is-num">{row.revYoy}</td>
                                    <td className="is-num">{row.netYoy}</td>
                                    <td className={`is-num ${row.up ? "vcs-up" : "vcs-down"}`}>{row.chg}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>

                        {/* 代码块卡片 */}
                        <div className="vcs-code-card">
                          <div className="vcs-code-head">
                            <span className="vcs-code-lang">python</span>
                            <button
                              type="button"
                              className="vcs-mini-copy"
                              onClick={() => triggerCopy("code")}
                            >
                              {copiedKey === "code" ? <IconCheck size={12} /> : <IconCopy size={12} />}
                              <span>{copiedKey === "code" ? "已复制" : "复制"}</span>
                            </button>
                          </div>
                          <pre className="vcs-code-pre">
                            <code>
                              <span className="vcs-cm"># 按 PEG &lt; 1.2 且净利同比 &gt; 15% 筛选高景气标的</span>
                              {"\n"}
                              <span className="vcs-kw">def</span> <span className="vcs-fn">screen_leaders</span>(df):
                              {"\n"}    df[<span className="vcs-str">"peg"</span>] = df[<span className="vcs-str">"pe_ttm"</span>] / df[<span className="vcs-str">"net_profit_yoy"</span>]
                              {"\n"}    <span className="vcs-kw">return</span> df.query(<span className="vcs-str">"peg &lt; 1.2 and net_profit_yoy &gt; 15"</span>).sort_values(<span className="vcs-str">"peg"</span>)
                            </code>
                          </pre>
                        </div>
                      </div>

                      {/* 产物卡 */}
                      <section className="vcs-output-card">
                        <div className="vcs-output-row">
                          <div className="vcs-output-icon is-artifact">
                            <IconFileSpreadsheet size={18} stroke={1.75} />
                          </div>
                          <div className="vcs-output-copy">
                            <div className="vcs-output-title">Q3_龙头估值对比.xlsx</div>
                            <div className="vcs-output-sub">Excel 表格 · 18.4 KB</div>
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                            <button type="button" className="vcs-icon-btn" aria-label="在访达中显示">
                              <IconFolderOpen size={15} stroke={1.7} />
                            </button>
                            <button type="button" className="vcs-btn">打开</button>
                          </div>
                        </div>
                      </section>

                      {/* 本轮改动卡 */}
                      <section className="vcs-output-card">
                        <div className="vcs-output-row">
                          <div className="vcs-output-icon is-diff">
                            <IconFileDiff size={17} stroke={1.75} />
                          </div>
                          <div className="vcs-output-copy">
                            <div className="vcs-output-title">已修改 3 个文件</div>
                            <div className="vcs-output-sub">
                              <span className="vcs-add">+142</span>
                              <span className="vcs-del" style={{ marginLeft: 8 }}>−28</span>
                            </div>
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                            <button
                              type="button"
                              className="vcs-icon-btn"
                              aria-label="展开或收起文件列表"
                              onClick={() => setDiffExpanded((v) => !v)}
                            >
                              <IconChevronDown
                                size={15}
                                style={{ transform: diffExpanded ? "rotate(180deg)" : "none" }}
                              />
                            </button>
                            <button type="button" className="vcs-btn">审核</button>
                          </div>
                        </div>
                        {diffExpanded && (
                          <div className="vcs-diff-list">
                            {CHANGED_FILES.map((file) => (
                              <div key={file.path} className="vcs-diff-item">
                                <span className="vcs-diff-path">{file.path}</span>
                                <span className="vcs-diff-stat">
                                  <span className="vcs-add">+{file.added}</span>
                                  <span className="vcs-del">−{file.removed}</span>
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </section>

                      {/* 消息底栏 */}
                      <div className="vcs-msg-actions">
                        <button type="button" className="vcs-icon-btn" style={{ width: 22, height: 22 }} aria-label="复制">
                          <IconCopy size={13} />
                        </button>
                        <button type="button" className="vcs-icon-btn" style={{ width: 22, height: 22 }} aria-label="分叉">
                          <IconGitBranch size={13} />
                        </button>
                        <span>17:48</span>
                      </div>
                    </article>
                  </>
                )}

                {scene === "approval" && (
                  <>
                    <div className="vcs-user-row">
                      <div className="vcs-user-bubble">
                        把筛选脚本跑一遍回归测试，通过后把结论汇总成一份简报卡片发给我。
                      </div>
                    </div>

                    <article className="vcs-assistant">
                      {/* 行内报告卡（重点对比 p-6 阴影卡 vs 14px 清晰分节卡） */}
                      <section className="vcs-report-card">
                        <header className="vcs-report-head">
                          <span className="vcs-report-title">2026 Q3 先进制造龙头筛选简报</span>
                          <div style={{ display: "flex", gap: 4 }}>
                            <button type="button" className="vcs-icon-btn" aria-label="复制报告">
                              <IconCopy size={14} />
                            </button>
                            <button type="button" className="vcs-icon-btn" aria-label="导出报告">
                              <IconDownload size={14} />
                            </button>
                          </div>
                        </header>
                        <div className="vcs-report-body">
                          <p style={{ margin: "0 0 8px" }}>
                            本轮共筛查 42 只细分行业龙头，满足「PE(TTM) &lt; 30x 且单季归母净利增速 &gt; 15%」条件的标的共 9 只，
                            较上季度增加 2 只，盈利上修主要集中在光通信与储能逆变器环节。
                          </p>
                          <p style={{ margin: 0, color: "var(--vcs-muted)", fontSize: 12.5 }}>
                            下一步需要执行本地测试套件校验 Excel 导出格式，请确认下方终端命令审批。
                          </p>
                        </div>
                      </section>

                      {approvalDecision && (
                        <div style={{ fontSize: 12.5, color: "var(--vcs-muted)", display: "flex", alignItems: "center", gap: 6 }}>
                          <IconCheck size={14} style={{ color: "var(--vcs-success)" }} />
                          <span>已选择「{approvalDecision}」· </span>
                          <button
                            type="button"
                            className="vcs-mini-copy"
                            style={{ textDecoration: "underline" }}
                            onClick={() => setApprovalDecision(null)}
                          >
                            重新预览审批卡
                          </button>
                        </div>
                      )}
                    </article>
                  </>
                )}

                {scene === "question" && (
                  <>
                    <div className="vcs-user-row">
                      <div className="vcs-user-bubble">
                        帮我搭一套常规的三季报横向对比工作流，以后每次财报季直接复跑。
                      </div>
                    </div>
                    <article className="vcs-assistant">
                      <div className="vcs-prose">
                        <p>
                          好的，在生成模板脚本与默认报表前，有两个口径先跟你确认一下，定好后会写进工作区配置
                          <span className="vcs-inline-code">config/watchlist_factors.json</span> 方便后续一键复跑。
                        </p>
                      </div>
                    </article>
                  </>
                )}
              </div>
            </div>

            {/* 底部悬浮区：场景 2 放 ApprovalCard、场景 3 放 QuestionCard，下方紧贴 24px 输入框以验证材质家族统一性 */}
            <div className="vcs-bottom-dock">
              <div className="vcs-bottom-inner">
                {scene === "approval" && !approvalDecision && (
                  <section className="vcs-inter-card" aria-label="执行终端命令审批">
                    <header className="vcs-inter-head">
                      <div className="vcs-inter-heading">
                        <IconShieldQuestion size={16} stroke={1.8} />
                        <span>执行终端命令</span>
                      </div>
                      <span className="vcs-inter-meta">quant-research</span>
                    </header>
                    <p className="vcs-inter-meta" style={{ margin: 0 }}>
                      原因：运行本地回归测试校验三季报 Excel 导出与指标口径，不访问外部写接口。
                    </p>
                    <div className="vcs-inter-panel">
                      pytest tests/test_valuation_screen.py -q --tb=short
                    </div>
                    <footer className="vcs-inter-footer">
                      <button
                        type="button"
                        className="vcs-inter-btn"
                        onClick={() => setApprovalDecision("拒绝")}
                      >
                        拒绝
                      </button>
                      <div className="vcs-split-wrap">
                        <button
                          type="button"
                          className="vcs-inter-btn is-primary vcs-split-main"
                          onClick={() => setApprovalDecision("允许这一次")}
                        >
                          允许这一次
                        </button>
                        <button
                          type="button"
                          className="vcs-inter-btn is-primary vcs-split-trigger"
                          aria-label="更多允许选项"
                          aria-expanded={splitMenuOpen}
                          onClick={() => setSplitMenuOpen((v) => !v)}
                        >
                          <IconChevronDown size={13} />
                        </button>
                        {splitMenuOpen && (
                          <div className="vcs-split-menu" role="menu">
                            {["允许这一次", "本对话允许 pytest 前缀命令", "始终允许 pytest 前缀命令"].map((label) => (
                              <button
                                key={label}
                                type="button"
                                className="vcs-split-menu-item"
                                onClick={() => {
                                  setSplitMenuOpen(false)
                                  setApprovalDecision(label)
                                }}
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </footer>
                  </section>
                )}

                {scene === "question" && (
                  <section className="vcs-inter-card" aria-label="模型提问">
                    <header className="vcs-inter-head">
                      <div className="vcs-inter-heading">
                        <IconMessageQuestion size={16} stroke={1.8} />
                        <span>{activeQuestion.header}</span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                        <button
                          type="button"
                          className="vcs-icon-btn"
                          style={{ width: 22, height: 22 }}
                          disabled={qStep === 0}
                          aria-label="上一题"
                          onClick={() => setQStep((s) => Math.max(0, s - 1))}
                        >
                          <IconChevronLeft size={14} />
                        </button>
                        <span className="vcs-inter-meta" style={{ minWidth: 32, textAlign: "center", fontVariantNumeric: "tabular-nums" }}>
                          {qStep + 1} / {QUESTIONS.length}
                        </span>
                        <button
                          type="button"
                          className="vcs-icon-btn"
                          style={{ width: 22, height: 22 }}
                          disabled={qStep === QUESTIONS.length - 1}
                          aria-label="下一题"
                          onClick={() => setQStep((s) => Math.min(QUESTIONS.length - 1, s + 1))}
                        >
                          <IconChevronRight size={14} />
                        </button>
                      </div>
                    </header>

                    <div className="vcs-inter-question">{activeQuestion.question}</div>

                    <div className="vcs-opt-list">
                      {activeQuestion.options.map((opt, idx) => {
                        const isSelected = !manualDraft.trim() && selectedOpts[activeQuestion.id] === opt.label
                        return (
                          <button
                            key={opt.label}
                            type="button"
                            className={`vcs-opt ${isSelected ? "is-selected" : ""}`}
                            onClick={() => {
                              setManualDraft("")
                              setSelectedOpts((prev) => ({ ...prev, [activeQuestion.id]: opt.label }))
                            }}
                          >
                            <span className={`vcs-opt-marker ${isSelected ? "is-selected" : ""}`}>
                              {idx + 1}
                            </span>
                            <span>
                              <span className="vcs-opt-title">{opt.label}</span>
                              <span className="vcs-opt-desc">{opt.desc}</span>
                            </span>
                          </button>
                        )
                      })}

                      {/* 手写自定义输入行（重点对比硬黑框 vs 柔和边框） */}
                      <div className={`vcs-opt ${manualFocused || manualDraft.trim() ? "is-highlighted" : ""}`}>
                        <span className={`vcs-opt-marker ${manualDraft.trim() ? "is-selected" : ""}`}>
                          <IconPencil size={11} />
                        </span>
                        <input
                          type="text"
                          className="vcs-manual-input"
                          value={manualDraft}
                          placeholder="或者直接输入其他要求…"
                          onFocus={() => setManualFocused(true)}
                          onBlur={() => setManualFocused(false)}
                          onChange={(e) => setManualDraft(e.target.value)}
                        />
                      </div>
                    </div>

                    <footer className="vcs-inter-footer">
                      <button type="button" className="vcs-inter-btn">
                        继续讨论
                      </button>
                      <button
                        type="button"
                        className="vcs-inter-btn is-primary"
                        onClick={() => setQStep((s) => (s < QUESTIONS.length - 1 ? s + 1 : 0))}
                      >
                        {qStep < QUESTIONS.length - 1 ? "下一题" : "确认答案"}
                      </button>
                    </footer>
                  </section>
                )}

                {/* 底部 24px 悬浮输入框（03 定稿锚点） */}
                <div className="vcs-composer">
                  <div className="vcs-composer-placeholder">输入问题，或键入 / 调用命令与技能…</div>
                  <div className="vcs-composer-bar">
                    <div className="vcs-composer-left">
                      <span className="vcs-tool-pill"><IconPlus size={15} /></span>
                      <span className="vcs-tool-pill"><IconShieldCheck size={14} /><span>替我审批</span></span>
                      <span className="vcs-tool-pill"><IconDatabase size={14} /><span>市场数据</span></span>
                    </div>
                    <div className="vcs-composer-right">
                      <span className="vcs-tool-pill"><span>DeepSeek V4</span><IconChevronDown size={13} /></span>
                      <span className="vcs-send-circle"><IconArrowUp size={15} /></span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </main>
        </div>
      </div>
    </div>
  )
}
