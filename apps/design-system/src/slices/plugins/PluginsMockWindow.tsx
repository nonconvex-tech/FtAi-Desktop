import {
  IconApps,
  IconArrowLeft,
  IconArrowRight,
  IconBellRinging,
  IconBrandWechat,
  IconChecklist,
  IconChevronDown,
  IconChevronUp,
  IconCircleArrowUp,
  IconClock,
  IconDeviceLaptop,
  IconDeviceMobile,
  IconDevices,
  IconDots,
  IconExternalLink,
  IconHome,
  IconKey,
  IconMessageReply,
  IconMessages,
  IconPaperclip,
  IconPencil,
  IconPlayerPause,
  IconPlayerPlay,
  IconPlugConnectedX,
  IconPlus,
  IconPuzzle,
  IconQrcode,
  IconRefresh,
  IconSearch,
  IconServer,
  IconSettings,
  IconShieldCheck,
  IconShieldLock,
  IconSparkles,
  IconTrendingUp,
  IconX,
} from "@tabler/icons-react"
import { useState, type ReactNode } from "react"
import {
  CHAT_SYNC_CONVERSATIONS,
  INSTALLED_PACKS,
  INSTALLED_TS_PLUGINS,
  MARKET_PACKS,
  MARKET_TS_PLUGINS,
  MOCK_MCP_SERVERS,
  MOCK_SKILLS,
  TEAM_IM_CONVERSATIONS,
  type MockConversation,
  type PluginSliceTabId,
  type PluginSliceVariant,
} from "./types"
import "./plugins-slice.css"

function cx(...classes: Array<string | false | null | undefined>) {
  return classes.filter(Boolean).join(" ")
}

const QR_PATTERN = [
  1, 1, 1, 0, 1,
  1, 0, 1, 1, 0,
  1, 1, 1, 0, 1,
  0, 1, 0, 1, 1,
  1, 0, 1, 1, 1,
]

function SliceSwitch({ checked, onChange, label }: { checked: boolean; onChange: (next: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="vps-switch"
      onClick={(e) => {
        e.stopPropagation()
        onChange(!checked)
      }}
    >
      <span className="vps-switch-thumb" aria-hidden="true" />
    </button>
  )
}

function SearchBox({ value, placeholder, onChange }: { value: string; placeholder: string; onChange: (v: string) => void }) {
  return (
    <div className="vps-search">
      <IconSearch size={15} className="vps-search-icon" />
      <input
        type="text"
        className="vps-search-input"
        value={value}
        placeholder={placeholder}
        aria-label={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
      {value && (
        <button type="button" className="vps-search-clear" aria-label="清空搜索" onClick={() => onChange("")}>
          <IconX size={14} />
        </button>
      )}
    </div>
  )
}

function FilterBar<T extends string>({
  items,
  value,
  onChange,
}: {
  items: { id: T; label: string; count?: number }[]
  value: T
  onChange: (next: T) => void
}) {
  return (
    <div className="vps-filters" role="tablist">
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          aria-selected={item.id === value}
          className={cx("vps-filter-pill", item.id === value && "is-selected")}
          onClick={() => onChange(item.id)}
        >
          <span>{item.label}</span>
          {item.count !== undefined && <span className="vps-filter-count">{item.count}</span>}
        </button>
      ))}
    </div>
  )
}

function PluginGlyph({
  monogram,
  tone,
  dim = false,
}: {
  monogram: string
  tone: string
  dim?: boolean
}) {
  return (
    <span
      className={cx("vps-glyph", dim && "is-dim")}
      style={{
        background: `color-mix(in srgb, ${tone} 12%, transparent)`,
        color: tone,
        border: `1px solid color-mix(in srgb, ${tone} 20%, transparent)`,
      }}
      aria-hidden="true"
    >
      {monogram}
    </span>
  )
}

/* ── 1. 插件中心（TsPluginCenter） ──────────────────────────────────────── */

