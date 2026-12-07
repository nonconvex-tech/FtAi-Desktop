import {
  IconAdjustmentsHorizontal,
  IconApps,
  IconAppWindow,
  IconArchive,
  IconArrowBackUp,
  IconArrowFork,
  IconArrowLeft,
  IconArrowRight,
  IconChartDonut,
  IconChevronRight,
  IconCircleCheck,
  IconClock,
  IconCpu,
  IconDatabase,
  IconDeviceDesktop,
  IconDeviceLaptop,
  IconHandClick,
  IconHome,
  IconKey,
  IconKeyboard,
  IconLanguage,
  IconLayoutSidebar,
  IconLoader2,
  IconLogout,
  IconMoon,
  IconPencil,
  IconPictureInPicture,
  IconPlus,
  IconPuzzle,
  IconRefresh,
  IconRoute,
  IconServerCog,
  IconSettingsFilled,
  IconSparkles,
  IconSunHigh,
  IconTrash,
  IconTrendingUp,
  IconUser,
  IconWorld,
  IconX,
} from "@tabler/icons-react"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { SETTINGS_TABS, type SettingsTabId, type SettingsVariantProps } from "./types"
import "./pure-card.css"

/* ── 侧边栏分组定义（与主应用设置导航保持一致） ──────────────────────── */

const SIDEBAR_GROUPS: {
  label: string
  items: { id: string; label: string; icon: typeof IconUser; tab?: SettingsTabId }[]
}[] = [
  {
    label: "通用",
    items: [
      { id: "account", label: "账户", icon: IconUser, tab: "account" },
      { id: "general", label: "常规", icon: IconAdjustmentsHorizontal, tab: "general" },
      { id: "personalization", label: "个性化", icon: IconSparkles },
      { id: "keybindings", label: "快捷键", icon: IconKeyboard, tab: "keybindings" },
      { id: "network", label: "网络", icon: IconWorld, tab: "network" },
      { id: "updates", label: "软件更新", icon: IconRefresh },
    ],
  },
  {
    label: "集成",
    items: [
      { id: "models", label: "模型", icon: IconCpu, tab: "models" },
      { id: "dataSources", label: "数据源", icon: IconDatabase },
      { id: "features", label: "功能与插件", icon: IconApps },
      { id: "browser", label: "浏览器", icon: IconAppWindow },
      { id: "computerUse", label: "电脑操控", icon: IconHandClick },
      { id: "agentView", label: "画中画", icon: IconPictureInPicture },
    ],
  },
  {
    label: "本地数据",
    items: [
      { id: "worktrees", label: "工作树", icon: IconArrowFork },
      { id: "archived", label: "已归档对话", icon: IconArchive },
      { id: "storage", label: "存储空间", icon: IconChartDonut },
    ],
  },
]

/* ── 基础原子组件（全部使用 .vpc-* 作用域类名） ───────────────────────── */

function cx(...classes: Array<string | false | null | undefined>) {
  return classes.filter(Boolean).join(" ")
}

function PureSwitch({
  checked,
  onChange,
  label,
}: {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="vpc-switch"
      onClick={() => onChange(!checked)}
    >
      <span className="vpc-switch-thumb" aria-hidden="true" />
    </button>
  )
}

function PureSegmented<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T
  onChange: (next: T) => void
  options: { value: T; label: string; icon?: ReactNode }[]
  label: string
}) {
  return (
    <div className="vpc-segmented" role="radiogroup" aria-label={label}>
      {options.map((opt) => {
        const selected = opt.value === value
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={selected}
            className={cx("vpc-seg-item", selected && "is-selected")}
            onClick={() => onChange(opt.value)}
          >
            {opt.icon}
            <span>{opt.label}</span>
          </button>
        )
      })}
    </div>
  )
}

function PureGroup({
  title,
  description,
  action,
  children,
}: {
  title?: string
  description?: string
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section>
      {(title || description || action) && (
        <div className="vpc-group-header">
          <div>
            {title && <h3 className="vpc-group-title">{title}</h3>}
            {description && <p className="vpc-group-desc">{description}</p>}
          </div>
          {action && <div>{action}</div>}
        </div>
      )}
      <div className="vpc-card">{children}</div>
    </section>
  )
}

