import { useState } from "react"
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconArrowLeft,
  IconArrowRight,
  IconBellOff,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconCircleArrowUp,
  IconCode,
  IconCopy,
  IconDeviceLaptop,
  IconDevices,
  IconExternalLink,
  IconFolderOpen,
  IconForms,
  IconHome,
  IconKey,
  IconMessageCircle,
  IconMinus,
  IconPencil,
  IconPlug,
  IconPlus,
  IconPuzzle,
  IconRefresh,
  IconRosetteDiscountCheckFilled,
  IconSearch,
  IconServer,
  IconSettings,
  IconShieldLock,
  IconSparkles,
  IconStethoscope,
  IconTrash,
  IconX,
} from "@tabler/icons-react"
import type { SubpageSliceTabId, SubpageSliceVariant } from "./types"
import "./subpages-slice.css"

function MockSwitch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <span className="vsp-switch-wrap">
      {label && <span>{label}</span>}
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label ?? "切换开关"}
        className="vsp-switch"
        onClick={() => onChange(!checked)}
      >
        <span className="vsp-switch-thumb" />
      </button>
    </span>
  )
}

function OfficialMark() {
  return (
    <span className="vsp-official-badge">
      <IconRosetteDiscountCheckFilled size={12} />
      官方
    </span>
  )
}

/* ── 1. 插件详情页（TsPluginDetail） ──────────────────────────────────────────── */