function TsPluginsView({ variant }: { variant: PluginSliceVariant }) {
  const isBaseline = variant === "baseline"
  const [query, setQuery] = useState("")
  const [enabledMap, setEnabledMap] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(INSTALLED_TS_PLUGINS.map((p) => [p.id, p.enabled])),
  )
  const kw = query.trim().toLowerCase()
  const installed = INSTALLED_TS_PLUGINS.filter(
    (p) => !kw || p.name.toLowerCase().includes(kw) || p.description.toLowerCase().includes(kw),
  )
  const marketGroups = ["精选插件", "办公协作", "研发效率"]
    .map((cat) => ({
      cat,
      items: MARKET_TS_PLUGINS.filter(
        (p) => p.category === cat && (!kw || p.name.toLowerCase().includes(kw) || p.description.toLowerCase().includes(kw)),
      ),
    }))
    .filter((g) => g.items.length > 0)

  return (
    <div className="vps-col is-center">
      <header className="vps-heading">
        <div className="vps-heading-copy">
          <div className="vps-heading-row">
            <h1 className="vps-heading-title">插件</h1>
            <span className="vps-heading-suffix vps-tabular">已启用 2 / 3 · 1 个可更新</span>
          </div>
          <p className="vps-heading-desc">为 FtAi 扩展新的界面视图、本地连接器与团队协作能力。</p>
        </div>
        <div className="vps-heading-actions">
          <button type="button" className="vps-btn is-ghost is-icon" aria-label="刷新插件列表">
            <IconRefresh size={16} />
          </button>
          <button type="button" className="vps-btn is-primary">
            <span>添加</span>
            <IconChevronDown size={14} />
          </button>
        </div>
      </header>

      <SearchBox value={query} placeholder="搜索已安装插件或插件市场" onChange={setQuery} />

      <section className="vps-section">
        <div className={cx("vps-section-head", isBaseline && "is-baseline-ruled")}>
          <h2 className="vps-section-title">
            已安装
            <span className="vps-section-count">{installed.length}</span>
          </h2>
          <button type="button" className="vps-btn is-sm is-update">
            <IconCircleArrowUp size={14} />
            <span>全部更新（1）</span>
          </button>
        </div>

        {isBaseline ? (
          <div className="vps-baseline-bare-list">
            {installed.map((plugin) => {
              const checked = enabledMap[plugin.id] ?? plugin.enabled
              return (
                <div key={plugin.id} className="vps-baseline-bare-row">
                  <PluginGlyph monogram={plugin.monogram} tone={plugin.tone} dim={!checked} />
                  <div className="vps-row-body">
                    <div className="vps-row-title-line">
                      <span className="vps-row-title">{plugin.name}</span>
                      <span className="vps-row-meta vps-tabular">v{plugin.version}</span>
                      {plugin.origin === "official" && <span className="vps-baseline-chip is-brand">官方</span>}
                    </div>
                    <p className="vps-row-desc">{plugin.description}</p>
                  </div>
                  <div className="vps-row-actions">
                    {plugin.updateVersion && (
                      <button type="button" className="vps-btn is-sm is-update">
                        <IconCircleArrowUp size={14} />
                        更新
                      </button>
                    )}
                    <SliceSwitch
                      checked={checked}
                      label={`切换 ${plugin.name}`}
                      onChange={(next) => setEnabledMap((m) => ({ ...m, [plugin.id]: next }))}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="vps-card">
            {installed.map((plugin) => {
              const checked = enabledMap[plugin.id] ?? plugin.enabled
              return (
                <div key={plugin.id} className="vps-row is-interactive">
                  <div className="vps-row-main">
                    <PluginGlyph monogram={plugin.monogram} tone={plugin.tone} dim={!checked} />
                    <div className="vps-row-body">
                      <div className="vps-row-title-line">
                        <span className="vps-row-title">{plugin.name}</span>
                        <span className="vps-row-meta vps-mono vps-tabular">v{plugin.version}</span>
                        {plugin.updateVersion && (
                          <span className="vps-row-meta vps-tabular" style={{ color: "var(--vps-brand-fg)" }}>
                            可更新至 v{plugin.updateVersion}
                          </span>
                        )}
                      </div>
                      <p className="vps-row-desc">{plugin.description}</p>
                    </div>
                  </div>
                  <div className="vps-row-actions">
                    {plugin.updateVersion && (
                      <button type="button" className="vps-btn is-sm is-update">
                        <IconCircleArrowUp size={14} stroke={1.9} />
                        <span>更新</span>
                      </button>
                    )}
                    <SliceSwitch
                      checked={checked}
                      label={`切换 ${plugin.name}`}
                      onChange={(next) => setEnabledMap((m) => ({ ...m, [plugin.id]: next }))}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {marketGroups.map(({ cat, items }) => (
        <section key={cat} className="vps-section">
          <div className="vps-section-head">
            <h2 className="vps-section-title">
              {cat}
              <span className="vps-section-count">{items.length}</span>
            </h2>
          </div>

          {isBaseline ? (
            <div className="vps-baseline-market-grid">
              {items.map((plugin) => (
                <div key={plugin.id} className="vps-baseline-market-item">
                  <div className="vps-row-main">
                    <PluginGlyph monogram={plugin.monogram} tone={plugin.tone} />
                    <div className="vps-row-body">
                      <div className="vps-row-title-line">
                        <span className="vps-row-title">{plugin.name}</span>
                        {plugin.origin === "official" && <span className="vps-baseline-chip is-brand">官方</span>}
                      </div>
                      <p className="vps-row-desc">{plugin.description}</p>
                    </div>
                  </div>
                  {plugin.status === "updateAvailable" ? (
                    <button type="button" className="vps-btn is-sm is-update">
                      <IconCircleArrowUp size={13} />
                      更新
                    </button>
                  ) : (
                    <button type="button" className="vps-btn is-sm is-baseline-install">
                      安装
                    </button>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="vps-card-grid">
              {items.map((plugin) => (
                <div key={plugin.id} className="vps-card-grid-cell">
                  <div className="vps-row-main">
                    <PluginGlyph monogram={plugin.monogram} tone={plugin.tone} />
                    <div className="vps-row-body">
                      <div className="vps-row-title-line">
                        <span className="vps-row-title">{plugin.name}</span>
                        {plugin.origin === "official" && <span className="vps-row-meta">官方</span>}
                      </div>
                      <p className="vps-row-desc">{plugin.description}</p>
                    </div>
                  </div>
                  {plugin.status === "updateAvailable" ? (
                    <button type="button" className="vps-btn is-sm is-update">
                      <IconCircleArrowUp size={14} stroke={1.9} />
                      <span>更新</span>
                    </button>
                  ) : (
                    <button type="button" className="vps-btn is-sm is-outline">
                      安装
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      ))}
    </div>
  )
}

/* ── 2. 能力包中心（PluginCenter） ──────────────────────────────────────── */

function PacksView({ variant }: { variant: PluginSliceVariant }) {
  const isBaseline = variant === "baseline"
  const [query, setQuery] = useState("")
  const [cat, setCat] = useState("all")
  const [enabledMap, setEnabledMap] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(INSTALLED_PACKS.map((p) => [p.id, p.enabled])),
  )
  const kw = query.trim().toLowerCase()
  const installed = INSTALLED_PACKS.filter(
    (p) => !kw || p.name.toLowerCase().includes(kw) || p.description.toLowerCase().includes(kw),
  )
  const market = MARKET_PACKS.filter((p) => {
    if (cat === "featured" && !p.featured) return false
    if (cat === "finance" && p.category !== "金融投研") return false
    if (cat === "dev" && p.category !== "研发工程") return false
    if (cat === "doc" && p.category !== "文档协作") return false
    return !kw || p.name.toLowerCase().includes(kw) || p.description.toLowerCase().includes(kw)
  })

  return (
    <div className="vps-col is-center">
      <header className="vps-heading">
        <div className="vps-heading-copy">
          <div className="vps-heading-row">
            <h1 className="vps-heading-title">能力包</h1>
            <span className="vps-heading-suffix vps-tabular">
              已启用 3 / 4 · <span style={{ color: "var(--vps-brand-fg)" }}>1 个可更新</span>
            </span>
          </div>
          <p className="vps-heading-desc">成套安装技能与 MCP 服务，让 FtAi 快速具备垂直领域工作流。</p>
        </div>
        <div className="vps-heading-actions">
          <button type="button" className="vps-btn is-ghost is-icon" aria-label="刷新能力包">
            <IconRefresh size={16} />
          </button>
          <button type="button" className="vps-btn is-primary">
            <IconPlus size={14} />
            <span>添加</span>
          </button>
        </div>
      </header>

      <SearchBox value={query} placeholder="搜索能力包名称、标签或描述" onChange={setQuery} />

      <section className="vps-section">
        <div className={cx("vps-section-head", isBaseline && "is-baseline-ruled")}>
          <h2 className="vps-section-title">
            已安装
            <span className="vps-section-count">{installed.length}</span>
          </h2>
        </div>

        {isBaseline ? (
          <div className="vps-baseline-pack-grid">
            {installed.map((pack) => {
              const checked = enabledMap[pack.id] ?? pack.enabled
              return (
                <div key={pack.id} className="vps-baseline-pack-card">
                  <PluginGlyph monogram={pack.monogram} tone={pack.tone} dim={!checked} />
                  <div className="vps-row-body">
                    <div className="vps-row-title-line">
                      <span className="vps-row-title">{pack.name}</span>
                      <span className="vps-row-meta vps-mono vps-tabular">v{pack.version}</span>
                      {pack.builtin && <span className="vps-tag is-neutral">内置</span>}
                    </div>
                    <p className="vps-row-desc">{pack.description}</p>
                    <div className="vps-row-meta" style={{ marginTop: 8, display: "flex", gap: 10 }}>
                      <span>{pack.skills} 个技能</span>
                      {pack.mcp > 0 && <span>{pack.mcp} 个 MCP</span>}
                      {pack.updateVersion && <span style={{ color: "var(--vps-success)" }}>可更新至 v{pack.updateVersion}</span>}
                    </div>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 8 }}>
                    <SliceSwitch
                      checked={checked}
                      label={`切换 ${pack.name}`}
                      onChange={(next) => setEnabledMap((m) => ({ ...m, [pack.id]: next }))}
                    />
                    {pack.updateVersion && (
                      <button type="button" className="vps-btn is-sm is-update">
                        更新
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="vps-card-grid">
            {installed.map((pack) => {
              const checked = enabledMap[pack.id] ?? pack.enabled
              const meta = [
                `${pack.skills} 个技能`,
                pack.mcp > 0 ? `${pack.mcp} 个 MCP` : "",
                pack.builtin ? "内置" : "",
              ]
                .filter(Boolean)
                .join(" · ")
              return (
                <div key={pack.id} className="vps-pack-cell">
                  <div className="vps-pack-cell-top">
                    <div className="vps-row-main" style={{ alignItems: "flex-start" }}>
                      <PluginGlyph monogram={pack.monogram} tone={pack.tone} dim={!checked} />
                      <div className="vps-row-body">
                        <div className="vps-row-title-line">
                          <span className="vps-row-title">{pack.name}</span>
                          <span className="vps-row-meta vps-mono vps-tabular">v{pack.version}</span>
                        </div>
                        <p className="vps-row-desc">{pack.description}</p>
                      </div>
                    </div>
                    <SliceSwitch
                      checked={checked}
                      label={`切换 ${pack.name}`}
                      onChange={(next) => setEnabledMap((m) => ({ ...m, [pack.id]: next }))}
                    />
                  </div>
                  <div className="vps-pack-cell-foot">
                    <span className="vps-row-meta vps-tabular">{meta}</span>
                    {pack.updateVersion && (
                      <button
                        type="button"
                        className="vps-btn is-xs is-update vps-tabular"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <IconCircleArrowUp size={13} stroke={1.9} />
                        <span>更新至 v{pack.updateVersion}</span>
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      <section className="vps-section" style={isBaseline ? { borderTop: "1px solid var(--vps-card-border)", paddingTop: 24 } : undefined}>
        <div className="vps-section-head">
          <h2 className="vps-section-title">探索能力包市场</h2>
        </div>
        <FilterBar
          value={cat}
          onChange={setCat}
          items={[
            { id: "all", label: "全部", count: MARKET_PACKS.length },
            { id: "featured", label: "精选", count: 3 },
            { id: "finance", label: "金融投研", count: 2 },
            { id: "dev", label: "研发工程", count: 1 },
            { id: "doc", label: "文档协作", count: 1 },
          ]}
        />

        {isBaseline ? (
          <div className="vps-baseline-market-grid">
            {market.map((pack) => (
              <div key={pack.id} className="vps-baseline-market-item">
                <div className="vps-row-main">
                  <PluginGlyph monogram={pack.monogram} tone={pack.tone} />
                  <div className="vps-row-body">
                    <div className="vps-row-title-line">
                      <span className="vps-row-title">{pack.name}</span>
                      {pack.featured && <span className="vps-tag is-brand">精选</span>}
                    </div>
                    <p className="vps-row-desc">{pack.description}</p>
                    <p className="vps-row-meta" style={{ margin: "2px 0 0" }}>
                      {pack.skills} 个技能 · {pack.author}
                    </p>
                  </div>
                </div>
                {pack.status === "updateAvailable" ? (
                  <button type="button" className="vps-btn is-sm is-update">
                    <IconCircleArrowUp size={14} stroke={1.9} />
                    <span>更新</span>
                  </button>
                ) : (
                  <button type="button" className="vps-btn is-sm is-baseline-install">
                    安装
                  </button>
                )}
              </div>
            ))}
          </div>
        ) : (
          <div className="vps-card-grid">
            {market.map((pack) => (
              <div key={pack.id} className="vps-card-grid-cell">
                <div className="vps-row-main">
                  <PluginGlyph monogram={pack.monogram} tone={pack.tone} />
                  <div className="vps-row-body">
                    <div className="vps-row-title-line">
                      <span className="vps-row-title">{pack.name}</span>
                      {pack.featured && <span className="vps-row-meta" style={{ color: "var(--vps-brand-fg)" }}>精选</span>}
                    </div>
                    <p className="vps-row-desc">{pack.description}</p>
                    <p className="vps-row-meta vps-tabular" style={{ margin: "3px 0 0" }}>
                      {pack.skills} 个技能{pack.mcp > 0 ? ` · ${pack.mcp} 个 MCP` : ""} · {pack.author}
                    </p>
                  </div>
                </div>
                {pack.status === "updateAvailable" ? (
                  <button type="button" className="vps-btn is-sm is-update">
                    <IconCircleArrowUp size={14} stroke={1.9} />
                    <span>更新</span>
                  </button>
                ) : (
                  <button type="button" className="vps-btn is-sm is-outline">
                    安装
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

/* ── 3. 技能中心（SkillCenter） ─────────────────────────────────────────── */

function SkillsView({ variant }: { variant: PluginSliceVariant }) {
  const isBaseline = variant === "baseline"
  const [query, setQuery] = useState("")
  const [scope, setScope] = useState<"all" | "user" | "repo" | "pack">("all")
  const [enabledMap, setEnabledMap] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(MOCK_SKILLS.map((s) => [s.id, s.enabled])),
  )
  const kw = query.trim().toLowerCase()
  const filtered = MOCK_SKILLS.filter((s) => {
    if (scope !== "all" && s.scope !== scope) return false
    return !kw || s.name.toLowerCase().includes(kw) || s.command.toLowerCase().includes(kw) || s.description.toLowerCase().includes(kw)
  })

  return (
    <div className="vps-col is-center">
      <header className="vps-heading">
        <div className="vps-heading-copy">
          <div className="vps-heading-row">
            <h1 className="vps-heading-title">技能</h1>
            <span className="vps-heading-suffix vps-tabular">已启用 4 / 5</span>
          </div>
          <p className="vps-heading-desc">管理可复用指令与工作流模板，在对话中输入斜杠命令即可触发。</p>
        </div>
        <div className="vps-heading-actions">
          <button type="button" className="vps-btn is-ghost is-icon" aria-label="刷新技能">
            <IconRefresh size={16} />
          </button>
          <button type="button" className="vps-btn is-primary">
            <IconPlus size={14} />
            <span>添加</span>
          </button>
        </div>
      </header>

      <div className="vps-controls-bar">
        <SearchBox value={query} placeholder="搜索技能名称、命令或说明" onChange={setQuery} />
        <FilterBar
          value={scope}
          onChange={setScope}
          items={[
            { id: "all", label: "全部", count: 5 },
            { id: "user", label: "用户", count: 1 },
            { id: "repo", label: "项目", count: 1 },
            { id: "pack", label: "能力包", count: 3 },
          ]}
        />
      </div>

      <div className="vps-card">
        {filtered.map((skill) => {
          const checked = enabledMap[skill.id] ?? skill.enabled
          return (
            <div key={skill.id} className="vps-row is-interactive">
              <div className="vps-row-body">
                <div className="vps-row-title-line">
                  <span className="vps-row-title">{skill.name}</span>
                  <span className="vps-code-chip vps-mono">{skill.command}</span>
                  {isBaseline ? (
                    <span className={cx("vps-tag", skill.fromPack || skill.scope === "repo" ? "is-brand" : "is-neutral")}>
                      {skill.sourceLabel}
                    </span>
                  ) : (
                    <span className="vps-row-meta">{skill.sourceLabel}</span>
                  )}
                </div>
                <p className="vps-row-desc">{skill.description}</p>
              </div>
              <div className="vps-row-actions">
                <SliceSwitch
                  checked={checked}
                  label={`切换 ${skill.name}`}
                  onChange={(next) => setEnabledMap((m) => ({ ...m, [skill.id]: next }))}
                />
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

/* ── 4. MCP 中心（McpCenter） ────────────────────────────────────────────── */

function McpView({ variant }: { variant: PluginSliceVariant }) {
  const isBaseline = variant === "baseline"
  const [query, setQuery] = useState("")
  const [filter, setFilter] = useState<"all" | "ready" | "attention">("all")
  const [enabledMap, setEnabledMap] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(MOCK_MCP_SERVERS.map((s) => [s.id, s.enabled])),
  )
  const kw = query.trim().toLowerCase()
  const filtered = MOCK_MCP_SERVERS.filter((s) => {
    if (filter === "ready" && s.state !== "ready") return false
    if (filter === "attention" && s.state !== "failed" && s.state !== "needsLogin") return false
    return !kw || s.title.toLowerCase().includes(kw) || s.description.toLowerCase().includes(kw)
  })

  return (
    <div className="vps-col is-center">
      <header className="vps-heading">
        <div className="vps-heading-copy">
          <div className="vps-heading-row">
            <h1 className="vps-heading-title">MCP</h1>
            <span className="vps-heading-suffix vps-tabular">
              <span style={{ color: "var(--vps-success)" }}>3 已就绪</span> ·{" "}
              <span style={{ color: "var(--vps-danger)" }}>2 需处理</span> · 32 个工具
            </span>
          </div>
          <p className="vps-heading-desc">连接外部知识库、监控与业务接口，让 FtAi 直接调用受控工具。</p>
        </div>
        <div className="vps-heading-actions">
          <button type="button" className="vps-btn is-ghost is-icon" aria-label="重载 MCP">
            <IconRefresh size={16} />
          </button>
          <button type="button" className="vps-btn is-primary">
            <IconPlus size={14} />
            <span>添加 MCP</span>
          </button>
        </div>
      </header>

      <div className="vps-controls-bar">
        <SearchBox value={query} placeholder="搜索 MCP 名称、地址或工具" onChange={setQuery} />
        <FilterBar
          value={filter}
          onChange={setFilter}
          items={[
            { id: "all", label: "全部", count: 5 },
            { id: "ready", label: "已就绪", count: 3 },
            { id: "attention", label: "需处理", count: 2 },
          ]}
        />
      </div>

      <div className="vps-card">
        {filtered.map((server) => {
          const checked = enabledMap[server.id] ?? server.enabled
          const dotClass = !checked
            ? "is-idle"
            : server.state === "ready"
              ? "is-online"
              : server.state === "needsLogin"
                ? "is-warn"
                : "is-danger"
          const descColor =
            server.state === "needsLogin"
              ? "var(--vps-warn)"
              : server.state === "failed"
                ? "var(--vps-danger)"
                : undefined
          return (
            <div key={server.id} className="vps-row is-interactive">
              <div className="vps-row-main">
                <span className={cx("vps-dot", dotClass)} aria-hidden="true" />
                <div className="vps-row-body">
                  <div className="vps-row-title-line">
                    <span className="vps-row-title">{server.title}</span>
                    {isBaseline ? (
                      <>
                        <span className="vps-code-chip vps-mono">{server.transport}</span>
                        <span
                          className={cx(
                            "vps-tag",
                            server.state === "ready"
                              ? "is-success"
                              : server.state === "needsLogin"
                                ? "is-warn"
                                : "is-danger",
                          )}
                        >
                          {server.statusLabel}
                        </span>
                        {server.tools > 0 && <span className="vps-row-meta vps-tabular">{server.tools} 个工具</span>}
                        {server.fromPack && <span className="vps-tag is-brand">来自 {server.fromPack}</span>}
                      </>
                    ) : (
                      <>
                        {(server.state === "needsLogin" || server.state === "failed") && (
                          <span className={cx("vps-tag", server.state === "needsLogin" ? "is-warn" : "is-danger")}>
                            {server.statusLabel}
                          </span>
                        )}
                        <span className="vps-row-meta vps-tabular">
                          {server.transport}
                          {server.tools > 0 ? ` · ${server.tools} 个工具` : ""}
                          {server.fromPack ? ` · 来自 ${server.fromPack}` : ""}
                        </span>
                      </>
                    )}
                  </div>
                  <p className="vps-row-desc" style={descColor ? { color: descColor } : undefined}>
                    {server.description}
                  </p>
                </div>
              </div>
              <div className="vps-row-actions">
                {checked && server.state === "needsLogin" && (
                  <button type="button" className="vps-btn is-sm is-warn-outline">
                    <IconKey size={13} />
                    登录
                  </button>
                )}
                {checked && server.state === "failed" && (
                  <button type="button" className="vps-btn is-sm is-outline">
                    <IconRefresh size={13} />
                    重试
                  </button>
                )}
                {!server.fromPack && (
                  <button type="button" className="vps-btn is-sm is-ghost">
                    <IconPencil size={13} />
                    编辑
                  </button>
                )}
                <SliceSwitch
                  checked={checked}
                  label={`切换 ${server.title}`}
                  onChange={(next) => setEnabledMap((m) => ({ ...m, [server.id]: next }))}
                />
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

/* ── 5. 设备页（DevicesPage） ────────────────────────────────────────────── */

function DevicesView({ variant }: { variant: PluginSliceVariant }) {
  const isBaseline = variant === "baseline"
  const [subpage, setSubpage] = useState<"main" | "add">("main")
  const [localOn, setLocalOn] = useState(true)
  const [pairingReq, setPairingReq] = useState(true)
  const [qrOpen, setQrOpen] = useState(false)

  if (subpage === "add") {
    return (
      <div className="vps-col is-feature">
        <div>
          {!isBaseline && (
            <button type="button" className="vps-subpage-back" onClick={() => setSubpage("main")}>
              <IconArrowLeft size={14} />
              <span>返回设备</span>
            </button>
          )}
          <header className="vps-heading">
            <div className="vps-heading-copy">
              <h1 className="vps-heading-title">添加设备</h1>
              <p className="vps-heading-desc">添加同一账号下的其他电脑，或接入常驻运行的 Linux 服务器。</p>
            </div>
            {isBaseline && (
              <div className="vps-heading-actions">
                <button type="button" className="vps-btn is-outline" onClick={() => setSubpage("main")}>
                  <IconArrowLeft size={14} />
                  <span>返回设备</span>
                </button>
              </div>
            )}
          </header>
        </div>

        <section className="vps-section">
          <h2 className="vps-section-title">同账号在线设备</h2>
          <div className="vps-card">
            <div className="vps-row">
              <div className="vps-row-main">
                <span className="vps-glyph is-muted">
                  <IconDeviceLaptop size={18} />
                </span>
                <div className="vps-row-body">
                  <div className="vps-row-title-line">
                    <span className="vps-row-title">Mac Studio（工位主机）</span>
                    {isBaseline ? (
                      <>
                        <span className="vps-baseline-chip">macOS · ARM64</span>
                        <span className="vps-baseline-chip vps-mono">v0.1.32</span>
                      </>
                    ) : (
                      <span className="vps-row-meta vps-tabular">macOS · ARM64 · v0.1.32</span>
                    )}
                  </div>
                  <p className="vps-row-desc">当前在线 · 局域网 10.24.16.88</p>
                </div>
              </div>
              <button type="button" className="vps-btn is-sm is-outline" onClick={() => setSubpage("main")}>
                添加
              </button>
            </div>
          </div>
        </section>

        <section className="vps-section">
          <h2 className="vps-section-title">Linux 服务器</h2>
          <div className="vps-card">
            <div className="vps-row">
              <div className="vps-row-body">
                <div className="vps-row-title">接入 Linux 服务器</div>
                <p className="vps-row-desc">在远程开发机或构建机安装无界面守护进程，直接在桌面侧栏管理项目。</p>
              </div>
              <button type="button" className="vps-btn is-brand">
                <IconServer size={14} />
                <span>开始配置</span>
              </button>
            </div>
          </div>
        </section>
      </div>
    )
  }

  return (
    <div className="vps-col is-feature">
      <header className="vps-heading">
        <div className="vps-heading-copy">
          <h1 className="vps-heading-title">设备</h1>
          <p className="vps-heading-desc">通过手机或其他电脑远程使用本机，或在本机接入其他电脑与 Linux 服务器。</p>
        </div>
        <div className="vps-heading-actions">
          <button type="button" className="vps-btn is-brand" onClick={() => setSubpage("add")}>
            <IconPlus size={14} />
            <span>添加设备</span>
          </button>
        </div>
      </header>

      {/* 区块一：本机（被远程控制） */}
      <section className="vps-section">
        <h2 className="vps-section-title">本机（被远程控制）</h2>
        <div className="vps-card">
          <div className="vps-row">
            <div className="vps-row-main">
              <span className="vps-glyph is-muted">
                <IconDeviceLaptop size={18} />
              </span>
              <div className="vps-row-body">
                <div className="vps-row-title-line">
                  <span className="vps-row-title" style={{ fontWeight: 600 }}>
                    MacBook-Pro
                  </span>
                  {isBaseline ? (
                    <>
                      <span className="vps-baseline-chip">macOS · ARM64</span>
                      <span className="vps-baseline-chip vps-mono">v0.1.32</span>
                      <span className="vps-baseline-chip vps-mono">IP 192.168.1.42</span>
                    </>
                  ) : (
                    <span className="vps-row-meta vps-tabular">macOS · ARM64 · v0.1.32 · 192.168.1.42</span>
                  )}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 3, fontSize: 12, color: "var(--vps-muted-fg)" }}>
                  <span className={cx("vps-dot", localOn ? "is-online" : "is-idle")} />
                  <span>{localOn ? "已连接，可远程访问 · 已在线（自 09:15）" : "远程控制未开启"}</span>
                </div>
              </div>
            </div>
            <SliceSwitch checked={localOn} label="允许远程控制本机" onChange={setLocalOn} />
          </div>

          {localOn && (
            <>
              <div>
                <div className="vps-row">
                  <div className="vps-row-main">
                    <IconQrcode size={16} style={{ color: "var(--vps-muted-fg)", flexShrink: 0 }} />
                    <div className="vps-row-body">
                      <div className="vps-row-title">连接新手机</div>
                      {!qrOpen && <p className="vps-row-desc">展开微信小程序码，使用微信扫码连接本机</p>}
                    </div>
                  </div>
                  <button type="button" className="vps-btn is-sm is-outline" onClick={() => setQrOpen((v) => !v)}>
                    <span>{qrOpen ? "收起二维码" : "展开二维码"}</span>
                    {qrOpen ? <IconChevronUp size={13} /> : <IconChevronDown size={13} />}
                  </button>
                </div>
                {qrOpen && (
                  <div className="vps-qr-panel">
                    <div className="vps-qr-box" aria-hidden="true">
                      {QR_PATTERN.map((bit, i) => (
                        <span key={i} className={cx("vps-qr-cell", !bit && "is-off")} />
                      ))}
                    </div>
                    <div className="vps-row-body">
                      <div className="vps-row-title">使用微信扫码，通过 FtAi 小程序远程控制本机</div>
                      <p className="vps-row-desc" style={{ whiteSpace: "normal", marginTop: 4 }}>
                        1. 使用微信扫码并在小程序中发起连接 · 2. 在本机输入 6 位验证码 · 3. 允许后免验证直连
                      </p>
                    </div>
                  </div>
                )}
              </div>

              <div className="vps-row">
                <div className="vps-row-body">
                  <div className="vps-row-title">新设备需要配对确认</div>
                  <p className="vps-row-desc">新设备首次连接时，需在本机输入对方显示的 6 位验证码</p>
                </div>
                <SliceSwitch checked={pairingReq} label="新设备需要配对确认" onChange={setPairingReq} />
              </div>

              {isBaseline ? (
                <>
                  {/* 现状：白卡里套灰盒子 */}
                  <div className="vps-baseline-nested-section">
                    <div className="vps-row-meta" style={{ fontWeight: 550 }}>
                      当前活跃连接（1）
                    </div>
                    <div className="vps-baseline-nested-list">
                      <div className="vps-baseline-nested-item">
                        <span className="vps-glyph is-muted">
                          <IconDeviceMobile size={17} />
                        </span>
                        <div className="vps-row-body">
                          <div className="vps-row-title-line">
                            <span className="vps-row-title">iPhone 16 Pro</span>
                            <span className="vps-baseline-chip">小程序 1.4</span>
                            <span className="vps-baseline-chip is-online">已授权</span>
                          </div>
                          <div className="vps-row-meta vps-tabular" style={{ marginTop: 2 }}>
                            连接于 14:20 · 最近活跃 刚刚 · 正在查看 2 条对话
                          </div>
                        </div>
                        <button type="button" className="vps-btn is-sm is-outline">
                          <IconPlugConnectedX size={13} />
                          断开连接
                        </button>
                      </div>
                    </div>
                  </div>
                  <div className="vps-baseline-nested-section">
                    <div className="vps-row-meta" style={{ fontWeight: 550 }}>
                      已授权设备（2）
                    </div>
                    <div className="vps-baseline-nested-list">
                      {[
                        { name: "iPhone 16 Pro", online: true, meta: "最近连接 刚刚 · 配对于 2026/11/18" },
                        { name: "iPad Pro 13", online: false, meta: "最近连接 3 天前 · 配对于 2026/10/29" },
                      ].map((d) => (
                        <div key={d.name} className="vps-baseline-nested-item">
                          <IconShieldCheck size={16} style={{ color: "var(--vps-muted-fg)", flexShrink: 0 }} />
                          <div className="vps-row-body">
                            <div className="vps-row-title-line">
                              <span className="vps-row-title">{d.name}</span>
                              {d.online && <span className="vps-baseline-chip is-online">在线</span>}
                            </div>
                            <div className="vps-row-meta vps-tabular" style={{ marginTop: 2 }}>
                              {d.meta}
                            </div>
                          </div>
                          <button type="button" className="vps-btn is-sm is-ghost-danger">
                            移除
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                </>
              ) : (
                <>
                  {/* 纯白现代版：消除嵌套灰盒，直接用平层行 + 轻发丝分隔 */}
                  <div>
                    <div className="vps-subhead">当前活跃连接 · 1</div>
                    <div className="vps-row" style={{ paddingTop: 6 }}>
                      <div className="vps-row-main">
                        <span className="vps-glyph is-muted">
                          <IconDeviceMobile size={17} />
                        </span>
                        <div className="vps-row-body">
                          <div className="vps-row-title-line">
                            <span className="vps-row-title">iPhone 16 Pro</span>
                            <span className="vps-row-meta">小程序 1.4 · 已授权</span>
                          </div>
                          <p className="vps-row-desc vps-tabular">连接于 14:20 · 最近活跃 刚刚 · 正在查看 2 条对话</p>
                        </div>
                      </div>
                      <button type="button" className="vps-btn is-sm is-outline">
                        <IconPlugConnectedX size={13} />
                        断开连接
                      </button>
                    </div>
                  </div>

                  <div>
                    <div className="vps-subhead">已授权设备 · 2</div>
                    {[
                      { name: "iPhone 16 Pro", online: true, meta: "最近连接 刚刚 · 配对于 2026/11/18" },
                      { name: "iPad Pro 13", online: false, meta: "最近连接 3 天前 · 配对于 2026/10/29" },
                    ].map((d) => (
                      <div key={d.name} className="vps-row" style={{ paddingBlock: 10 }}>
                        <div className="vps-row-main">
                          <IconShieldCheck size={16} style={{ color: "var(--vps-muted-fg)", flexShrink: 0 }} />
                          <div className="vps-row-body">
                            <div className="vps-row-title-line">
                              <span className="vps-row-title">{d.name}</span>
                              {d.online && (
                                <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11.5, color: "var(--vps-success)" }}>
                                  <span className="vps-dot is-online" />
                                  在线
                                </span>
                              )}
                            </div>
                            <p className="vps-row-desc vps-tabular">{d.meta}</p>
                          </div>
                        </div>
                        <button type="button" className="vps-btn is-sm is-ghost-danger">
                          移除
                        </button>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </section>

      {/* 区块二：远程设备 */}
      <section className="vps-section">
        <div>
          <h2 className="vps-section-title">
            远程设备
            <span className="vps-section-count">2</span>
          </h2>
          <p className="vps-section-desc">本机作为控制端接入的其他电脑与 Linux 服务器，项目与对话会自动并入聊天侧栏。</p>
        </div>
        <div className="vps-card">
          {[
            {
              name: "dev-linux-01",
              icon: IconServer,
              specs: ["Linux · x64", "后台服务", "v0.1.32", "10.24.8.21"],
              online: true,
              status: "在线 · 已连接 6 小时 · 3 个项目 · 8 条对话",
              action: "查看对话",
            },
            {
              name: "Windows-Build-01",
              icon: IconDeviceLaptop,
              specs: ["Windows · x64", "v0.1.32", "10.24.16.52"],
              online: false,
              status: "连接中断，12 秒后自动重试",
              action: "立即重试",
            },
          ].map((dev) => {
            const Icon = dev.icon
            return (
              <div key={dev.name} className="vps-row">
                <div className="vps-row-main">
                  <span className="vps-glyph is-muted">
                    <Icon size={18} />
                  </span>
                  <div className="vps-row-body">
                    <div className="vps-row-title-line">
                      <span className="vps-row-title">{dev.name}</span>
                      {isBaseline ? (
                        dev.specs.map((chip) => (
                          <span key={chip} className={cx("vps-baseline-chip", chip === "后台服务" && "is-brand")}>
                            {chip}
                          </span>
                        ))
                      ) : (
                        <span className="vps-row-meta vps-tabular">{dev.specs.join(" · ")}</span>
                      )}
                    </div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        marginTop: 3,
                        fontSize: 12,
                        color: dev.online ? "var(--vps-muted-fg)" : "var(--vps-warn)",
                      }}
                      className="vps-tabular"
                    >
                      <span className={cx("vps-dot", dev.online ? "is-online" : "is-warn")} />
                      <span>{dev.status}</span>
                    </div>
                  </div>
                </div>
                <div className="vps-row-actions">
                  <button type="button" className="vps-btn is-sm is-outline">
                    {dev.action}
                  </button>
                  <button type="button" className="vps-btn is-icon-sm is-ghost" aria-label="更多操作">
                    <IconDots size={15} />
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      </section>
    </div>
  )
}

/* ── 6 & 7. 企微助手 / 微信助手（FeaturePage 体系） ──────────────────────── */

function MessagingAssistantView({
  kind,
  variant,
}: {
  kind: "teamIm" | "chatSync"
  variant: PluginSliceVariant
}) {
  const isTeamIm = kind === "teamIm"
  const [paused, setPaused] = useState(false)
  const [syncStage, setSyncStage] = useState<"ready" | "permission">("ready")
  const [openConv, setOpenConv] = useState<string | null>(isTeamIm ? "im-1" : null)
  const conversations: MockConversation[] = isTeamIm ? TEAM_IM_CONVERSATIONS : CHAT_SYNC_CONVERSATIONS

  const stats = isTeamIm
    ? [
        { val: "12,486", label: "条消息" },
        { val: "84", label: "个会话" },
        { val: "30 天", label: "2026/11/07 – 2026/12/07" },
      ]
    : [
        { val: "8,942", label: "条消息" },
        { val: "61", label: "个会话" },
        { val: "30 天", label: "2026/11/07 – 2026/12/07" },
      ]

  const prompts = isTeamIm
    ? [
        { icon: IconBellRinging, title: "今天有谁找我" },
        { icon: IconChecklist, title: "这周项目群定了什么" },
        { icon: IconMessageReply, title: "有哪些消息我可能还没回" },
      ]
    : [
        { icon: IconBellRinging, title: "今天有谁找我" },
        { icon: IconChecklist, title: "最近群里讨论定了什么" },
        { icon: IconMessageReply, title: "有哪些消息我可能还没回" },
      ]

  const showPermission = !isTeamIm && syncStage === "permission"

  return (
    <div className="vps-col is-feature">
      <header className="vps-heading">
        <div className="vps-heading-copy">
          <div className="vps-heading-row">
            <h1 className="vps-heading-title">{isTeamIm ? "团队消息助手" : "私信助手"}</h1>
            {!isTeamIm && (
              <div className="vps-demo-state-bar" role="group" aria-label="预览状态切换">
                <button
                  type="button"
                  className={cx("vps-demo-state-btn", syncStage === "ready" && "is-active")}
                  onClick={() => setSyncStage("ready")}
                >
                  运行中
                </button>
                <button
                  type="button"
                  className={cx("vps-demo-state-btn", syncStage === "permission" && "is-active")}
                  onClick={() => setSyncStage("permission")}
                >
                  权限引导态
                </button>
              </div>
            )}
          </div>
          <p className="vps-heading-desc">
            {isTeamIm
              ? "让 FtAi 在对话里查询你本机的团队即时通讯消息。只读，不会代你发消息。"
              : "让 FtAi 在对话里查询你本机的单聊与群聊消息。只读，不会代你发消息。"}
          </p>
        </div>
        <div className="vps-heading-actions">
          <button type="button" className="vps-btn is-outline">
            <IconSettings size={15} />
            <span>设置</span>
          </button>
        </div>
      </header>

      {showPermission ? (
        <section className="vps-card" style={{ padding: 20 }}>
          <div style={{ display: "flex", alignItems: "flex-start", gap: 14 }}>
            <span
              className="vps-glyph"
              style={{
                width: 40,
                height: 40,
                borderRadius: 12,
                background: "var(--vps-brand-bg)",
                color: "var(--vps-brand-fg)",
              }}
            >
              <IconShieldLock size={20} />
            </span>
            <div className="vps-row-body">
              <div className="vps-row-title" style={{ fontWeight: 600 }}>
                还差一步：允许 FtAi 读取本地消息数据
              </div>
              <p className="vps-row-desc" style={{ whiteSpace: "normal", marginTop: 4 }}>
                macOS 要求你手动授权。FtAi 只读取，不会改动客户端的任何内容。
              </p>
            </div>
            <button type="button" className="vps-btn is-sm is-outline">
              检查环境
            </button>
          </div>
          <ol className="vps-steps">
            <li className="vps-step">
              <span className="vps-step-num vps-tabular">1</span>
              <div className="vps-row-body">
                <div className="vps-row-title">打开「完全磁盘访问」设置</div>
              </div>
              <button type="button" className="vps-btn is-sm is-brand">
                <IconExternalLink size={14} />
                打开系统设置
              </button>
            </li>
            <li className="vps-step">
              <span className="vps-step-num vps-tabular">2</span>
              <div className="vps-row-body">
                <div className="vps-row-title">在列表里打开 FtAi 的开关；列表里没有时，点 + 手动添加</div>
              </div>
            </li>
            <li className="vps-step">
              <span className="vps-step-num vps-tabular">3</span>
              <div className="vps-row-body">
                <div className="vps-row-title">系统提示时选择退出并重新打开，然后回到这里重试</div>
              </div>
              <button type="button" className="vps-btn is-sm is-outline" onClick={() => setSyncStage("ready")}>
                <IconRefresh size={14} />
                重试
              </button>
            </li>
          </ol>
        </section>
      ) : (
        <>
          {/* FeatureStatus + FeatureStats 合一纯白卡 */}
          <section className="vps-card">
            <div className="vps-row">
              <div className="vps-row-main">
                <span className={cx("vps-dot", paused ? "is-idle" : "is-online")} />
                <div className="vps-row-body">
                  <div className="vps-row-title">{paused ? "已暂停" : "运行正常"}</div>
                  <p className="vps-row-desc vps-tabular">
                    {paused
                      ? "不再读取新消息，FtAi 仍可查询已保存的内容。"
                      : `${isTeamIm ? "林夏（示例团队）" : "林夏"} · 更新于 15:28`}
                  </p>
                </div>
              </div>
              <button type="button" className="vps-btn is-outline" onClick={() => setPaused((v) => !v)}>
                {paused ? <IconPlayerPlay size={14} /> : <IconPlayerPause size={14} />}
                <span>{paused ? "恢复读取" : "暂停读取"}</span>
              </button>
            </div>
            <div className="vps-feature-stats">
              {stats.map((s) => (
                <div key={s.label} className="vps-feature-stat">
                  <span className="vps-feature-stat-val">{s.val}</span>
                  <span className="vps-feature-stat-label vps-tabular">{s.label}</span>
                </div>
              ))}
            </div>
          </section>

          {/* FeatureTiles：问问 FtAi */}
          <section className="vps-section">
            <h2 className="vps-section-title">问问 FtAi</h2>
            <div className="vps-tiles">
              {prompts.map(({ icon: Icon, title }) => (
                <button key={title} type="button" className="vps-tile">
                  <Icon size={18} className="vps-tile-icon" />
                  <span className="vps-tile-title">{title}</span>
                </button>
              ))}
            </div>
          </section>

          {/* 近期消息列表 */}
          <section className="vps-section">
            <div>
              <h2 className="vps-section-title">近期消息</h2>
              <p className="vps-section-desc">最近 7 天，最多 20 条。只在这里显示，不会发给模型。</p>
            </div>
            <div className="vps-card">
              {conversations.map((conv) => {
                const open = openConv === conv.id
                return (
                  <div key={conv.id}>
                    <button
                      type="button"
                      className="vps-conv-trigger"
                      aria-expanded={open}
                      onClick={() => setOpenConv(open ? null : conv.id)}
                    >
                      <span className="vps-monogram">{conv.title[0]}</span>
                      <span className="vps-row-body">
                        <span className="vps-row-title" style={{ display: "block" }}>
                          {conv.title}
                        </span>
                        {!open && (
                          <span className="vps-row-desc" style={{ display: "block" }}>
                            {conv.sender !== conv.title ? `${conv.sender}：${conv.preview}` : conv.preview}
                          </span>
                        )}
                      </span>
                      <span
                        className="vps-row-meta vps-tabular"
                        style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4, flexShrink: 0 }}
                      >
                        <span>{conv.time}</span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                          {conv.messages.length > 1 && conv.messages.length}
                          <IconChevronDown
                            size={14}
                            style={{ transform: open ? "rotate(180deg)" : undefined, transition: "transform 140ms ease" }}
                          />
                        </span>
                      </span>
                    </button>
                    {open && (
                      <div className="vps-conv-expanded">
                        {conv.messages.map((msg) => (
                          <article key={msg.id}>
                            <div className="vps-conv-msg-head">
                              <span style={{ fontWeight: 550, color: "var(--vps-fg)" }}>{msg.sender}</span>
                              <span className="vps-row-meta vps-tabular">{msg.time}</span>
                            </div>
                            <p className="vps-conv-msg-text">{msg.text}</p>
                            {msg.attachment && (
                              <span className="vps-conv-attachment">
                                <IconPaperclip size={13} />
                                {msg.attachment}
                              </span>
                            )}
                          </article>
                        ))}
                        <div>
                          <button type="button" className="vps-btn is-sm is-outline">
                            <IconSparkles size={13} />
                            <span>让 FtAi 总结这个会话</span>
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </section>
        </>
      )}

      {/* 仅供底部对比参考，消除未使用 variant 告警 */}
      <span data-variant-marker={variant} style={{ display: "none" }} />
    </div>
  )
}

/* ── 整窗外壳：46px 图标 Rail + 顶栏导航 + 纯白舞台 ─────────────────────── */

export function PluginsMockWindow({
  variant,
  tab,
  onSelectTab,
}: {
  variant: PluginSliceVariant
  tab: PluginSliceTabId
  onSelectTab: (next: PluginSliceTabId) => void
}) {
  const isCenter = tab === "plugins" || tab === "packs" || tab === "skills" || tab === "mcp"
  const centerTabs: { id: PluginSliceTabId; label: string }[] = [
    { id: "plugins", label: "插件" },
    { id: "packs", label: "能力包" },
    { id: "skills", label: "技能" },
    { id: "mcp", label: "MCP" },
  ]
  const featureTitle: Record<Exclude<PluginSliceTabId, "plugins" | "packs" | "skills" | "mcp">, string> = {
    devices: "设备",
    teamIm: "团队消息助手",
    chatSync: "私信助手",
  }

  let body: ReactNode
  if (tab === "plugins") body = <TsPluginsView variant={variant} />
  else if (tab === "packs") body = <PacksView variant={variant} />
  else if (tab === "skills") body = <SkillsView variant={variant} />
  else if (tab === "mcp") body = <McpView variant={variant} />
  else if (tab === "devices") body = <DevicesView variant={variant} />
  else if (tab === "teamIm") body = <MessagingAssistantView kind="teamIm" variant={variant} />
  else body = <MessagingAssistantView kind="chatSync" variant={variant} />

  return (
    <div className="vps-shell" data-variant={variant}>
      {/* macOS 顶栏：红绿灯 + 历史导航 + 页面工具栏 */}
      <header className="vps-titlebar">
        <div className="vps-titlebar-chrome">
          <div className="vps-traffic-lights" aria-hidden="true">
            <span className="vps-traffic-dot" style={{ background: "#ff5f57" }} />
            <span className="vps-traffic-dot" style={{ background: "#febc2e" }} />
            <span className="vps-traffic-dot" style={{ background: "#28c840" }} />
          </div>
          <div className="vps-nav-icons" aria-hidden="true">
            <IconArrowLeft size={15} />
            <IconArrowRight size={15} className="vps-nav-icon-dim" />
          </div>
        </div>
        <span className="vps-toolbar-divider" aria-hidden="true" />
        {isCenter ? (
          <nav className="vps-toolbar-tabs" aria-label="能力中心分区">
            {centerTabs.map((item) => (
              <button
                key={item.id}
                type="button"
                className={cx("vps-toolbar-tab", tab === item.id && "is-active")}
                onClick={() => onSelectTab(item.id)}
              >
                {item.label}
              </button>
            ))}
          </nav>
        ) : (
          <span className="vps-toolbar-title">{featureTitle[tab]}</span>
        )}
      </header>

      <div className="vps-body">
        {/* 最左侧 46px 图标 Rail（可点选直达对应功能页） */}
        <aside className="vps-rail" aria-label="主导航">
          <div className="vps-rail-group">
            <button type="button" className="vps-rail-btn" title="对话">
              <IconHome size={18} stroke={1.7} />
            </button>
            <button
              type="button"
              className={cx("vps-rail-btn", isCenter && "is-active")}
              title="插件、能力包、技能与 MCP"
              onClick={() => onSelectTab("plugins")}
            >
              <IconPuzzle size={18} stroke={1.7} />
            </button>
            <button type="button" className="vps-rail-btn" title="定时任务">
              <IconClock size={18} stroke={1.7} />
            </button>
            <button type="button" className="vps-rail-btn" title="行情自选">
              <IconTrendingUp size={18} stroke={1.7} />
            </button>
            <button
              type="button"
              className={cx("vps-rail-btn", tab === "teamIm" && "is-active")}
              title="团队消息助手"
              onClick={() => onSelectTab("teamIm")}
            >
              <IconMessages size={18} stroke={1.7} />
            </button>
            <button
              type="button"
              className={cx("vps-rail-btn", tab === "chatSync" && "is-active")}
              title="私信助手"
              onClick={() => onSelectTab("chatSync")}
            >
              <IconBrandWechat size={18} stroke={1.7} />
            </button>
            <button type="button" className="vps-rail-btn" title="更多功能">
              <IconApps size={18} stroke={1.7} />
            </button>
          </div>
          <div className="vps-rail-group">
            <button
              type="button"
              className={cx("vps-rail-btn", tab === "devices" && "is-active")}
              title="设备"
              onClick={() => onSelectTab("devices")}
            >
              <IconDevices size={18} stroke={1.7} />
            </button>
            <button type="button" className="vps-rail-btn" title="设置">
              <IconSettings size={18} stroke={1.7} />
            </button>
            <span className="vps-rail-avatar" title="林夏">
              林
            </span>
          </div>
        </aside>

        {/* 主内容区 */}
        <main className="vps-stage">{body}</main>
      </div>
    </div>
  )
}