function PureRow({
  title,
  description,
  titleSuffix,
  leading,
  action,
  compact,
  single,
  open,
  onOpen,
}: {
  title: string
  description?: string
  titleSuffix?: ReactNode
  leading?: ReactNode
  action?: ReactNode
  compact?: boolean
  single?: boolean
  open?: boolean
  onOpen?: () => void
}) {
  const isSingle = single ?? !description
  const copy = (
    <div className="vpc-row-copy">
      <div className="vpc-row-title-line">
        <span className="vpc-row-title">{title}</span>
        {titleSuffix}
      </div>
      {description && <div className="vpc-row-desc">{description}</div>}
    </div>
  )

  const leftContent = leading ? (
    <div className="vpc-row-leading">
      {leading}
      {copy}
    </div>
  ) : (
    copy
  )

  if (onOpen) {
    return (
      <button
        type="button"
        className={cx("vpc-row vpc-row-link", isSingle && "is-single", compact && "is-compact")}
        onClick={onOpen}
        aria-expanded={open}
      >
        {leftContent}
        <div className="vpc-row-control">
          {action}
          <IconChevronRight size={15} className={cx("vpc-chevron", open && "is-open")} aria-hidden="true" />
        </div>
      </button>
    )
  }

  return (
    <div className={cx("vpc-row", isSingle && "is-single", compact && "is-compact")}>
      {leftContent}
      {action && <div className="vpc-row-control">{action}</div>}
    </div>
  )
}

/* ── 页签 1：账户 ─────────────────────────────────────────────────────── */