function TsPluginDetailView({ variant }: { variant: SubpageSliceVariant }) {
  const isModern = variant === "pure-modern"
  const [enabled, setEnabled] = useState(true)
  const [allVersions, setAllVersions] = useState(false)
  const [revoked, setRevoked] = useState(false)

  const infoRows = [
    { label: "包名", value: "@example/plugin-knowledge-graph", mono: true },
    { label: "已安装版本", value: "v1.3.0", mono: true },
    { label: "最新版本", value: "v1.4.0", mono: true, link: "版本历史" },
    { label: "开发者", value: "OpenWorkspace Team" },
    { label: "主页", value: "https://example.dev/knowledge", linkText: true },
    { label: "数据存储", value: "12.4 MB · 本地索引" },
  ]

  const versions = [
    { ver: "1.4.0", date: "2026-11-28", notes: "新增双链图谱增量索引，启动耗时降低 40%；修复大仓库下文件监听偶发漏扫问题。", current: false },
    { ver: "1.3.0", date: "2026-10-19", notes: "支持按标签筛选知识节点，开放侧栏快速引用面板。", current: true },
    { ver: "1.2.1", date: "2026-09-04", notes: "修复暗色主题下节点连线对比度偏低问题。", current: false },
    { ver: "1.2.0", date: "2026-08-12", notes: "首个公开稳定版，提供本地 Markdown 知识库索引与引用检索。", current: false },
  ]
  const visibleVersions = allVersions ? versions : versions.slice(0, 2)

  return (
    <div className="vsp-col-cap">
      <header className="vsp-detail-head" style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
        {isModern && (
          <div className="vsp-back-row" style={{ marginBottom: 0 }}>
            <button type="button" className="vsp-back-btn">
              <IconArrowLeft size={14} />
              返回插件
            </button>
          </div>
        )}
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-start", justifyContent: "space-between", gap: 16 }}>
        <div className="vsp-head-left">
          <div className="vsp-glyph is-blue">
            <IconPuzzle size={22} />
          </div>
          <div className="vsp-head-copy">
            <div className="vsp-title-row">
              <h1 className="vsp-h1">知识网络索引</h1>
              <span className="vsp-ver-mono">v1.3.0</span>
              <OfficialMark />
            </div>
            <p className="vsp-desc">从工作区笔记与对话轨迹中沉淀可复用的结构化知识图谱，并在对话时按需召回。</p>
            <div className="vsp-head-tags">
              {isModern ? (
                <>
                  <span className="vsp-tag-text">含界面 · 含宿主</span>
                  <span className="vsp-tag-text">·</span>
                  <span className="vsp-tag-text">#知识库</span>
                  <span className="vsp-tag-text">#检索</span>
                </>
              ) : (
                <>
                  <span className="vsp-square-tag">含界面</span>
                  <span className="vsp-square-tag">含宿主</span>
                  <span className="vsp-square-tag">#知识库</span>
                  <span className="vsp-square-tag">#检索</span>
                </>
              )}
            </div>
          </div>
        </div>
        <div className="vsp-head-actions">
          <button type="button" className="vsp-btn">打开功能页</button>
          <button type="button" className={isModern ? "vsp-btn is-update" : "vsp-btn is-brand"}>
            <IconCircleArrowUp size={14} stroke={1.9} />
            更新至 1.4.0
          </button>
          <MockSwitch checked={enabled} onChange={setEnabled} label={enabled ? "已启用" : "已停用"} />
          <button type="button" className="vsp-btn is-icon" title="卸载插件" aria-label="卸载插件">
            <IconTrash size={15} />
          </button>
        </div>
        </div>
      </header>

      <section className="vsp-section">
        {isModern && (
          <div className="vsp-section-head">
            <h2 className="vsp-section-title">基本信息</h2>
          </div>
        )}
        {isModern ? (
          <dl className="vsp-meta-grid" style={{ margin: 0 }}>
            {infoRows.map((row) => (
              <div key={row.label} className="vsp-meta-cell">
                <dt className="vsp-meta-label">{row.label}</dt>
                <dd className={`vsp-meta-value ${row.mono ? "is-mono" : ""}`} style={{ margin: 0 }}>
                  {row.linkText ? (
                    <button type="button" className="vsp-meta-link">{row.value}</button>
                  ) : (
                    <>
                      {row.value}
                      {row.link && (
                        <button type="button" className="vsp-meta-link" style={{ marginLeft: 8, fontFamily: "inherit" }}>
                          {row.link}
                        </button>
                      )}
                    </>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <dl className="vsp-meta-bare" style={{ margin: 0 }}>
            {infoRows.map((row) => (
              <div key={row.label} style={{ display: "contents" }}>
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            ))}
          </dl>
        )}
      </section>

      <section className="vsp-section">
        <div className="vsp-section-head">
          <h2 className="vsp-section-title">声明的能力</h2>
        </div>
        <div className="vsp-card vsp-card-divided">
          <div className="vsp-row">
            <div className="vsp-row-body">
              <div className="vsp-row-title">读取本地工作区文件</div>
              <div className="vsp-row-desc">仅限当前项目目录内的文档与配置索引，不改动原始文件。</div>
            </div>
          </div>
          <div className="vsp-row">
            <div className="vsp-row-body">
              <div className="vsp-row-title">完全访问授权</div>
              <div className="vsp-row-desc">允许在指定会话内调用宿主高级工具并执行受控任务。</div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
              <span className={isModern ? `vsp-pill-badge ${revoked ? "is-warn" : "is-success"}` : "vsp-square-tag"}>
                {revoked ? "需你允许" : "已允许"}
              </span>
              {!revoked && (
                <button type="button" className="vsp-btn is-sm" onClick={() => setRevoked(true)}>
                  撤销
                </button>
              )}
            </div>
          </div>
        </div>
        <p className="vsp-row-desc" style={{ marginTop: 8 }}>
          能力声明用于约束宿主开放给插件的接口边界，而非操作系统级沙箱隔离。
        </p>
      </section>

      <section className="vsp-section">
        <div className="vsp-section-head">
          <h2 className="vsp-section-title">详细说明</h2>
        </div>
        <div className="vsp-doc-card">
          <h3>快速开始</h3>
          <p>启用后插件会自动监听当前工作区中的 <code>docs/</code> 与 <code>notes/</code> 目录，构建轻量倒排索引，无需外部数据库。</p>
          <pre>{`# 对话中直接唤醒知识图谱检索
@knowledge 汇总本周架构评审决议与待办项`}</pre>
          <ul>
            <li>全量索引完全保存在本地应用数据目录，支持随时清空重建。</li>
            <li>可在插件设置中配置排除目录与文件大小上限。</li>
          </ul>
        </div>
      </section>

      <section className="vsp-section">
        <div className="vsp-section-head">
          <h2 className="vsp-section-title">
            版本历史 <span className="vsp-section-count">{versions.length}</span>
          </h2>
        </div>
        {isModern ? (
          <div className="vsp-card vsp-card-divided">
            {visibleVersions.map((item) => (
              <div key={item.ver} className="vsp-row" style={{ alignItems: "flex-start" }}>
                <div className="vsp-row-body">
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className="vsp-row-title" style={{ fontVariantNumeric: "tabular-nums" }}>v{item.ver}</span>
                    <span className="vsp-tag-text" style={{ fontVariantNumeric: "tabular-nums" }}>{item.date}</span>
                    {item.current && <span className="vsp-pill-badge is-success">当前</span>}
                  </div>
                  <div className="vsp-row-desc" style={{ marginTop: 4 }}>{item.notes}</div>
                </div>
              </div>
            ))}
            {!allVersions && (
              <button
                type="button"
                className="vsp-row is-clickable"
                style={{ width: "100%", border: 0, background: "transparent", justifyContent: "center", paddingBlock: 10, color: "var(--vsp-brand-fg)", fontSize: 12.5, fontWeight: 500 }}
                onClick={() => setAllVersions(true)}
              >
                展开全部 {versions.length} 个版本
              </button>
            )}
          </div>
        ) : (
          <div>
            {visibleVersions.map((item) => (
              <div key={item.ver} className="vsp-bare-version-row">
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span className="vsp-row-title">v{item.ver}</span>
                  <span className="vsp-tag-text">{item.date}</span>
                  {item.current && <span className="vsp-square-tag">当前</span>}
                </div>
                <div className="vsp-row-desc" style={{ marginTop: 4 }}>{item.notes}</div>
              </div>
            ))}
            {!allVersions && (
              <button type="button" className="vsp-meta-link" style={{ marginTop: 10, fontSize: 12 }} onClick={() => setAllVersions(true)}>
                显示全部 {versions.length} 个版本
              </button>
            )}
          </div>
        )}
      </section>
    </div>
  )
}

/* ── 2. 能力包详情页（PackDetail） ────────────────────────────────────────────── */

function PackDetailView({ variant }: { variant: SubpageSliceVariant }) {
  const isModern = variant === "pure-modern"
  const [packEnabled, setPackEnabled] = useState(true)
  const [skill1, setSkill1] = useState(true)
  const [skill2, setSkill2] = useState(true)
  const [mcpOn, setMcpOn] = useState(true)

  const infoRows = [
    { label: "开发者", value: "OpenWorkspace" },
    { label: "来源", value: "官方市场" },
    { label: "版本", value: "1.2.0", mono: true },
    { label: "能力包 ID", value: "market/code-review-suite", mono: true },
    { label: "安装来源", value: "registry://packs/code-review-suite", mono: true },
    { label: "安装位置", value: "~/.ftai/packs/code-review-suite", mono: true },
  ]

  return (
    <div className="vsp-col-cap">
      <header className="vsp-detail-head" style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
        {isModern && (
          <div className="vsp-back-row" style={{ marginBottom: 0 }}>
            <button type="button" className="vsp-back-btn">
              <IconArrowLeft size={14} />
              返回插件
            </button>
          </div>
        )}
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-start", justifyContent: "space-between", gap: 16 }}>
        <div className="vsp-head-left">
          <div className="vsp-glyph is-teal">
            <IconSparkles size={22} />
          </div>
          <div className="vsp-head-copy">
            <div className="vsp-title-row">
              <h1 className="vsp-h1">代码审查套件</h1>
              <span className="vsp-ver-mono">v1.2.0</span>
              {isModern ? (
                <OfficialMark />
              ) : (
                <>
                  <span className="vsp-pill-badge is-brand">官方市场</span>
                  <span className="vsp-pill-badge is-success">v1.4.2</span>
                </>
              )}
            </div>
            <p className="vsp-desc">结合 PR 变更上下文与静态检查规则，在对话内自动执行分维度代码审查与修复建议。</p>
          </div>
        </div>
        <div className="vsp-head-actions">
          <button type="button" className={isModern ? "vsp-btn is-update" : "vsp-btn is-brand"}>
            <IconCircleArrowUp size={14} stroke={1.9} />
            更新至 v1.4.2
          </button>
          <MockSwitch checked={packEnabled} onChange={setPackEnabled} label={packEnabled ? "已启用" : "已停用"} />
          <button type="button" className="vsp-btn is-icon" title="卸载能力包" aria-label="卸载能力包">
            <IconTrash size={15} />
          </button>
        </div>
        </div>
      </header>

      <section className="vsp-section">
        <div className="vsp-section-head">
          <h2 className="vsp-section-title">技能 <span className="vsp-section-count">2</span></h2>
        </div>
        <div className="vsp-card vsp-card-divided">
          <div className="vsp-row is-clickable">
            <div className="vsp-row-body">
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className="vsp-row-title">变更差异审查</span>
                <span className="vsp-code-chip">/diff-review</span>
              </div>
              <div className="vsp-row-desc">检查当前 Git 分支的逻辑回归、边界遗漏与测试覆盖缺口。</div>
            </div>
            <MockSwitch checked={skill1} onChange={setSkill1} />
          </div>
          <div className="vsp-row is-clickable">
            <div className="vsp-row-body">
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className="vsp-row-title">发布变更摘要</span>
                <span className="vsp-code-chip">/release-notes</span>
              </div>
              <div className="vsp-row-desc">按用户可见影响自动提炼双语 CHANGELOG 条目。</div>
            </div>
            <MockSwitch checked={skill2} onChange={setSkill2} />
          </div>
        </div>
      </section>

      <section className="vsp-section">
        <div className="vsp-section-head">
          <h2 className="vsp-section-title">MCP <span className="vsp-section-count">1</span></h2>
        </div>
        <div className="vsp-card vsp-card-divided">
          <div className="vsp-row is-clickable">
            <span className="vsp-status-dot is-online" />
            <div className="vsp-row-body">
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className="vsp-row-title">git-review-server</span>
                {!isModern && (
                  <>
                    <span className="vsp-square-tag">STDIO</span>
                    <span className="vsp-pill-badge is-success">已就绪</span>
                  </>
                )}
                <span className="vsp-tag-text" style={{ fontVariantNumeric: "tabular-nums" }}>6 个工具</span>
              </div>
              <div className="vsp-row-desc">STDIO · npx @example/mcp-git-review</div>
            </div>
            <MockSwitch checked={mcpOn} onChange={setMcpOn} />
          </div>
        </div>
      </section>

      <section className="vsp-section">
        <div className="vsp-section-head">
          <h2 className="vsp-section-title">信息</h2>
        </div>
        {isModern ? (
          <dl className="vsp-meta-grid" style={{ margin: 0 }}>
            {infoRows.map((row) => (
              <div key={row.label} className="vsp-meta-cell">
                <dt className="vsp-meta-label">{row.label}</dt>
                <dd className={`vsp-meta-value ${row.mono ? "is-mono" : ""}`} style={{ margin: 0 }}>{row.value}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <dl className="vsp-meta-loose-card" style={{ margin: 0 }}>
            {infoRows.map((row) => (
              <div key={row.label} style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
                <dt style={{ color: "var(--vsp-muted-fg)" }}>{row.label}</dt>
                <dd style={{ margin: 0, fontFamily: row.mono ? "monospace" : "inherit" }}>{row.value}</dd>
              </div>
            ))}
          </dl>
        )}
      </section>
    </div>
  )
}

/* ── 3. 技能详情页（SkillDetail） ─────────────────────────────────────────────── */

function SkillDetailView({ variant }: { variant: SubpageSliceVariant }) {
  const isModern = variant === "pure-modern"
  const [enabled, setEnabled] = useState(true)
  const [copiedCmd, setCopiedCmd] = useState(false)
  const [copiedPath, setCopiedPath] = useState(false)

  return (
    <div className="vsp-col-cap">
      <header className="vsp-detail-head" style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
        {isModern && (
          <div className="vsp-back-row" style={{ marginBottom: 0 }}>
            <button type="button" className="vsp-back-btn">
              <IconArrowLeft size={14} />
              返回插件
            </button>
          </div>
        )}
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-start", justifyContent: "space-between", gap: 16 }}>
        <div className="vsp-head-left">
          <div className="vsp-head-copy">
            <div className="vsp-title-row">
              <h1 className="vsp-h1">变更差异审查</h1>
              <span className="vsp-code-chip">/diff-review</span>
              <button type="button" className="vsp-pill-badge is-brand" style={{ border: 0, cursor: "pointer" }}>
                来自 代码审查套件
              </button>
            </div>
            <p className="vsp-desc">针对当前分支未合入改动进行逐文件静态分析与风险标注，适合提交 PR 前快速自检。</p>
          </div>
        </div>
        <div className="vsp-head-actions">
          <button
            type="button"
            className="vsp-btn"
            onClick={() => {
              setCopiedCmd(true)
              window.setTimeout(() => setCopiedCmd(false), 1200)
            }}
          >
            {copiedCmd ? <IconCheck size={14} /> : <IconCopy size={14} />}
            {copiedCmd ? "已复制" : "复制 /diff-review"}
          </button>
          <MockSwitch checked={enabled} onChange={setEnabled} label={enabled ? "已启用" : "已停用"} />
          <button type="button" className="vsp-btn is-icon" title="卸载技能" aria-label="卸载技能">
            <IconTrash size={15} />
          </button>
        </div>
        </div>
      </header>

      <section className="vsp-section" style={{ marginTop: 20 }}>
        <div className="vsp-stat-strip">
          <div className="vsp-stat-cell">
            <div className="vsp-stat-k">来源</div>
            <div className="vsp-stat-v">来自 代码审查套件</div>
          </div>
          <div className="vsp-stat-cell">
            <div className="vsp-stat-k">触发方式</div>
            <div className="vsp-stat-v">用户指令或模型自动调用</div>
          </div>
          <div className="vsp-stat-cell">
            <div className="vsp-stat-k">文件位置</div>
            <button
              type="button"
              className="vsp-stat-copy"
              title="点击复制路径"
              onClick={() => {
                setCopiedPath(true)
                window.setTimeout(() => setCopiedPath(false), 1200)
              }}
            >
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                ~/.ftai/packs/code-review/SKILL.md
              </span>
              {copiedPath ? <IconCheck size={12} /> : <IconCopy size={12} style={{ opacity: 0.65, flexShrink: 0 }} />}
            </button>
          </div>
        </div>
      </section>

      <section className="vsp-section">
        <div className="vsp-section-head">
          <h2 className="vsp-section-title">指令说明</h2>
          <button type="button" className="vsp-btn is-ghost is-sm" style={{ color: "var(--vsp-brand-fg)" }}>
            <IconFolderOpen size={14} />
            在文件夹中显示
          </button>
        </div>
        <div className="vsp-doc-card">
          <h3>执行流程</h3>
          <p>调用本技能时，Agent 会自动对比当前分支与默认主干的差异，按严重程度输出审查清单：</p>
          <ul>
            <li><strong>阻断项</strong>：空指针风险、未关闭的资源句柄、权限校验遗漏与数据竞态。</li>
            <li><strong>建议项</strong>：重复抽象、可简化的条件分支与缺失的边界单测。</li>
          </ul>
          <pre>{`# 示例触发
/diff-review 重点检查异步取消和错误回滚逻辑`}</pre>
        </div>
      </section>
    </div>
  )
}

/* ── 4. MCP 详情页（McpDetail） ───────────────────────────────────────────────── */

function McpDetailView({ variant }: { variant: SubpageSliceVariant }) {
  const isModern = variant === "pure-modern"
  const [enabled, setEnabled] = useState(true)
  const [tab, setTab] = useState<"tools" | "resources" | "config">("tools")
  const [simulateError, setSimulateError] = useState(false)
  const [errorOpen, setErrorOpen] = useState(false)
  const [toolQuery, setToolQuery] = useState("")

  const tools = [
    { name: "resolve-library-id", title: "解析文档库标识", desc: "根据包名或框架名称匹配最新官方技术文档库 ID。", approval: "自动放行" },
    { name: "query-docs", title: "查询最新 API 文档", desc: "按主题与版本号拉取最新接口示例与迁移说明。", approval: "自动放行" },
    { name: "list-snippets", title: "检索代码片段", desc: "按关键词返回可运行的最小集成片段。", approval: "需确认" },
  ].filter((t) => !toolQuery.trim() || `${t.name} ${t.title} ${t.desc}`.toLowerCase().includes(toolQuery.toLowerCase()))

  const configRows = [
    { label: "传输协议", value: "Streamable HTTP" },
    { label: "端点地址", value: "https://mcp.context7.com/mcp", mono: true },
    { label: "服务版本", value: "2.1.4", mono: true },
    { label: "身份认证", value: "OAuth 2.0（已授权）" },
  ]

  return (
    <div className="vsp-col-cap">
      <header className="vsp-detail-head" style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
        {isModern && (
          <div className="vsp-back-row" style={{ marginBottom: 0 }}>
            <button type="button" className="vsp-back-btn">
              <IconArrowLeft size={14} />
              返回插件
            </button>
          </div>
        )}
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-start", justifyContent: "space-between", gap: 16 }}>
        <div className="vsp-head-left">
          <div className="vsp-head-copy">
            <div className="vsp-title-row">
              <h1 className="vsp-h1">Context7 文档服务</h1>
              <span className="vsp-code-chip">HTTP</span>
              <span className={`vsp-pill-badge ${simulateError ? "is-danger" : "is-success"}`}>
                <span className={`vsp-status-dot ${simulateError ? "is-danger" : "is-online"}`} />
                {simulateError ? "启动失败" : "已就绪"}
              </span>
            </div>
            <p className="vsp-desc">为代码生成与技术问答提供实时的主流框架官方文档与 API 参考检索。</p>
          </div>
        </div>
        <div className="vsp-head-actions">
          <button
            type="button"
            className="vsp-btn is-sm"
            onClick={() => setSimulateError((v) => !v)}
            title="切换正常/故障状态预览"
          >
            {simulateError ? "切回正常态" : "预览故障态"}
          </button>
          <button type="button" className="vsp-btn">
            <IconPencil size={14} />
            编辑
          </button>
          <MockSwitch checked={enabled} onChange={setEnabled} label={enabled ? "已启用" : "已停用"} />
          <button type="button" className="vsp-btn is-icon" title="删除" aria-label="删除">
            <IconTrash size={15} />
          </button>
        </div>
        </div>
      </header>

      {simulateError && (
        <div className="vsp-banner is-danger" style={{ flexDirection: "column", alignItems: "stretch" }}>
          <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}>
            <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
              <IconAlertTriangle size={17} style={{ marginTop: 1, flexShrink: 0 }} />
              <div>
                <div style={{ fontWeight: 600 }}>MCP 服务连接失败</div>
                <div style={{ opacity: 0.88, marginTop: 2 }}>远端服务返回 HTTP 401，请检查令牌配置后重试。</div>
              </div>
            </div>
            <button type="button" className="vsp-btn is-sm">
              <IconRefresh size={13} />
              重试连接
            </button>
          </div>
          <div className="vsp-banner-expand">
            <button
              type="button"
              className="vsp-meta-link"
              style={{ color: "inherit", display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12 }}
              onClick={() => setErrorOpen((v) => !v)}
            >
              <IconChevronDown size={14} style={{ transform: errorOpen ? "rotate(180deg)" : undefined }} />
              {errorOpen ? "收起错误详情" : "查看错误详情"}
            </button>
            {errorOpen && (
              <pre className="vsp-banner-pre">{`POST https://mcp.context7.com/mcp -> 401 Unauthorized\nWWW-Authenticate: Bearer realm="mcp", error="invalid_token"`}</pre>
            )}
          </div>
        </div>
      )}

      <div style={{ marginTop: 22 }}>
        {isModern ? (
          <div role="tablist" aria-label="MCP 详情分区" className="vsp-segmented">
            {[
              { id: "tools" as const, label: "工具", count: 3 },
              { id: "resources" as const, label: "资源", count: 2 },
              { id: "config" as const, label: "连接与配置" },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                className="vsp-seg-btn"
                onClick={() => setTab(item.id)}
              >
                <span>{item.label}</span>
                {item.count !== undefined && (
                  <span style={{ opacity: 0.65, fontVariantNumeric: "tabular-nums", fontSize: 11.5 }}>{item.count}</span>
                )}
              </button>
            ))}
          </div>
        ) : (
          <div role="tablist" aria-label="MCP 详情分区" className="vsp-underline-tabs">
            {[
              { id: "tools" as const, label: "工具", count: 3 },
              { id: "resources" as const, label: "资源", count: 2 },
              { id: "config" as const, label: "连接与配置" },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                className="vsp-underline-tab"
                onClick={() => setTab(item.id)}
              >
                <span>{item.label}</span>
                {item.count !== undefined && <span style={{ opacity: 0.65 }}>{item.count}</span>}
              </button>
            ))}
          </div>
        )}
      </div>

      {tab === "tools" && (
        <section className="vsp-section" style={{ marginTop: 16 }}>
          <div className="vsp-search-wrap" style={{ marginBottom: 12 }}>
            <IconSearch size={14} className="vsp-search-icon" />
            <input
              className="vsp-input vsp-search-input"
              placeholder="搜索 3 个工具…"
              value={toolQuery}
              onChange={(e) => setToolQuery(e.target.value)}
            />
          </div>
          <div className="vsp-card vsp-card-divided">
            {tools.map((tool) => (
              <div key={tool.name} className="vsp-row" style={{ alignItems: "flex-start" }}>
                <div className="vsp-row-body">
                  <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: 8 }}>
                    <span className="vsp-row-title">{tool.title}</span>
                    <span className="vsp-ver-mono" style={{ fontSize: 11.5 }}>{tool.name}</span>
                  </div>
                  <div className="vsp-row-desc">{tool.desc}</div>
                </div>
                <span className={`vsp-pill-badge ${tool.approval === "需确认" ? "is-warn" : ""}`} style={{ marginTop: 2 }}>
                  {tool.approval}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      {tab === "resources" && (
        <section className="vsp-section" style={{ marginTop: 16 }}>
          <div className="vsp-card vsp-card-divided">
            {[
              { name: "文档库目录索引", uri: "context7://libraries/index" },
              { name: "按版本号读取文档页", uri: "context7://docs/{libraryId}/{topic}" },
            ].map((item) => (
              <div key={item.uri} className="vsp-row">
                <IconPlug size={15} style={{ color: "var(--vsp-muted-fg)", flexShrink: 0 }} />
                <div className="vsp-row-body">
                  <div className="vsp-row-title">{item.name}</div>
                  <div className="vsp-row-desc" style={{ fontFamily: "ui-monospace, monospace" }}>{item.uri}</div>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {tab === "config" && (
        <section className="vsp-section" style={{ marginTop: 16 }}>
          {isModern ? (
            <dl className="vsp-meta-grid" style={{ margin: 0 }}>
              {configRows.map((row) => (
                <div key={row.label} className="vsp-meta-cell">
                  <dt className="vsp-meta-label">{row.label}</dt>
                  <dd className={`vsp-meta-value ${row.mono ? "is-mono" : ""}`} style={{ margin: 0 }}>{row.value}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <dl className="vsp-meta-loose-card" style={{ margin: 0 }}>
              {configRows.map((row) => (
                <div key={row.label} style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
                  <dt style={{ color: "var(--vsp-muted-fg)" }}>{row.label}</dt>
                  <dd style={{ margin: 0, fontFamily: row.mono ? "monospace" : "inherit" }}>{row.value}</dd>
                </div>
              ))}
            </dl>
          )}
        </section>
      )}
    </div>
  )
}

/* ── 5. MCP 添加 / 编辑页（McpEditor） ────────────────────────────────────────── */

function McpEditorView({ variant }: { variant: SubpageSliceVariant }) {
  const isModern = variant === "pure-modern"
  const [mode, setMode] = useState<"form" | "json">("form")
  const [advancedOpen, setAdvancedOpen] = useState(true)
  const [name, setName] = useState("context7")
  const [url, setUrl] = useState("https://mcp.context7.com/mcp")
  const [jsonVal, setJsonVal] = useState(`{\n  "mcpServers": {\n    "context7": {\n      "url": "https://mcp.context7.com/mcp"\n    }\n  }\n}`)

  return (
    <div className="vsp-col-feature">
      <div className="vsp-back-row">
        <button type="button" className="vsp-back-btn">
          <IconArrowLeft size={14} />
          返回 MCP
        </button>
      </div>
      <header className="vsp-page-head">
        <div className="vsp-page-head-copy">
          <h1 className="vsp-h1">添加 MCP 服务</h1>
          <p className="vsp-desc">接入外部工具或数据源，支持表单逐项填写或直接粘贴标准 mcpServers JSON。</p>
        </div>
        <div role="tablist" aria-label="编辑模式" className="vsp-segmented">
          <button type="button" role="tab" aria-selected={mode === "form"} className="vsp-seg-btn" onClick={() => setMode("form")}>
            <IconForms size={14} />
            表单配置
          </button>
          <button type="button" role="tab" aria-selected={mode === "json"} className="vsp-seg-btn" onClick={() => setMode("json")}>
            <IconCode size={14} />
            粘贴 JSON
          </button>
        </div>
      </header>

      {mode === "form" ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
          <div className="vsp-card">
            <div style={{ padding: "18px 20px", display: "flex", flexDirection: "column", gap: 16 }}>
              <div className="vsp-field-grid">
                <label className="vsp-field">
                  <span className="vsp-label">服务名称</span>
                  <input className="vsp-input" value={name} onChange={(e) => setName(e.target.value)} />
                </label>
                <label className="vsp-field">
                  <span className="vsp-label">传输类型</span>
                  <select className="vsp-select" defaultValue="http">
                    <option value="http">HTTP stream</option>
                    <option value="stdio">stdio</option>
                  </select>
                </label>
              </div>
              <label className="vsp-field">
                <span className="vsp-label">服务 URL</span>
                <input className="vsp-input" value={url} onChange={(e) => setUrl(e.target.value)} />
              </label>

              {/* 现状基准：白卡里嵌套灰盒子高级配置 */}
              {!isModern && (
                <div className="vsp-nested-box">
                  <button
                    type="button"
                    className="vsp-row is-clickable"
                    style={{ width: "100%", border: 0, background: "transparent", textAlign: "left" }}
                    onClick={() => setAdvancedOpen((v) => !v)}
                  >
                    <div className="vsp-row-body">
                      <div className="vsp-row-title">高级配置</div>
                      <div className="vsp-row-desc">自定义请求头、认证令牌环境变量与超时选项</div>
                    </div>
                    <IconChevronDown size={15} style={{ transform: advancedOpen ? "rotate(180deg)" : undefined }} />
                  </button>
                  {advancedOpen && (
                    <div style={{ padding: "14px 18px", borderTop: "1px solid var(--vsp-divider)", display: "flex", flexDirection: "column", gap: 12 }}>
                      <label className="vsp-field">
                        <span className="vsp-label">Bearer Token 环境变量</span>
                        <input className="vsp-input" placeholder="CONTEXT7_API_KEY" />
                      </label>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* 纯白现代版：同卡平层 6% 发丝线承接折叠高级区，彻底消除白卡套灰盒 */}
            {isModern && (
              <div style={{ borderTop: "1px solid var(--vsp-divider)" }}>
                <button
                  type="button"
                  className="vsp-row is-clickable"
                  style={{ width: "100%", border: 0, background: "transparent", textAlign: "left", padding: "14px 20px" }}
                  onClick={() => setAdvancedOpen((v) => !v)}
                >
                  <div className="vsp-row-body">
                    <div className="vsp-row-title">高级配置</div>
                    <div className="vsp-row-desc">认证令牌环境变量、自定义请求头与透传配置</div>
                  </div>
                  <IconChevronDown size={15} style={{ color: "var(--vsp-muted-fg)", transform: advancedOpen ? "rotate(180deg)" : undefined }} />
                </button>
                {advancedOpen && (
                  <div style={{ padding: "4px 20px 18px", display: "flex", flexDirection: "column", gap: 14 }}>
                    <label className="vsp-field">
                      <span className="vsp-label">Bearer Token 环境变量</span>
                      <input className="vsp-input" placeholder="CONTEXT7_API_KEY" />
                    </label>
                    <div className="vsp-field">
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                        <span className="vsp-label">自定义 HTTP 请求头</span>
                        <button type="button" className="vsp-btn is-ghost is-sm">
                          <IconPlus size={13} />
                          添加
                        </button>
                      </div>
                      <div className="vsp-field-grid">
                        <input className="vsp-input" defaultValue="X-Client-Name" />
                        <input className="vsp-input" defaultValue="ftai-desktop" />
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="vsp-card" style={{ padding: "18px 20px" }}>
          <label className="vsp-field">
            <span className="vsp-label">MCP 配置 JSON</span>
            <span className="vsp-row-desc" style={{ marginTop: 0 }}>支持直接粘贴 Claude Desktop / Cursor 风格的 mcpServers 片段。</span>
            <textarea
              className="vsp-textarea"
              rows={9}
              value={jsonVal}
              onChange={(e) => setJsonVal(e.target.value)}
            />
          </label>
        </div>
      )}

      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 18 }}>
        {mode === "json" && (
          <button type="button" className="vsp-btn" onClick={() => setMode("form")}>
            解析到表单
          </button>
        )}
        <button type="button" className="vsp-btn is-primary">
          <IconCheck size={14} />
          保存配置
        </button>
      </div>
    </div>
  )
}

/* ── 6. 设备内页（添加设备 / 接入 Linux 服务器向导） ───────────────────────────── */

function DeviceSubpagesView({ variant }: { variant: SubpageSliceVariant }) {
  const isModern = variant === "pure-modern"
  const [subview, setSubview] = useState<"addServer" | "add">("addServer")
  const [stepPhase, setStepPhase] = useState<"command" | "verify" | "connecting">("command")
  const [shareKey, setShareKey] = useState(true)
  const [copied, setCopied] = useState(false)

  return (
    <div className="vsp-col-feature">
      <div className="vsp-inline-bar">
        <span className="vsp-inline-bar-label">设备内页子视图切换</span>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            type="button"
            className={`vsp-btn is-sm ${subview === "addServer" ? "is-primary" : ""}`}
            onClick={() => setSubview("addServer")}
          >
            接入 Linux 服务器向导
          </button>
          <button
            type="button"
            className={`vsp-btn is-sm ${subview === "add" ? "is-primary" : ""}`}
            onClick={() => setSubview("add")}
          >
            添加设备
          </button>
        </div>
      </div>

      {subview === "addServer" ? (
        <>
          {isModern && (
            <div className="vsp-back-row">
              <button type="button" className="vsp-back-btn">
                <IconArrowLeft size={14} />
                返回设备
              </button>
            </div>
          )}
          <header className="vsp-page-head">
            <div className="vsp-page-head-copy">
              <h1 className="vsp-h1">接入 Linux 服务器</h1>
              <p className="vsp-desc">在目标服务器上运行一次安装命令并完成浏览器确认，即可在本机直接管理远程项目与会话。</p>
            </div>
            <div className="vsp-head-actions">
              {!isModern && (
                <button type="button" className="vsp-btn">
                  <IconArrowLeft size={14} />
                  返回设备
                </button>
              )}
              <button type="button" className="vsp-btn is-ghost">放弃接入</button>
            </div>
          </header>

          <div className="vsp-card">
            {isModern ? (
              <div className="vsp-keepalive-strip" style={{ borderBottom: "1px solid var(--vsp-divider)" }}>
                <span className="vsp-status-dot is-online" />
                <span>接入进度会在后台保持，随时切换去其他页面也不会中断当前会话。</span>
                <div style={{ marginLeft: "auto", display: "inline-flex", gap: 4 }}>
                  {(["command", "verify", "connecting"] as const).map((p, idx) => (
                    <button
                      key={p}
                      type="button"
                      className={`vsp-btn is-sm ${stepPhase === p ? "is-primary" : "is-ghost"}`}
                      style={{ height: 22, padding: "0 8px", fontSize: 11 }}
                      onClick={() => setStepPhase(p)}
                    >
                      步骤 {idx + 1}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="vsp-keepalive-strip-old">
                接入进度会在后台保持，随时切换去其他页面也不会中断当前会话。
              </div>
            )}

            <ol className="vsp-steps">
              <li className="vsp-step">
                <div className="vsp-step-axis">
                  <span className={`vsp-step-dot ${stepPhase === "command" ? "is-active" : "is-done"}`}>
                    {stepPhase === "command" ? "1" : <IconCheck size={12} stroke={2.4} />}
                  </span>
                  <span className="vsp-step-line" />
                </div>
                <div className="vsp-step-body">
                  <div className="vsp-step-title">在 Linux 服务器终端运行命令</div>
                  {stepPhase === "command" ? (
                    <>
                      <div className="vsp-cmd-box">
                        <code className="vsp-cmd-code">curl -fsSL https://get.example.dev/join.sh | sh -s -- --token jn_8k29a1f4</code>
                        <button
                          type="button"
                          className={isModern ? "vsp-btn is-sm" : "vsp-btn is-ghost is-sm"}
                          onClick={() => {
                            setCopied(true)
                            window.setTimeout(() => setCopied(false), 1200)
                          }}
                        >
                          {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
                          {copied ? "已复制" : "复制"}
                        </button>
                      </div>
                      <div className="vsp-row-desc" style={{ marginTop: 0 }}>
                        命令将在服务器拉起轻量守护进程，有效时间剩余 <strong style={{ fontVariantNumeric: "tabular-nums" }}>09:42</strong>
                      </div>
                      {!isModern && (
                        <div style={{ marginTop: 4, border: "1px solid var(--vsp-card-border)", borderRadius: 8, padding: "10px 12px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                          <div>
                            <div className="vsp-row-title" style={{ fontSize: 13 }}>同步托管模型凭据</div>
                            <div className="vsp-row-desc">接入完成后让该服务器复用当前账号的托管模型额度</div>
                          </div>
                          <MockSwitch checked={shareKey} onChange={setShareKey} />
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="vsp-row-desc" style={{ marginTop: 0 }}>已在 prod-gpu-01 完成命令执行</div>
                  )}
                </div>
              </li>

              <li className="vsp-step">
                <div className="vsp-step-axis">
                  <span className={`vsp-step-dot ${stepPhase === "verify" ? "is-active" : stepPhase === "connecting" ? "is-done" : "is-pending"}`}>
                    {stepPhase === "connecting" ? <IconCheck size={12} stroke={2.4} /> : "2"}
                  </span>
                  <span className="vsp-step-line" />
                </div>
                <div className="vsp-step-body">
                  <div className={`vsp-step-title ${stepPhase === "command" ? "is-pending" : ""}`}>在浏览器确认设备归属</div>
                  {stepPhase === "verify" ? (
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "12px 14px", borderRadius: 12, border: "1px solid var(--vsp-card-border)", background: "var(--vsp-code-bg)" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <IconServer size={18} style={{ color: "var(--vsp-muted-fg)" }} />
                        <div>
                          <div className="vsp-row-title">prod-gpu-01</div>
                          <div className="vsp-row-desc">来自 10.24.18.92 · 等待浏览器授权确认</div>
                        </div>
                      </div>
                      <button type="button" className="vsp-btn is-sm">重新打开确认页</button>
                    </div>
                  ) : (
                    <div className="vsp-row-desc" style={{ marginTop: 0 }}>
                      {stepPhase === "connecting" ? "已确认 prod-gpu-01 属于当前账号" : "运行命令后将自动弹出验证页面"}
                    </div>
                  )}
                </div>
              </li>

              <li className="vsp-step">
                <div className="vsp-step-axis">
                  <span className={`vsp-step-dot ${stepPhase === "connecting" ? "is-active" : "is-pending"}`}>3</span>
                </div>
                <div className="vsp-step-body">
                  <div className={`vsp-step-title ${stepPhase !== "connecting" ? "is-pending" : ""}`}>建立加密连接</div>
                  {stepPhase === "connecting" ? (
                    <div className="vsp-pair-code-box">
                      <span className="vsp-pair-digits">482 915</span>
                      <span className="vsp-row-desc" style={{ marginTop: 0 }}>正在核对端到端安全指纹，连接完成后即可打开远程目录。</span>
                    </div>
                  ) : (
                    <div className="vsp-row-desc" style={{ marginTop: 0 }}>验证通过后自动建立安全隧道</div>
                  )}
                </div>
              </li>
            </ol>

            {/* 纯白现代版：托管凭据共享作为卡片底部平层 SettingsRow，消除步骤内方框嵌套 */}
            {isModern && stepPhase !== "connecting" && (
              <div className="vsp-row" style={{ borderTop: "1px solid var(--vsp-divider)", padding: "14px 20px" }}>
                <div className="vsp-row-body">
                  <div className="vsp-row-title">同步托管模型凭据</div>
                  <div className="vsp-row-desc">接入完成后让该服务器直接复用当前账号的托管模型额度，无需单独配置密钥。</div>
                </div>
                <MockSwitch checked={shareKey} onChange={setShareKey} />
              </div>
            )}
          </div>
        </>
      ) : (
        <>
          {isModern && (
            <div className="vsp-back-row">
              <button type="button" className="vsp-back-btn">
                <IconArrowLeft size={14} />
                返回设备
              </button>
            </div>
          )}
          <header className="vsp-page-head">
            <div className="vsp-page-head-copy">
              <h1 className="vsp-h1">添加设备</h1>
              <p className="vsp-desc">接入同一账号下已在线的其他电脑，或通过命令行接入 Linux 开发服务器。</p>
            </div>
            {!isModern && (
              <button type="button" className="vsp-btn">
                <IconArrowLeft size={14} />
                返回设备
              </button>
            )}
          </header>

          <section className="vsp-section" style={{ marginTop: 0 }}>
            <div className="vsp-section-head">
              <h2 className="vsp-section-title">同账号下的其他电脑</h2>
              <button type="button" className="vsp-btn is-ghost is-sm">
                <IconRefresh size={13} />
                刷新
              </button>
            </div>
            <div className="vsp-card vsp-card-divided">
              {[
                { name: "Mac-Studio-Work", specs: "macOS · ARM64 · v0.16.0", online: true },
                { name: "ThinkPad-X1", specs: "Windows · x64 · v0.15.10", online: false },
              ].map((dev) => (
                <div key={dev.name} className="vsp-row">
                  <div className="vsp-glyph is-slate" style={{ width: 36, height: 36, borderRadius: 10 }}>
                    <IconDeviceLaptop size={17} />
                  </div>
                  <div className="vsp-row-body">
                    <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
                      <span className="vsp-row-title">{dev.name}</span>
                      <span className="vsp-tag-text" style={{ fontVariantNumeric: "tabular-nums" }}>{dev.specs}</span>
                    </div>
                    <div className="vsp-row-desc" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <span className={`vsp-status-dot ${dev.online ? "is-online" : "is-idle"}`} />
                      <span>{dev.online ? "在线" : "离线 · 3 小时前在线"}</span>
                    </div>
                  </div>
                  <button type="button" className="vsp-btn is-sm">添加</button>
                </div>
              ))}
            </div>
          </section>

          <section className="vsp-section">
            <div className="vsp-section-head">
              <h2 className="vsp-section-title">远程服务器</h2>
            </div>
            <div className="vsp-card">
              <div className="vsp-row">
                <div className="vsp-row-body">
                  <div className="vsp-row-title">接入新的 Linux 服务器</div>
                  <div className="vsp-row-desc">在开发机或云主机运行一条命令，像本地项目一样直接对话与编辑文件。</div>
                </div>
                <button type="button" className="vsp-btn is-primary" onClick={() => setSubview("addServer")}>
                  <IconServer size={14} />
                  开始接入
                </button>
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  )
}

/* ── 7. 功能页内页（权限向导 / 环境诊断 / 群聊过滤弹层） ─────────────────────── */

function FeatureSubpagesView({ variant }: { variant: SubpageSliceVariant }) {
  const isModern = variant === "pure-modern"
  const [submode, setSubmode] = useState<"permission" | "check" | "excluded">("permission")
  const [query, setQuery] = useState("")
  const [selectedIds, setSelectedIds] = useState<string[]>(["g2"])

  const groups = [
    { id: "g1", name: "产品与研发周会", detail: "最近消息：今天 14:20", muted: false },
    { id: "g2", name: "自动化告警播报", detail: "已手动过滤", muted: false },
    { id: "g3", name: "午饭拼单小分队", detail: "已随「跳过免打扰」自动过滤", muted: true },
    { id: "g4", name: "设计系统评审", detail: "最近消息：昨天 19:05", muted: false },
  ].filter((g) => !query.trim() || g.name.includes(query.trim()))

  const toggleGroup = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]))
  }

  return (
    <div className="vsp-col-feature">
      <div className="vsp-inline-bar">
        <span className="vsp-inline-bar-label">功能页内页场景切换</span>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          {[
            { id: "permission" as const, label: "权限引导向导" },
            { id: "check" as const, label: "环境诊断报告" },
            { id: "excluded" as const, label: "过滤群聊弹层" },
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              className={`vsp-btn is-sm ${submode === item.id ? "is-primary" : ""}`}
              onClick={() => setSubmode(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <header className="vsp-page-head">
        <div className="vsp-page-head-copy">
          <h1 className="vsp-h1">消息助手</h1>
          <p className="vsp-desc">只读归档本机聊天记录，在对话中快速汇总讨论要点与待办事项。</p>
        </div>
        <button type="button" className="vsp-btn">
          <IconSettings size={14} />
          设置
        </button>
      </header>

      {submode === "permission" && (
        <div className="vsp-card vsp-card-divided">
          <div className="vsp-row" style={{ alignItems: "flex-start", padding: "18px 20px" }}>
            <div className="vsp-feature-badge">
              <IconShieldLock size={19} />
            </div>
            <div className="vsp-row-body">
              <div className="vsp-row-title" style={{ fontSize: 14, fontWeight: 600 }}>需要授予「完全磁盘访问」权限</div>
              <div className="vsp-row-desc" style={{ marginTop: 3 }}>
                macOS 要求授权后才能只读访问本机客户端归档目录；原始文件始终只读，不会改动或注入客户端。
              </div>
            </div>
            <button type="button" className="vsp-btn is-sm" onClick={() => setSubmode("check")}>
              <IconStethoscope size={14} />
              检查环境
            </button>
          </div>

          <ol className="vsp-steps">
            <li className="vsp-step">
              <div className="vsp-step-axis">
                <span className="vsp-step-dot is-active">1</span>
                <span className="vsp-step-line" />
              </div>
              <div className="vsp-step-body" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                <span className="vsp-step-title">前往系统设置 · 隐私与安全性 · 完全磁盘访问</span>
                <button type="button" className="vsp-btn is-primary is-sm">
                  <IconExternalLink size={13} />
                  打开系统设置
                </button>
              </div>
            </li>
            <li className="vsp-step">
              <div className="vsp-step-axis">
                <span className="vsp-step-dot is-pending">2</span>
                <span className="vsp-step-line" />
              </div>
              <div className="vsp-step-body">
                <span className="vsp-step-title is-pending">在应用列表中找到 FtAi 并打开开关</span>
              </div>
            </li>
            <li className="vsp-step">
              <div className="vsp-step-axis">
                <span className="vsp-step-dot is-pending">3</span>
              </div>
              <div className="vsp-step-body" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                <span className="vsp-step-title is-pending">授权后返回此处点击重试，或按系统提示重新打开应用</span>
                <button type="button" className="vsp-btn is-sm">
                  <IconRefresh size={13} />
                  重试检查
                </button>
              </div>
            </li>
          </ol>

          <div className="vsp-row" style={{ justifyContent: "flex-end", padding: "12px 20px" }}>
            <button type="button" className="vsp-btn is-ghost is-sm">取消开启</button>
          </div>
        </div>
      )}

      {submode === "check" && (
        <div className="vsp-card vsp-card-divided">
          <div className="vsp-row" style={{ padding: "16px 20px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1 }}>
              <span className="vsp-status-dot is-warn" />
              <div className="vsp-row-body">
                <div className="vsp-row-title" style={{ fontWeight: 600 }}>环境检查发现 1 项待处理</div>
                <div className="vsp-row-desc">以下检查完全在本地只读执行，不会上传任何聊天内容。</div>
              </div>
            </div>
            <button type="button" className="vsp-btn is-sm">
              <IconRefresh size={13} />
              重新检查
            </button>
          </div>

          {[
            { status: "passed" as const, title: "客户端版本", desc: "已检测到兼容版本 v4.1.6" },
            { status: "failed" as const, title: "本地数据目录权限", desc: "当前进程尚未获得完全磁盘访问权限，无法读取归档目录。", action: "打开系统设置" },
            { status: "skipped" as const, title: "会话与索引探测", desc: "前置权限未通过，暂未执行" },
          ].map((item) => (
            <div key={item.title} className="vsp-row" style={{ padding: "13px 20px" }}>
              {item.status === "passed" ? (
                <IconCheck size={16} style={{ color: "var(--vsp-success)", flexShrink: 0 }} />
              ) : item.status === "failed" ? (
                <IconX size={16} style={{ color: "var(--vsp-danger)", flexShrink: 0 }} />
              ) : (
                <IconMinus size={16} style={{ color: "var(--vsp-faint-fg)", flexShrink: 0 }} />
              )}
              <div className="vsp-row-body">
                <div className="vsp-row-title">{item.title}</div>
                <div className="vsp-row-desc">{item.desc}</div>
              </div>
              {item.action && (
                <button type="button" className="vsp-btn is-sm">
                  <IconExternalLink size={13} />
                  {item.action}
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {submode === "excluded" && (
        <div className="vsp-modal-backdrop">
          <div className="vsp-modal-card" role="dialog" aria-label="选择要过滤的群聊">
            <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}>
              <div>
                <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>选择要过滤的群聊</h2>
                <p className="vsp-row-desc" style={{ marginTop: 4 }}>勾选的群聊不再进入本地归档，取消勾选后可重新补回近期记录。</p>
              </div>
              <button type="button" className="vsp-btn is-icon" style={{ width: 26, height: 26 }} aria-label="关闭">
                <IconX size={15} />
              </button>
            </div>

            <div style={{ position: "relative", marginTop: 14 }}>
              <IconSearch size={14} className="vsp-search-icon" />
              <input
                className="vsp-input vsp-search-input"
                placeholder="搜索 4 个群聊…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>

            <div className="vsp-card vsp-card-divided" style={{ marginTop: 12, borderRadius: isModern ? 12 : 10 }}>
              {groups.map((g) => {
                const locked = g.muted
                const checked = locked || selectedIds.includes(g.id)
                return (
                  <button
                    key={g.id}
                    type="button"
                    disabled={locked}
                    className={`vsp-row ${locked ? "" : "is-clickable"}`}
                    style={{ width: "100%", border: 0, background: "transparent", textAlign: "left", padding: "10px 14px", cursor: locked ? "not-allowed" : "pointer" }}
                    onClick={() => !locked && toggleGroup(g.id)}
                  >
                    <span className={`vsp-checkbox ${checked ? "is-checked" : ""} ${locked ? "is-locked" : ""}`}>
                      {checked && <IconCheck size={11} stroke={2.6} />}
                    </span>
                    <span className="vsp-monogram">{g.name.slice(0, 1)}</span>
                    <div className="vsp-row-body">
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <span className="vsp-row-title">{g.name}</span>
                        {g.muted && (
                          <span className="vsp-pill-badge">
                            <IconBellOff size={11} />
                            免打扰
                          </span>
                        )}
                      </div>
                      <div className="vsp-row-desc">{g.detail}</div>
                    </div>
                  </button>
                )
              })}
            </div>

            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginTop: 16 }}>
              <span className="vsp-row-desc" style={{ marginTop: 0 }}>
                已手动选择 {selectedIds.length} 个 · 免打扰自动过滤 1 个
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <button type="button" className="vsp-btn">取消</button>
                <button type="button" className="vsp-btn is-primary">保存</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/* ── 整窗壳层装配 ──────────────────────────────────────────────────────────────── */

export function SubpagesMockWindow({
  variant,
  tab,
  onSelectTab,
}: {
  variant: SubpageSliceVariant
  tab: SubpageSliceTabId
  onSelectTab: (tab: SubpageSliceTabId) => void
}) {
  const isCapability =
    tab === "ts-plugin-detail" ||
    tab === "pack-detail" ||
    tab === "skill-detail" ||
    tab === "mcp-detail" ||
    tab === "mcp-editor"

  const capCrumbMap: Record<string, { activeTab: string; leaf: string }> = {
    "ts-plugin-detail": { activeTab: "插件", leaf: "知识网络索引" },
    "pack-detail": { activeTab: "能力包", leaf: "代码审查套件" },
    "skill-detail": { activeTab: "技能", leaf: "变更差异审查" },
    "mcp-detail": { activeTab: "MCP", leaf: "Context7 文档服务" },
    "mcp-editor": { activeTab: "MCP", leaf: "添加 MCP 服务" },
  }

  return (
    <div className="vsp-shell" data-variant={variant}>
      <div className="vsp-topbar">
        <div className="vsp-traffic" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
        <div className="vsp-nav-arrows" aria-hidden="true">
          <span className="vsp-nav-arrow"><IconChevronLeft size={15} /></span>
          <span className="vsp-nav-arrow" style={{ opacity: 0.45 }}><IconArrowRight size={14} /></span>
        </div>

        <div className="vsp-topbar-path">
          {isCapability ? (
            <>
              {(
                [
                  ["插件", "ts-plugin-detail"],
                  ["能力包", "pack-detail"],
                  ["技能", "skill-detail"],
                  ["MCP", "mcp-detail"],
                ] as const
              ).map(([label, target]) => (
                <button
                  key={label}
                  type="button"
                  className={`vsp-topbar-tab ${capCrumbMap[tab]?.activeTab === label ? "is-active" : ""}`}
                  onClick={() => onSelectTab(target)}
                >
                  {label}
                </button>
              ))}
              <IconChevronRight size={14} className="vsp-crumb-sep" />
              <span className="vsp-crumb-current">{capCrumbMap[tab]?.leaf}</span>
            </>
          ) : tab === "device-subpages" ? (
            <>
              <span className="vsp-topbar-tab is-active">设备</span>
              <IconChevronRight size={14} className="vsp-crumb-sep" />
              <span className="vsp-crumb-current">添加设备 / 接入服务器</span>
            </>
          ) : (
            <>
              <span className="vsp-topbar-tab is-active">消息助手</span>
              <IconChevronRight size={14} className="vsp-crumb-sep" />
              <span className="vsp-crumb-current">引导向导与弹层</span>
            </>
          )}
        </div>

        <span className="vsp-topbar-meta">
          {variant === "pure-modern" ? "纯白现代版 · 内页" : "现状基准 · 内页"}
        </span>
      </div>

      <div className="vsp-body">
        <aside className="vsp-rail" aria-label="导航栏">
          <button type="button" className="vsp-rail-btn" title="首页" aria-label="首页">
            <IconHome size={18} />
          </button>
          <button
            type="button"
            className={`vsp-rail-btn ${isCapability ? "is-active" : ""}`}
            title="能力中心内页"
            aria-label="能力中心内页"
            onClick={() => onSelectTab("ts-plugin-detail")}
          >
            <IconPuzzle size={18} />
          </button>
          <button
            type="button"
            className={`vsp-rail-btn ${tab === "device-subpages" ? "is-active" : ""}`}
            title="设备内页"
            aria-label="设备内页"
            onClick={() => onSelectTab("device-subpages")}
          >
            <IconDevices size={18} />
          </button>
          <button
            type="button"
            className={`vsp-rail-btn ${tab === "feature-subpages" ? "is-active" : ""}`}
            title="功能页内页"
            aria-label="功能页内页"
            onClick={() => onSelectTab("feature-subpages")}
          >
            <IconMessageCircle size={18} />
          </button>
          <div style={{ flex: 1 }} />
          <button type="button" className="vsp-rail-btn" title="设置" aria-label="设置">
            <IconSettings size={18} />
          </button>
        </aside>

        <main className="vsp-stage">
          {tab === "ts-plugin-detail" && <TsPluginDetailView variant={variant} />}
          {tab === "pack-detail" && <PackDetailView variant={variant} />}
          {tab === "skill-detail" && <SkillDetailView variant={variant} />}
          {tab === "mcp-detail" && <McpDetailView variant={variant} />}
          {tab === "mcp-editor" && <McpEditorView variant={variant} />}
          {tab === "device-subpages" && <DeviceSubpagesView variant={variant} />}
          {tab === "feature-subpages" && <FeatureSubpagesView variant={variant} />}
        </main>
      </div>
    </div>
  )
}