function AccountTab() {
  const [refreshing, setRefreshing] = useState(false)
  const [ssoLoggedIn, setSsoLoggedIn] = useState(true)
  const [addingService, setAddingService] = useState(false)
  const [serviceDraft, setServiceDraft] = useState("")
  const [services, setServices] = useState<string[]>([])
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [])

  function handleRefreshQuota() {
    if (refreshing) return
    setRefreshing(true)
    timerRef.current = window.setTimeout(() => setRefreshing(false), 620)
  }

  function handleAddService() {
    const trimmed = serviceDraft.trim()
    if (!trimmed) return
    if (!services.includes(trimmed)) {
      setServices((prev) => [...prev, trimmed])
    }
    setServiceDraft("")
    setAddingService(false)
  }

  return (
    <>
      <header className="vpc-page-header">
        <div>
          <h2 className="vpc-page-title">账户</h2>
          <p className="vpc-page-desc">管理你的 FtAi 账户，查看本周期的额度与使用情况。</p>
        </div>
      </header>

      <div className="vpc-groups">
        {/* 纯白账户轻卡：仅保留必要身份信息与两个操作按钮，无额外装饰徽标 */}
        <PureGroup title="FtAi 账户">
          <PureRow
            leading={
              <span className="vpc-avatar-circle" aria-hidden="true">
                林
              </span>
            }
            title="林深"
            description="linshen@example.com"
            action={
              <>
                <button type="button" className="vpc-btn">
                  账户管理
                </button>
                <button type="button" className="vpc-btn">
                  <IconLogout size={14} aria-hidden="true" />
                  退出登录
                </button>
              </>
            }
          />
        </PureGroup>

        {/* 本周期额度纯白单卡：顶部数字 + 4px 进度条 + 发丝线三列纯文字指标，零嵌套子卡 */}
        <PureGroup title="本周期额度">
          <div className="vpc-quota-top">
            <div className="vpc-quota-head">
              <div>
                <div className="vpc-quota-label">剩余额度</div>
                <div className="vpc-quota-figures">
                  <span className="vpc-quota-remaining">339,318.19</span>
                  <span className="vpc-quota-total">/ 339,966.00 Credits</span>
                </div>
              </div>
              <button type="button" className="vpc-btn" disabled={refreshing} onClick={handleRefreshQuota}>
                <IconRefresh size={14} className={cx(refreshing && "vpc-spin")} aria-hidden="true" />
                刷新
              </button>
            </div>
            <div className="vpc-meter" role="progressbar" aria-label="本周期剩余额度" aria-valuenow={99.8} aria-valuemin={0} aria-valuemax={100}>
              <span className="vpc-meter-fill" style={{ width: "99.8%" }} />
            </div>
            <p className="vpc-quota-caption">本周期约已使用 647.81 Credits，7天后重置</p>
          </div>

          <div className="vpc-quota-metrics">
            <div className="vpc-quota-metric">
              <div className="vpc-quota-metric-label">消耗额度的调用</div>
              <div className="vpc-quota-metric-value">96 次</div>
            </div>
            <div className="vpc-quota-metric">
              <div className="vpc-quota-metric-label">额度周期</div>
              <div className="vpc-quota-metric-value">11/14 11:05 — 12/14 11:05</div>
            </div>
            <div className="vpc-quota-metric">
              <div className="vpc-quota-metric-label">额度来源</div>
              <div className="vpc-quota-metric-value">团队席位额度</div>
            </div>
          </div>
        </PureGroup>

        {/* 统一身份鉴权 */}
        <PureGroup title="统一身份鉴权" description="登录企业 SSO 后，Agent 可在授权范围内直接访问已配置的外部服务。">
          <PureRow
            title="身份密钥"
            description={ssoLoggedIn ? "已于 2026年11月9日 登录到 SSO 账号 linshen" : "当前未登录企业 SSO 账号"}
            action={
              ssoLoggedIn ? (
                <>
                  <button type="button" className="vpc-btn" onClick={() => setSsoLoggedIn(false)}>
                    退出登录
                  </button>
                  <button type="button" className="vpc-btn" onClick={() => setSsoLoggedIn(true)}>
                    <IconKey size={14} aria-hidden="true" />
                    重新登录
                  </button>
                </>
              ) : (
                <button type="button" className="vpc-btn is-primary" onClick={() => setSsoLoggedIn(true)}>
                  <IconKey size={14} aria-hidden="true" />
                  登录 SSO
                </button>
              )
            }
          />
          <PureRow
            title="可访问服务"
            description="添加允许通过 SSO 身份访问的服务地址。"
            action={
              <button type="button" className="vpc-btn" onClick={() => setAddingService((prev) => !prev)}>
                <IconPlus size={14} aria-hidden="true" />
                {addingService ? "收起" : "添加"}
              </button>
            }
          />
          {(addingService || services.length > 0) && (
            <div className="vpc-expand-panel">
              {addingService && (
                <div className="vpc-inline-bar">
                  <input
                    type="text"
                    className="vpc-input vpc-mono"
                    value={serviceDraft}
                    onChange={(e) => setServiceDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleAddService()
                    }}
                    placeholder="例如 https://docs.example.com"
                    aria-label="服务地址"
                  />
                  <button type="button" className="vpc-btn is-primary" onClick={handleAddService}>
                    添加服务
                  </button>
                </div>
              )}
              {services.length > 0 && (
                <div className="vpc-service-chips" style={addingService ? undefined : { marginTop: 0 }}>
                  {services.map((svc) => (
                    <span key={svc} className="vpc-service-chip vpc-mono">
                      <span>{svc}</span>
                      <button
                        type="button"
                        className="vpc-service-remove"
                        aria-label={`移除 ${svc}`}
                        onClick={() => setServices((prev) => prev.filter((item) => item !== svc))}
                      >
                        <IconX size={12} aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </PureGroup>
      </div>
    </>
  )
}

/* ── 页签 2：常规 ─────────────────────────────────────────────────────── */

const OPEN_SOURCE_LICENSES = [
  { name: "React & React DOM", version: "18.3.1", license: "MIT" },
  { name: "Electron", version: "35.x", license: "MIT" },
  { name: "Tabler Icons", version: "3.46.0", license: "MIT" },
  { name: "Radix UI Primitives", version: "1.x / 2.x", license: "MIT" },
  { name: "Tailwind CSS", version: "4.x", license: "MIT" },
]

function GeneralTab() {
  const [appearance, setAppearance] = useState<"auto" | "light" | "dark">("light")
  const [translucent, setTranslucent] = useState(true)
  const [lang, setLang] = useState<"system" | "zh-CN" | "en-US">("system")
  const [followUp, setFollowUp] = useState<"queue" | "steer">("queue")
  const [showContext, setShowContext] = useState(false)
  const [licensesOpen, setLicensesOpen] = useState(false)

  return (
    <>
      <header className="vpc-page-header">
        <div>
          <h2 className="vpc-page-title">常规</h2>
          <p className="vpc-page-desc">外观、语言与对话的基础设置。</p>
        </div>
      </header>

      <div className="vpc-groups">
        <PureGroup title="外观与语言">
          <PureRow
            title="明暗模式"
            description="选择应用的主题，或跟随系统设置。"
            action={
              <PureSegmented
                label="明暗模式"
                value={appearance}
                onChange={setAppearance}
                options={[
                  { value: "auto", label: "跟随系统", icon: <IconDeviceDesktop size={14} aria-hidden="true" /> },
                  { value: "light", label: "浅色", icon: <IconSunHigh size={14} aria-hidden="true" /> },
                  { value: "dark", label: "深色", icon: <IconMoon size={14} aria-hidden="true" /> },
                ]}
              />
            }
          />
          <PureRow
            title="半透明侧边栏"
            description="在支持的系统上为左侧边栏启用毛玻璃半透明材质。"
            action={<PureSwitch checked={translucent} onChange={setTranslucent} label="半透明侧边栏" />}
          />
          <PureRow
            title="语言"
            description="选择界面和内置模型提示词使用的语言。"
            action={
              <PureSegmented
                label="语言"
                value={lang}
                onChange={setLang}
                options={[
                  { value: "system", label: "跟随系统", icon: <IconLanguage size={14} aria-hidden="true" /> },
                  { value: "zh-CN", label: "简体中文" },
                  { value: "en-US", label: "English" },
                ]}
              />
            }
          />
        </PureGroup>

        <PureGroup title="对话">
          <PureRow
            title="跟进行为"
            description="模型运行时，将后续指令加入队列，或插入当前对话。"
            action={
              <PureSegmented
                label="跟进行为"
                value={followUp}
                onChange={setFollowUp}
                options={[
                  { value: "queue", label: "加入队列" },
                  { value: "steer", label: "插入对话" },
                ]}
              />
            }
          />
          <PureRow
            title="上下文用量显示"
            description="在输入框工具条显示上下文用量环。"
            action={<PureSwitch checked={showContext} onChange={setShowContext} label="上下文用量显示" />}
          />
        </PureGroup>

        <PureGroup title="关于">
          <PureRow
            title="开源许可"
            description="本应用所含依赖项的第三方声明与来源。"
            action={
              <button type="button" className="vpc-btn" onClick={() => setLicensesOpen((prev) => !prev)}>
                {licensesOpen ? "收起" : "查看"}
              </button>
            }
          />
          {licensesOpen && (
            <div className="vpc-expand-panel">
              <div className="vpc-license-list">
                {OPEN_SOURCE_LICENSES.map((item) => (
                  <div key={item.name} className="vpc-license-item">
                    <span className="vpc-license-name">{item.name}</span>
                    <span className="vpc-license-meta vpc-mono">
                      {item.version} · {item.license}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </PureGroup>
      </div>
    </>
  )
}

/* ── 页签 3：模型 ─────────────────────────────────────────────────────── */

type ProviderPreset = {
  id: string
  name: string
  desc: string
  glyph?: string
  icon?: typeof IconRoute
}

const MODEL_PRESETS: ProviderPreset[] = [
  { id: "openrouter", name: "OpenRouter", desc: "聚合 Claude、Gemini、DeepSeek 等数百个模型，使用同一个 API Key 调用。", icon: IconRoute },
  { id: "anthropic", name: "Anthropic", desc: "Anthropic 官方 API，使用 Claude 模型。", glyph: "A\\" },
  { id: "gemini", name: "Google Gemini", desc: "Google AI Studio 官方 API，使用 Gemini 模型。", icon: IconSparkles },
  { id: "deepseek", name: "DeepSeek", desc: "DeepSeek 开放平台官方 API。", glyph: "DS" },
  { id: "zhipu", name: "智谱 GLM", desc: "智谱开放平台（bigmodel.cn）官方 API。", glyph: "Z" },
  { id: "kimi-cn", name: "Kimi Code（国内）", desc: "Kimi Code 会员编程 API，适用于中国大陆地区。", glyph: "K" },
  { id: "kimi-global", name: "Kimi Code（国际）", desc: "Kimi Code 会员编程 API，适用于中国大陆以外地区。", glyph: "K" },
  { id: "ollama", name: "Ollama", desc: "使用本机 Ollama 里的模型。需把上下文长度设为 64K 以上。", icon: IconDeviceLaptop },
  { id: "lmstudio", name: "LM Studio", desc: "连接本机 LM Studio 启动的本地模型服务。", icon: IconDeviceLaptop },
  { id: "custom", name: "自定义模型服务", desc: "接入任意兼容 OpenAI、Anthropic 或 Gemini 协议的服务。", icon: IconServerCog },
]

function ProviderBadgeIcon({ preset }: { preset: ProviderPreset }) {
  const Icon = preset.icon
  return (
    <span className="vpc-provider-icon" aria-hidden="true">
      {Icon ? <Icon size={14} stroke={1.8} /> : preset.glyph}
    </span>
  )
}

function ModelsTab() {
  const [hasDeepSeek, setHasDeepSeek] = useState(true)
  const [editingDeepSeek, setEditingDeepSeek] = useState(false)
  const [deepSeekKey, setDeepSeekKey] = useState("")
  const [deepSeekKeySaved, setDeepSeekKeySaved] = useState(false)
  const [expandedPresetId, setExpandedPresetId] = useState<string | null>(null)
  const [presetKeyDraft, setPresetKeyDraft] = useState("")

  return (
    <>
      <header className="vpc-page-header">
        <div>
          <h2 className="vpc-page-title">模型</h2>
          <p className="vpc-page-desc">用你自己的 API Key（BYOK）接入第三方模型。请求直接发往服务商，费用由服务商结算。</p>
        </div>
      </header>

      <div className="vpc-groups">
        <PureGroup title="已接入的服务商">
          {hasDeepSeek ? (
            <>
              <PureRow
                leading={
                  <span className="vpc-provider-icon" aria-hidden="true">
                    DS
                  </span>
                }
                title="DeepSeek"
                titleSuffix={!deepSeekKeySaved ? <span className="vpc-warn-hint">未配置 Key</span> : undefined}
                description="3 个已启用模型"
                action={
                  <>
                    <button type="button" className="vpc-btn" onClick={() => setEditingDeepSeek((prev) => !prev)}>
                      <IconPencil size={13} aria-hidden="true" />
                      编辑
                    </button>
                    <button
                      type="button"
                      className="vpc-btn"
                      onClick={() => {
                        setHasDeepSeek(false)
                        setEditingDeepSeek(false)
                      }}
                    >
                      <IconTrash size={13} aria-hidden="true" />
                      删除
                    </button>
                  </>
                }
              />
              {editingDeepSeek && (
                <div className="vpc-expand-panel">
                  <div className="vpc-inline-bar">
                    <input
                      type="password"
                      className="vpc-input vpc-mono"
                      value={deepSeekKey}
                      onChange={(e) => setDeepSeekKey(e.target.value)}
                      placeholder="输入 DeepSeek API Key（sk-...）"
                      aria-label="DeepSeek API Key"
                    />
                    <button
                      type="button"
                      className="vpc-btn is-primary"
                      onClick={() => {
                        setDeepSeekKeySaved(deepSeekKey.trim().length > 0)
                        setEditingDeepSeek(false)
                      }}
                    >
                      保存
                    </button>
                  </div>
                </div>
              )}
            </>
          ) : (
            <PureRow
              title="暂无已接入的服务商"
              description="可从下方预置列表添加，或恢复示例配置。"
              action={
                <button
                  type="button"
                  className="vpc-btn"
                  onClick={() => {
                    setHasDeepSeek(true)
                    setDeepSeekKeySaved(false)
                    setDeepSeekKey("")
                  }}
                >
                  恢复 DeepSeek
                </button>
              }
            />
          )}
        </PureGroup>

        <PureGroup
          title="使用自己的 API Key"
          description="选择服务商并填入在其平台创建的 API Key，或连接本机的 Ollama、LM Studio，即可在对话中使用它们的模型。"
        >
          {/* 纯白 16px 卡片内 2 列 × 5 行极简网格，以轻柔十字发丝线替代 9 道横线堆叠 */}
          <div className="vpc-model-grid">
            {MODEL_PRESETS.map((preset) => {
              const isSelected = expandedPresetId === preset.id
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={cx("vpc-model-tile", isSelected && "is-selected")}
                  aria-expanded={isSelected}
                  onClick={() => {
                    setExpandedPresetId(isSelected ? null : preset.id)
                    setPresetKeyDraft("")
                  }}
                >
                  <ProviderBadgeIcon preset={preset} />
                  <div className="vpc-model-tile-copy">
                    <div className="vpc-model-tile-name">{preset.name}</div>
                    <div className="vpc-model-tile-desc">{preset.desc}</div>
                  </div>
                  <IconChevronRight size={14} className={cx("vpc-chevron", isSelected && "is-open")} aria-hidden="true" />
                </button>
              )
            })}
          </div>
          {expandedPresetId && (() => {
            const activePreset = MODEL_PRESETS.find((p) => p.id === expandedPresetId)
            if (!activePreset) return null
            const isLocal = activePreset.id === "ollama" || activePreset.id === "lmstudio"
            return (
              <div className="vpc-expand-panel">
                <div className="vpc-model-drawer-head">
                  <span className="vpc-model-drawer-title">配置 {activePreset.name}</span>
                  <button
                    type="button"
                    className="vpc-service-remove"
                    aria-label="关闭配置"
                    onClick={() => setExpandedPresetId(null)}
                  >
                    <IconX size={14} aria-hidden="true" />
                  </button>
                </div>
                <div className="vpc-inline-bar">
                  <input
                    type={isLocal ? "text" : "password"}
                    className="vpc-input vpc-mono"
                    value={presetKeyDraft}
                    onChange={(e) => setPresetKeyDraft(e.target.value)}
                    placeholder={
                      activePreset.id === "ollama"
                        ? "http://127.0.0.1:11434"
                        : activePreset.id === "lmstudio"
                          ? "http://127.0.0.1:1234/v1"
                          : `输入 ${activePreset.name} API Key`
                    }
                    aria-label={`${activePreset.name} 配置`}
                  />
                  <button type="button" className="vpc-btn is-primary" onClick={() => setExpandedPresetId(null)}>
                    连接
                  </button>
                </div>
              </div>
            )
          })()}
        </PureGroup>
      </div>
    </>
  )
}

/* ── 页签 4：网络 ─────────────────────────────────────────────────────── */

const QUICK_URLS = [
  "https://api.github.com",
  "https://huggingface.co",
  "https://query1.finance.yahoo.com",
]

function NetworkTab() {
  const [proxyMode, setProxyMode] = useState<"off" | "system" | "manual">("system")
  const [proxyUrl, setProxyUrl] = useState("http://127.0.0.1:7890")
  const [proxyUser, setProxyUser] = useState("")
  const [proxyPass, setProxyPass] = useState("")
  const [noProxy, setNoProxy] = useState("localhost,127.0.0.1")
  const [savedNotice, setSavedNotice] = useState(false)

  const [testUrl, setTestUrl] = useState(QUICK_URLS[0])
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<string | null>(null)
  const [registry, setRegistry] = useState<"npmmirror" | "npmjs">("npmmirror")

  const timersRef = useRef<number[]>([])

  useEffect(() => {
    return () => {
      timersRef.current.forEach((id) => window.clearTimeout(id))
    }
  }, [])

  function handleSaveManual() {
    setSavedNotice(true)
    timersRef.current.push(window.setTimeout(() => setSavedNotice(false), 1800))
  }

  function runTest() {
    if (testing) return
    setTesting(true)
    setResult(null)
    const via =
      proxyMode === "off"
        ? "直连"
        : proxyMode === "system"
          ? "经代理 127.0.0.1:7890 · 来自代理环境变量"
          : `经手动代理 ${proxyUrl.trim() || "127.0.0.1:7890"}`
    timersRef.current.push(
      window.setTimeout(() => {
        setTesting(false)
        setResult(`连接正常 · 142 ms · ${via}`)
      }, 650),
    )
  }

  const modeHint =
    proxyMode === "off"
      ? "全部直连，忽略系统设置与代理环境变量。"
      : proxyMode === "system"
        ? "使用操作系统的代理设置与代理环境变量。"
        : "只使用下方填写的配置，忽略系统设置与代理环境变量。"

  return (
    <>
      <header className="vpc-page-header">
        <div>
          <h2 className="vpc-page-title">网络</h2>
          <p className="vpc-page-desc">
            配置应用访问网络时使用的代理：模型对话、联网搜索、网页抓取与内部服务访问都按它连接。终端与命令仍使用你自己的代理环境变量。
          </p>
        </div>
      </header>

      <div className="vpc-groups">
        {/* 分组 1：代理 */}
        <PureGroup title="代理">
          <PureRow
            title="代理模式"
            description={modeHint}
            action={
              <PureSegmented
                label="代理模式"
                value={proxyMode}
                onChange={setProxyMode}
                options={[
                  { value: "off", label: "不使用" },
                  { value: "system", label: "跟随系统" },
                  { value: "manual", label: "手动配置" },
                ]}
              />
            }
          />

          {proxyMode === "system" && (
            <PureRow
              single
              title="当前生效"
              action={
                <span className="vpc-kv-value">
                  <span className="vpc-kv-host vpc-mono">127.0.0.1:7890</span>
                  <span className="vpc-kv-sep">·</span>
                  <span>来自代理环境变量</span>
                </span>
              }
            />
          )}

          {proxyMode === "off" && (
            <PureRow
              single
              title="当前生效"
              action={<span className="vpc-kv-value">直连（不使用代理）</span>}
            />
          )}

          {/* 手动配置卡内紧凑两列表单：固定 32px 输入框高度，不压扁 */}
          {proxyMode === "manual" && (
            <div className="vpc-expand-panel">
              <div className="vpc-form-grid">
                <label className="vpc-field is-span2">
                  <span className="vpc-field-label">代理地址</span>
                  <input
                    type="text"
                    className="vpc-input vpc-mono"
                    value={proxyUrl}
                    onChange={(e) => setProxyUrl(e.target.value)}
                    placeholder="例如 http://127.0.0.1:7890"
                  />
                </label>

                <label className="vpc-field">
                  <span className="vpc-field-label">用户名</span>
                  <input
                    type="text"
                    className="vpc-input"
                    value={proxyUser}
                    onChange={(e) => setProxyUser(e.target.value)}
                    placeholder="需要认证时填写"
                  />
                </label>

                <label className="vpc-field">
                  <span className="vpc-field-label">密码</span>
                  <input
                    type="password"
                    className="vpc-input"
                    value={proxyPass}
                    onChange={(e) => setProxyPass(e.target.value)}
                    placeholder="留空则不修改"
                  />
                </label>

                <label className="vpc-field is-span2">
                  <span className="vpc-field-label">绕过列表</span>
                  <input
                    type="text"
                    className="vpc-input vpc-mono"
                    value={noProxy}
                    onChange={(e) => setNoProxy(e.target.value)}
                    placeholder="localhost,127.0.0.1"
                  />
                  <span className="vpc-field-hint">命中的主机直连，不经代理。多项用逗号分隔。</span>
                </label>
              </div>

              <div className="vpc-form-footer">
                {savedNotice ? (
                  <span className="vpc-saved-hint">配置已保存并生效</span>
                ) : (
                  <span className="vpc-field-hint">保存后立即生效，无需重启。</span>
                )}
                <button type="button" className="vpc-btn is-primary" onClick={handleSaveManual}>
                  保存
                </button>
              </div>
            </div>
          )}
        </PureGroup>

        {/* 分组 2：连接测试（合为一行输入 + 测试按钮 + 快速填写胶囊） */}
        <PureGroup title="连接测试" description="验证当前代理配置能否正常访问目标地址，回车或点击测试即可探测。">
          <div className="vpc-test-box">
            <div className="vpc-test-bar">
              <input
                type="text"
                className="vpc-input vpc-mono"
                value={testUrl}
                onChange={(e) => setTestUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") runTest()
                }}
                placeholder="例如 https://api.github.com"
                aria-label="测试地址"
              />
              <button type="button" className="vpc-btn" disabled={testing} onClick={runTest}>
                {testing && <IconLoader2 size={14} className="vpc-spin" aria-hidden="true" />}
                测试连接
              </button>
            </div>

            <div className="vpc-quick-row">
              <span className="vpc-quick-label">快速填写</span>
              {QUICK_URLS.map((url) => (
                <button
                  key={url}
                  type="button"
                  className={cx("vpc-pill", testUrl === url && "is-active")}
                  onClick={() => setTestUrl(url)}
                >
                  {url}
                </button>
              ))}
            </div>

            {(testing || result) && (
              <div className="vpc-test-result" role="status">
                {testing ? (
                  <>
                    <IconLoader2 size={14} className="vpc-spin" aria-hidden="true" />
                    <span>正在测试连接…</span>
                  </>
                ) : (
                  <>
                    <IconCircleCheck size={14} className="vpc-result-ok" aria-hidden="true" />
                    <span>{result}</span>
                  </>
                )}
              </div>
            )}
          </div>
        </PureGroup>

        {/* 分组 3：下载源 */}
        <PureGroup title="下载源">
          <PureRow
            title="从这里下载插件、数据源与能力包"
            description="安装插件、数据源与能力包（npm 来源）时使用的 npm 源。切换后下一次安装生效，已安装的不受影响。"
            action={
              <PureSegmented
                label="下载源"
                value={registry}
                onChange={setRegistry}
                options={[
                  { value: "npmmirror", label: "npmmirror" },
                  { value: "npmjs", label: "npm 官方源" },
                ]}
              />
            }
          />
        </PureGroup>
      </div>
    </>
  )
}

/* ── 页签 5：快捷键（40px 紧凑单行 + 真实键盘录制） ───────────────────── */

const INITIAL_BINDINGS = [
  { id: "sidebar", group: "general", label: "切换侧边栏", keys: "⌘B", defaultKeys: "⌘B" },
  { id: "tabs", group: "general", label: "显示/隐藏标签页", keys: "⌘⌥B", defaultKeys: "⌘⌥B" },
  { id: "focus", group: "general", label: "进入/退出完整视图", keys: "⌘⇧F", defaultKeys: "⌘⇧F" },
  { id: "dock", group: "general", label: "展开/收起底部面板", keys: "⌘J", defaultKeys: "⌘J" },
  { id: "settings", group: "general", label: "打开/关闭设置", keys: "⌘,", defaultKeys: "⌘," },
  { id: "back", group: "general", label: "后退", keys: "⌘[", defaultKeys: "⌘[" },
  { id: "forward", group: "general", label: "前进", keys: "⌘]", defaultKeys: "⌘]" },
  { id: "newChat", group: "session", label: "新建对话", keys: "⌘K", defaultKeys: "⌘N" },
  { id: "search", group: "session", label: "搜索对话与文件", keys: "⌘P", defaultKeys: "⌘P" },
]

/** 将 KeyboardEvent 格式化为 macOS 风格快捷键符号；仅按下修饰键时返回 null */
function formatShortcutEvent(event: KeyboardEvent): string | null {
  const modifierKeys = new Set(["Meta", "Control", "Alt", "Shift"])
  if (modifierKeys.has(event.key)) return null

  const parts: string[] = []
  if (event.ctrlKey) parts.push("⌃")
  if (event.altKey) parts.push("⌥")
  if (event.shiftKey) parts.push("⇧")
  if (event.metaKey) parts.push("⌘")

  const keyMap: Record<string, string> = {
    " ": "Space",
    Enter: "↵",
    Backspace: "⌫",
    Delete: "⌦",
    Tab: "⇥",
    ArrowUp: "↑",
    ArrowDown: "↓",
    ArrowLeft: "←",
    ArrowRight: "→",
  }

  const normalizedKey =
    keyMap[event.key] ?? (event.key.length === 1 ? event.key.toUpperCase() : event.key)

  parts.push(normalizedKey)
  return parts.join("")
}

function KeybindingsTab() {
  const [items, setItems] = useState(INITIAL_BINDINGS)
  const [recordingId, setRecordingId] = useState<string | null>(null)
  const hasCustom = items.some((item) => item.keys !== item.defaultKeys)

  // 录制态下全局捕获键盘事件，Esc 取消录制，避免事件冒泡到页面其他控件
  useEffect(() => {
    if (!recordingId) return
    function onKeyDown(event: KeyboardEvent) {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === "Escape") {
        setRecordingId(null)
        return
      }
      const combo = formatShortcutEvent(event)
      if (!combo) return
      setItems((prev) => prev.map((it) => (it.id === recordingId ? { ...it, keys: combo } : it)))
      setRecordingId(null)
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [recordingId])

  return (
    <>
      <header className="vpc-page-header">
        <div>
          <h2 className="vpc-page-title">快捷键</h2>
          <p className="vpc-page-desc">自定义应用内快捷键，点击组合键可重新录制。</p>
        </div>
        <button
          type="button"
          className="vpc-btn"
          disabled={!hasCustom}
          onClick={() => {
            setRecordingId(null)
            setItems((prev) => prev.map((it) => ({ ...it, keys: it.defaultKeys })))
          }}
        >
          <IconArrowBackUp size={14} aria-hidden="true" />
          全部恢复默认
        </button>
      </header>

      <div className="vpc-groups">
        {(
          [
            ["general", "通用"],
            ["session", "会话"],
          ] as const
        ).map(([groupId, groupLabel]) => (
          <PureGroup key={groupId} title={groupLabel}>
            {items
              .filter((it) => it.group === groupId)
              .map((it) => {
                const isCustom = it.keys !== it.defaultKeys
                const isRecording = recordingId === it.id
                return (
                  <PureRow
                    key={it.id}
                    single
                    title={it.label}
                    action={
                      <>
                        <button
                          type="button"
                          className={cx("vpc-kbd", isRecording && "is-recording", !isRecording && isCustom && "is-custom")}
                          onClick={() => setRecordingId(isRecording ? null : it.id)}
                        >
                          {isRecording ? "按下新快捷键…" : it.keys}
                        </button>
                        <button
                          type="button"
                          className={cx("vpc-btn is-icon", !isCustom && "is-invisible")}
                          disabled={!isCustom}
                          aria-label={`恢复「${it.label}」默认快捷键`}
                          onClick={() =>
                            setItems((prev) =>
                              prev.map((row) => (row.id === it.id ? { ...row, keys: row.defaultKeys } : row)),
                            )
                          }
                        >
                          <IconArrowBackUp size={14} aria-hidden="true" />
                        </button>
                      </>
                    }
                  />
                )
              })}
          </PureGroup>
        ))}
      </div>
    </>
  )
}

/* ── 顶层导出：方案 1 · 纯白轻卡完整设置窗口 ──────────────────────────── */

export function PureCardSettingsWindow({ tab, onSelectTab }: SettingsVariantProps) {
  const activeTabLabel = SETTINGS_TABS.find((t) => t.id === tab)?.label ?? "账户"

  return (
    <div className="vpc-shell">
      <div className="vpc-titlebar">
        <div className="vpc-titlebar-left">
          <div className="vpc-traffic-lights" aria-hidden="true">
            <span className="vpc-traffic-dot" style={{ background: "#ff5f57" }} />
            <span className="vpc-traffic-dot" style={{ background: "#febc2e" }} />
            <span className="vpc-traffic-dot" style={{ background: "#28c840" }} />
          </div>
          <div className="vpc-nav-icons" aria-hidden="true">
            <IconArrowLeft size={14} />
            <IconArrowRight size={14} className="vpc-nav-icon-dim" />
            <IconLayoutSidebar size={14} className="vpc-nav-icon-sep" />
          </div>
        </div>
        <div className="vpc-breadcrumb">
          <span>设置</span>
          <span className="vpc-breadcrumb-sep">/</span>
          <span className="vpc-breadcrumb-current">{activeTabLabel}</span>
        </div>
      </div>

      <div className="vpc-body">
        <nav className="vpc-rail" aria-hidden="true">
          <div className="vpc-rail-group">
            <span className="vpc-rail-btn">
              <IconHome size={16} stroke={1.7} />
            </span>
            <span className="vpc-rail-btn">
              <IconPuzzle size={16} stroke={1.7} />
            </span>
            <span className="vpc-rail-btn">
              <IconClock size={16} stroke={1.7} />
            </span>
            <span className="vpc-rail-btn">
              <IconTrendingUp size={16} stroke={1.7} />
            </span>
          </div>
          <div className="vpc-rail-group">
            <span className="vpc-rail-btn is-active">
              <IconSettingsFilled size={16} />
            </span>
            <span className="vpc-rail-avatar">林</span>
          </div>
        </nav>

        <aside className="vpc-sidebar" aria-label="设置导航">
          <div className="vpc-sidebar-top">
            <div className="vpc-sidebar-heading">设置</div>
            <button type="button" className="vpc-sidebar-back">
              <IconArrowLeft size={13} aria-hidden="true" />
              <span>返回</span>
            </button>
          </div>

          <div className="vpc-sidebar-groups">
            {SIDEBAR_GROUPS.map((group) => (
              <div key={group.label}>
                <div className="vpc-sidebar-group-label">{group.label}</div>
                <div className="vpc-sidebar-list">
                  {group.items.map((item) => {
                    const Icon = item.icon
                    const isActive = item.tab === tab
                    const clickable = Boolean(item.tab)
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={cx("vpc-nav-item", isActive && "is-active", !clickable && "is-static")}
                        onClick={() => item.tab && onSelectTab(item.tab)}
                      >
                        <span className="vpc-nav-item-icon" aria-hidden="true">
                          <Icon size={15} stroke={1.75} />
                        </span>
                        <span className="vpc-truncate">{item.label}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
        </aside>

        <main className="vpc-stage">
          <div className="vpc-column">
            {tab === "account" && <AccountTab />}
            {tab === "general" && <GeneralTab />}
            {tab === "models" && <ModelsTab />}
            {tab === "network" && <NetworkTab />}
            {tab === "keybindings" && <KeybindingsTab />}
          </div>
        </main>
      </div>
    </div>
  )
}
