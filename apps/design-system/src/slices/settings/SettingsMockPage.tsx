import {
  IconAdjustmentsHorizontal,
  IconApps,
  IconAppWindow,
  IconArchive,
  IconArrowBackUp,
  IconArrowFork,
  IconArrowLeft,
  IconArrowRight,
  IconBrandOpenai,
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
} from "@tabler/icons-react"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { cn } from "../../lib/cn"
import "./settings-slice.css"

export type SettingsVariant = "baseline" | "refined" | "refined-grid"
export type SettingsTabId = "network" | "models" | "account" | "general" | "keybindings"

export const SETTINGS_TABS: { id: SettingsTabId; label: string }[] = [
  { id: "network", label: "网络" },
  { id: "models", label: "模型" },
  { id: "general", label: "常规" },
  { id: "account", label: "账户" },
  { id: "keybindings", label: "快捷键" },
]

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

function SliceSwitch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="ss-switch focus-ring"
      onClick={() => onChange(!checked)}
    >
      <span className="ss-switch-thumb" aria-hidden="true" />
    </button>
  )
}

function SliceSegmented<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T
  onChange: (v: T) => void
  options: { value: T; label: string; icon?: ReactNode }[]
  label: string
}) {
  return (
    <div className={cn("ss-segmented", options.length === 2 && "is-two")} role="radiogroup" aria-label={label}>
      {options.map((opt) => {
        const selected = opt.value === value
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={selected}
            className={cn("ss-seg-item focus-ring", selected && "is-selected")}
            onClick={() => onChange(opt.value)}
          >
            {opt.icon}
            <span className="truncate">{opt.label}</span>
          </button>
        )
      })}
    </div>
  )
}

function SliceGroup({
  title,
  description,
  action,
  cardClassName,
  children,
}: {
  title?: string
  description?: string
  action?: ReactNode
  cardClassName?: string
  children: ReactNode
}) {
  return (
    <section>
      {(title || description || action) && (
        <div className="ss-group-header">
          <div>
            {title && <h3 className="ss-group-title">{title}</h3>}
            {description && <p className="ss-group-desc">{description}</p>}
          </div>
          {action && <div className="shrink-0">{action}</div>}
        </div>
      )}
      <div className={cn("ss-card", cardClassName)}>{children}</div>
    </section>
  )
}

function SliceRow({
  title,
  description,
  titleSuffix,
  icon,
  action,
  content,
  compact,
  onOpen,
}: {
  title: string
  description?: string
  titleSuffix?: ReactNode
  icon?: ReactNode
  action?: ReactNode
  content?: ReactNode
  compact?: boolean
  onOpen?: () => void
}) {
  const singleLine = !description && !content
  const copy = (
    <div className="ss-row-copy">
      <div className="ss-row-title-line">
        <span className="ss-row-title">{title}</span>
        {titleSuffix}
      </div>
      {description && <div className="ss-row-desc">{description}</div>}
    </div>
  )
  const leading = icon ? (
    <div className="ss-row-leading">
      <span className="ss-row-icon" aria-hidden="true">
        {icon}
      </span>
      {copy}
    </div>
  ) : (
    copy
  )

  if (onOpen) {
    return (
      <button type="button" className={cn("ss-row ss-row-link", singleLine && "is-single", compact && "is-compact")} onClick={onOpen}>
        {leading}
        <div className="ss-row-control">
          {action}
          <IconChevronRight className="ss-chevron size-4 shrink-0" aria-hidden="true" />
        </div>
      </button>
    )
  }

  return (
    <div className={cn("ss-row", singleLine && "is-single", compact && "is-compact", content && "is-stacked")}>
      <div className={content ? "ss-row-main" : "contents"}>
        {leading}
        {action && <div className="ss-row-control">{action}</div>}
      </div>
      {content}
    </div>
  )
}

/* ── 页签 1：网络（重点对比：基准杂乱表单 vs 微调重组表单） ───────────── */

const QUICK_URLS = [
  { label: "api.github.com", url: "https://api.github.com" },
  { label: "huggingface.co", url: "https://huggingface.co" },
  { label: "query1.finance.yahoo.com", url: "https://query1.finance.yahoo.com" },
]

function NetworkTab({ variant }: { variant: SettingsVariant }) {
  const isBaseline = variant === "baseline"
  const [proxyMode, setProxyMode] = useState<"off" | "system" | "manual">("system")
  const [proxyUrl, setProxyUrl] = useState("http://127.0.0.1:7890")
  const [proxyUser, setProxyUser] = useState("")
  const [proxyPass, setProxyPass] = useState("")
  const [noProxy, setNoProxy] = useState("localhost,127.0.0.1")
  const [testUrl, setTestUrl] = useState(QUICK_URLS[0].url)
  const [testing, setTesting] = useState(false)
  const [showSpinner, setShowSpinner] = useState(false)
  const [result, setResult] = useState<string | null>(null)
  const [registry, setRegistry] = useState<"npmmirror" | "npmjs">("npmmirror")
  const timersRef = useRef<number[]>([])

  useEffect(() => () => timersRef.current.forEach((id) => window.clearTimeout(id)), [])

  function runTest() {
    if (testing) return
    setTesting(true)
    setResult(null)
    timersRef.current.push(
      window.setTimeout(() => setShowSpinner(true), 240),
      window.setTimeout(() => {
        setShowSpinner(false)
        setTesting(false)
        setResult("连接正常 · 142 ms · 经代理 127.0.0.1:7890 · 来自代理环境变量")
      }, 780),
    )
  }

  const modeHint =
    proxyMode === "off"
      ? "全部直连，忽略系统设置与代理环境变量。"
      : proxyMode === "system"
        ? "使用操作系统的代理设置与代理环境变量。"
        : "只使用下方填写的配置，忽略系统设置与代理环境变量。"

  /* 基准形态：100% 忠实还原当前实机排布（无标题孤岛卡 + 拆分两行测试 + 宽轨道二选一） */
  if (isBaseline) {
    return (
      <>
        <header className="ss-page-header">
          <div>
            <h2 className="ss-page-title">网络</h2>
            <p className="ss-page-desc">
              配置应用访问网络时使用的代理：模型对话、联网搜索、网页抓取与内部服务访问都按它连接。终端与命令仍使用你自己的代理环境变量。
            </p>
          </div>
        </header>
        <div className="ss-groups">
          <SliceGroup>
            <SliceRow
              title="代理模式"
              description={modeHint}
              action={
                <SliceSegmented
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
            {proxyMode === "system" && <SliceRow title="当前生效" description="全部流量经 127.0.0.1:7890 · 来自代理环境变量" />}
          </SliceGroup>

          {proxyMode === "manual" && (
            <SliceGroup>
              <SliceRow
                title="代理地址"
                action={<input type="text" className="ss-input" value={proxyUrl} onChange={(e) => setProxyUrl(e.target.value)} aria-label="代理地址" />}
              />
              <SliceRow
                title="用户名"
                action={
                  <input
                    type="text"
                    className="ss-input"
                    value={proxyUser}
                    onChange={(e) => setProxyUser(e.target.value)}
                    placeholder="代理需要认证时填写"
                    aria-label="用户名"
                  />
                }
              />
              <SliceRow
                title="密码"
                action={
                  <input
                    type="password"
                    className="ss-input"
                    value={proxyPass}
                    onChange={(e) => setProxyPass(e.target.value)}
                    placeholder="留空则不修改"
                    aria-label="密码"
                  />
                }
              />
              <SliceRow
                title="绕过列表"
                description="命中的主机直连，不经代理。多项用逗号分隔。"
                action={<input type="text" className="ss-input" value={noProxy} onChange={(e) => setNoProxy(e.target.value)} aria-label="绕过列表" />}
              />
              <SliceRow
                title="保存手动配置"
                description="保存后立即生效，无需重启。"
                action={
                  <button type="button" className="ss-btn is-primary focus-ring">
                    保存
                  </button>
                }
              />
            </SliceGroup>
          )}

          <SliceGroup>
            <SliceRow
              title="测试地址"
              description="用于验证当前出网代理配置能否正常访问的目标地址。"
              action={<input type="text" className="ss-input" value={testUrl} onChange={(e) => setTestUrl(e.target.value)} aria-label="测试地址" />}
              content={
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-caption text-faint-foreground">快速填写</span>
                  {QUICK_URLS.map((item) => (
                    <button
                      key={item.url}
                      type="button"
                      className={cn("ss-pill focus-ring", testUrl === item.url && "is-active")}
                      onClick={() => setTestUrl(item.url)}
                    >
                      {item.url}
                    </button>
                  ))}
                </div>
              }
            />
            <SliceRow
              title="测试连接"
              description={testing ? "正在测试…" : (result ?? undefined)}
              action={
                <button type="button" className="ss-btn focus-ring" disabled={testing} onClick={runTest}>
                  {showSpinner && <IconLoader2 className="size-3.5 animate-spin" />}
                  测试连接
                </button>
              }
            />
          </SliceGroup>

          <SliceGroup title="下载源">
            <SliceRow
              title="从这里下载插件、数据源与能力包"
              description="安装插件、数据源与能力包（npm 来源）时使用的 npm 源。切换后下一次安装就用新的源，已安装的不受影响。"
              action={
                <SliceSegmented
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
          </SliceGroup>
        </div>
      </>
    )
  }

  /* 微调形态：保留基准柔和气质，重整分组层级、合并测试条、紧凑状态行与手动配置表单 */
  return (
    <>
      <header className="ss-page-header">
        <div>
          <h2 className="ss-page-title">网络</h2>
          <p className="ss-page-desc">
            配置应用访问网络时使用的代理：模型对话、联网搜索、网页抓取与内部服务访问都按它连接。终端与命令仍使用你自己的代理环境变量。
          </p>
        </div>
      </header>
      <div className="ss-groups">
        <SliceGroup title="代理">
          <SliceRow
            title="代理模式"
            description={modeHint}
            action={
              <SliceSegmented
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
            <SliceRow
              title="当前生效"
              action={
                <span className="ss-status-value">
                  <span className="ss-status-dot" aria-hidden="true" />
                  <span className="font-mono text-xs">127.0.0.1:7890</span>
                  <span className="ss-status-sep">·</span>
                  <span>来自代理环境变量</span>
                </span>
              }
            />
          )}
          {proxyMode === "manual" && (
            <div className="ss-inline-form">
              <div className="ss-form-grid">
                <label className="ss-field is-span2">
                  <span className="ss-field-label">代理地址</span>
                  <input
                    type="text"
                    className="ss-input is-full"
                    value={proxyUrl}
                    onChange={(e) => setProxyUrl(e.target.value)}
                    placeholder="例如 http://127.0.0.1:7890"
                  />
                </label>
                <label className="ss-field">
                  <span className="ss-field-label">用户名</span>
                  <input
                    type="text"
                    className="ss-input is-full"
                    value={proxyUser}
                    onChange={(e) => setProxyUser(e.target.value)}
                    placeholder="需要认证时填写"
                  />
                </label>
                <label className="ss-field">
                  <span className="ss-field-label">密码</span>
                  <input
                    type="password"
                    className="ss-input is-full"
                    value={proxyPass}
                    onChange={(e) => setProxyPass(e.target.value)}
                    placeholder="留空则不修改"
                  />
                </label>
                <label className="ss-field is-span2">
                  <span className="ss-field-label">绕过列表</span>
                  <input
                    type="text"
                    className="ss-input is-full"
                    value={noProxy}
                    onChange={(e) => setNoProxy(e.target.value)}
                    placeholder="localhost,127.0.0.1,*.corp"
                  />
                  <span className="ss-field-hint">命中的主机直连，不经代理。多项用逗号分隔。</span>
                </label>
              </div>
              <div className="ss-inline-form-footer">
                <span className="ss-field-hint">保存后立即生效，无需重启。</span>
                <button type="button" className="ss-btn is-primary focus-ring">
                  保存
                </button>
              </div>
            </div>
          )}
        </SliceGroup>

        <SliceGroup title="连接测试" description="验证当前代理配置能否正常访问目标地址，回车或点击测试即可探测。">
          <div className="ss-test-box">
            <div className="ss-test-bar">
              <input
                type="text"
                className="ss-input is-full font-mono"
                value={testUrl}
                onChange={(e) => setTestUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") runTest()
                }}
                placeholder="例如 https://api.github.com"
                aria-label="测试地址"
              />
              <button type="button" className="ss-btn focus-ring shrink-0" disabled={testing} onClick={runTest}>
                {showSpinner && <IconLoader2 className="size-3.5 animate-spin" />}
                测试连接
              </button>
            </div>
            <div className="ss-quick-row">
              <span className="ss-quick-label">快速填写</span>
              {QUICK_URLS.map((item) => (
                <button
                  key={item.url}
                  type="button"
                  className={cn("ss-pill focus-ring", testUrl === item.url && "is-active")}
                  onClick={() => setTestUrl(item.url)}
                >
                  {item.url}
                </button>
              ))}
            </div>
            {(testing || result) && (
              <div className="ss-test-result" role="status">
                {testing ? (
                  <>
                    <IconLoader2 className="size-3.5 animate-spin text-muted-foreground" />
                    <span>正在测试连接…</span>
                  </>
                ) : (
                  <>
                    <IconCircleCheck className="ss-result-ok size-3.5 shrink-0" />
                    <span>{result}</span>
                  </>
                )}
              </div>
            )}
          </div>
        </SliceGroup>

        <SliceGroup title="下载源">
          <SliceRow
            title="从这里下载插件、数据源与能力包"
            description="安装插件、数据源与能力包（npm 来源）时使用的 npm 源。切换后下一次安装生效，已安装的不受影响。"
            action={
              <SliceSegmented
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
        </SliceGroup>
      </div>
    </>
  )
}

/* ── 页签 2：模型（完整 10 项服务商，直观看单列紧凑 vs 双列网格） ───────── */

const MODEL_PRESETS = [
  { id: "openrouter", name: "OpenRouter", desc: "聚合 Claude、Gemini、DeepSeek 等数百个模型，使用同一个 API Key 调用。", icon: IconRoute },
  { id: "anthropic", name: "Anthropic", desc: "Anthropic 官方 API，使用 Claude 模型。", icon: IconSparkles },
  { id: "gemini", name: "Google Gemini", desc: "Google AI Studio 官方 API，使用 Gemini 模型。", icon: IconCpu },
  { id: "deepseek", name: "DeepSeek", desc: "DeepSeek 开放平台官方 API。", icon: IconBrandOpenai },
  { id: "zhipu", name: "智谱 GLM", desc: "智谱开放平台（bigmodel.cn）官方 API。", icon: IconSparkles },
  { id: "kimi-cn", name: "Kimi Code（国内）", desc: "Kimi Code 会员编程 API，适用于中国大陆地区。", icon: IconKey },
  { id: "kimi-global", name: "Kimi Code（国际）", desc: "Kimi Code 会员编程 API，适用于中国大陆以外地区。", icon: IconKey },
  { id: "ollama", name: "Ollama", desc: "使用本机 Ollama 里的模型。需把上下文长度设为 64K 以上。", icon: IconDeviceLaptop },
  { id: "lmstudio", name: "LM Studio", desc: "连接本机 LM Studio 启动的本地模型服务。", icon: IconDeviceLaptop },
  { id: "custom", name: "自定义模型服务", desc: "接入任意兼容 OpenAI、Anthropic 或 Gemini 协议的服务。", icon: IconServerCog },
]

function ModelsTab({ variant }: { variant: SettingsVariant }) {
  const isBaseline = variant === "baseline"
  const isGrid = variant === "refined-grid"

  return (
    <>
      <header className="ss-page-header">
        <div>
          <h2 className="ss-page-title">模型</h2>
          <p className="ss-page-desc">用你自己的 API Key（BYOK）接入第三方模型。请求直接发往服务商，费用由服务商结算。</p>
        </div>
      </header>
      <div className="ss-groups">
        <SliceGroup title="已接入的服务商">
          <SliceRow
            compact={!isBaseline}
            icon={<IconBrandOpenai className="size-4" />}
            title="DeepSeek"
            titleSuffix={<span className="ss-badge-warn">未配置 Key</span>}
            description="3 个已启用模型"
            action={
              <>
                <button type="button" className="ss-btn focus-ring">
                  <IconPencil className="size-3.5" />
                  编辑
                </button>
                <button type="button" className="ss-btn focus-ring">
                  <IconTrash className="size-3.5" />
                  删除
                </button>
              </>
            }
          />
        </SliceGroup>

        <SliceGroup
          title="使用自己的 API Key"
          description="选择服务商并填入在其平台创建的 API Key，或连接本机的 Ollama、LM Studio，即可在对话中使用它们的模型。"
          cardClassName={isGrid ? "is-catalog-grid" : undefined}
        >
          {isGrid ? (
            <div className="ss-catalog-grid">
              {MODEL_PRESETS.map((item) => {
                const Icon = item.icon
                return (
                  <button key={item.id} type="button" className="ss-catalog-tile focus-ring" onClick={() => {}}>
                    <span className="ss-row-icon is-compact" aria-hidden="true">
                      <Icon className="size-3.5" />
                    </span>
                    <div className="ss-catalog-tile-copy">
                      <div className="ss-row-title truncate">{item.name}</div>
                      <div className="ss-catalog-tile-desc">{item.desc}</div>
                    </div>
                    <IconChevronRight className="ss-chevron size-3.5 shrink-0" aria-hidden="true" />
                  </button>
                )
              })}
            </div>
          ) : (
            MODEL_PRESETS.map((item) => {
              const Icon = item.icon
              return (
                <SliceRow
                  key={item.id}
                  compact={!isBaseline}
                  icon={<Icon className={isBaseline ? "size-4" : "size-3.5"} />}
                  title={item.name}
                  description={item.desc}
                  onOpen={() => {}}
                />
              )
            })
          )}
        </SliceGroup>
      </div>
    </>
  )
}

/* ── 页签 3：常规（检验保留基准气质 + 微提对比度） ─────────────────────── */

function GeneralTab() {
  const [appearance, setAppearance] = useState<"auto" | "light" | "dark">("light")
  const [translucent, setTranslucent] = useState(true)
  const [lang, setLang] = useState<"system" | "zh-CN" | "en-US">("system")
  const [followUp, setFollowUp] = useState<"queue" | "steer">("queue")
  const [showContext, setShowContext] = useState(false)

  return (
    <>
      <header className="ss-page-header">
        <div>
          <h2 className="ss-page-title">常规</h2>
          <p className="ss-page-desc">外观、语言与对话的基础设置。</p>
        </div>
      </header>
      <div className="ss-groups">
        <SliceGroup title="外观与语言">
          <SliceRow
            title="明暗模式"
            description="选择应用的主题，或跟随系统设置。"
            action={
              <SliceSegmented
                label="明暗模式"
                value={appearance}
                onChange={setAppearance}
                options={[
                  { value: "auto", label: "跟随系统", icon: <IconDeviceDesktop className="size-3.5 shrink-0" /> },
                  { value: "light", label: "浅色", icon: <IconSunHigh className="size-3.5 shrink-0" /> },
                  { value: "dark", label: "深色", icon: <IconMoon className="size-3.5 shrink-0" /> },
                ]}
              />
            }
          />
          <SliceRow
            title="半透明侧边栏"
            description="在支持的系统上为左侧边栏启用毛玻璃半透明材质。"
            action={<SliceSwitch checked={translucent} onChange={setTranslucent} label="半透明侧边栏" />}
          />
          <SliceRow
            title="语言"
            description="选择界面和内置模型提示词使用的语言。"
            action={
              <SliceSegmented
                label="语言"
                value={lang}
                onChange={setLang}
                options={[
                  { value: "system", label: "跟随系统", icon: <IconLanguage className="size-3.5 shrink-0" /> },
                  { value: "zh-CN", label: "简体中文" },
                  { value: "en-US", label: "English" },
                ]}
              />
            }
          />
        </SliceGroup>

        <SliceGroup title="对话">
          <SliceRow
            title="跟进行为"
            description="模型运行时，将后续指令加入队列，或插入当前对话。"
            action={
              <SliceSegmented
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
          <SliceRow
            title="上下文用量显示"
            description="在输入框工具条显示上下文用量环。"
            action={<SliceSwitch checked={showContext} onChange={setShowContext} label="上下文用量显示" />}
          />
        </SliceGroup>

        <SliceGroup title="关于">
          <SliceRow
            title="开源许可"
            description="本应用所含依赖项的第三方声明与来源。"
            action={
              <button type="button" className="ss-btn focus-ring">
                查看
              </button>
            }
          />
        </SliceGroup>
      </div>
    </>
  )
}

/* ── 页签 4：账户 ─────────────────────────────────────────────────────── */

function AccountTab() {
  const [refreshing, setRefreshing] = useState(false)
  const timerRef = useRef<number | null>(null)
  useEffect(() => () => { if (timerRef.current) window.clearTimeout(timerRef.current) }, [])

  function refreshQuota() {
    if (refreshing) return
    setRefreshing(true)
    timerRef.current = window.setTimeout(() => setRefreshing(false), 650)
  }

  return (
    <>
      <header className="ss-page-header">
        <div>
          <h2 className="ss-page-title">账户</h2>
          <p className="ss-page-desc">管理你的 FtAi 账户，查看本周期的额度与使用情况。</p>
        </div>
      </header>
      <div className="ss-groups">
        <SliceGroup title="FtAi 账户">
          <SliceRow
            title="林深"
            description="linshen@example.com"
            action={
              <>
                <button type="button" className="ss-btn focus-ring">
                  账户管理
                </button>
                <button type="button" className="ss-btn focus-ring">
                  <IconLogout className="size-3.5" />
                  退出登录
                </button>
              </>
            }
          />
        </SliceGroup>

        <SliceGroup
          title="本周期额度"
          action={
            <button type="button" className="ss-btn focus-ring" disabled={refreshing} onClick={refreshQuota}>
              <IconRefresh className={cn("size-3.5", refreshing && "animate-spin")} />
              刷新
            </button>
          }
        >
          <SliceRow
            title="剩余额度"
            description="本周期约已使用 647.81 Credits，7天后重置。"
            action={
              <div className="ss-metric-stack">
                <span className="ss-metric-primary">339,318.19</span>
                <span className="ss-metric-sub">共 339,966.00 Credits</span>
              </div>
            }
            content={
              <div className="ss-meter" role="progressbar" aria-valuenow={99} aria-valuemin={0} aria-valuemax={100}>
                <span className="ss-meter-fill" style={{ width: "99.2%" }} />
              </div>
            }
          />
          <SliceRow
            title="消耗额度的调用"
            description="本周期已完成计费的模型调用次数。一次提问可能包含多次调用。"
            action={<span className="ss-readonly-val">96 次</span>}
          />
          <SliceRow
            title="额度周期"
            description="周期按北京时间计算。未用完的额度不结转，周期结束后按套餐重新发放。"
            action={<span className="ss-readonly-val">2026年11月14日 11:05 至 2026年12月14日 11:05</span>}
          />
          <SliceRow
            title="额度来源"
            description="额度来自你当前占用的团队席位，各席位独立计算。"
            action={<span className="ss-readonly-val">团队席位额度</span>}
          />
        </SliceGroup>

        <SliceGroup title="统一身份鉴权" description="登录企业 SSO 后，Agent 可在授权范围内直接访问已配置的外部服务。">
          <SliceRow
            title="身份密钥"
            description="已于 2026年11月9日 登录到 SSO 账号 linshen"
            action={
              <>
                <button type="button" className="ss-btn focus-ring">
                  退出登录
                </button>
                <button type="button" className="ss-btn focus-ring">
                  <IconKey className="size-3.5" />
                  重新登录
                </button>
              </>
            }
          />
          <SliceRow
            title="可访问服务"
            description="添加允许通过 SSO 身份访问的服务地址。"
            action={
              <button type="button" className="ss-btn focus-ring">
                <IconPlus className="size-3.5" />
                添加
              </button>
            }
          />
        </SliceGroup>
      </div>
    </>
  )
}

/* ── 页签 5：快捷键（检验纯单行列表高度微收） ─────────────────────────── */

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

function KeybindingsTab() {
  const [items, setItems] = useState(INITIAL_BINDINGS)
  const [recordingId, setRecordingId] = useState<string | null>(null)
  const hasCustom = items.some((item) => item.keys !== item.defaultKeys)

  return (
    <>
      <header className="ss-page-header">
        <div>
          <h2 className="ss-page-title">快捷键</h2>
          <p className="ss-page-desc">自定义应用内快捷键，点击组合键可重新录制。</p>
        </div>
        <button
          type="button"
          className="ss-btn focus-ring shrink-0"
          disabled={!hasCustom}
          onClick={() => setItems((prev) => prev.map((it) => ({ ...it, keys: it.defaultKeys })))}
        >
          <IconArrowBackUp className="size-3.5" />
          全部恢复默认
        </button>
      </header>
      <div className="ss-groups">
        {(
          [
            ["general", "通用"],
            ["session", "会话"],
          ] as const
        ).map(([groupId, groupLabel]) => (
          <SliceGroup key={groupId} title={groupLabel}>
            {items
              .filter((it) => it.group === groupId)
              .map((it) => {
                const isCustom = it.keys !== it.defaultKeys
                const isRecording = recordingId === it.id
                return (
                  <SliceRow
                    key={it.id}
                    title={it.label}
                    action={
                      <>
                        <button
                          type="button"
                          className={cn("ss-kbd focus-ring", isRecording && "is-recording", !isRecording && isCustom && "is-custom")}
                          onClick={() => setRecordingId(isRecording ? null : it.id)}
                        >
                          {isRecording ? "按下新快捷键…" : it.keys}
                        </button>
                        <button
                          type="button"
                          className={cn("ss-btn is-icon focus-ring", !isCustom && "invisible")}
                          disabled={!isCustom}
                          aria-label={`恢复「${it.label}」默认快捷键`}
                          onClick={() => setItems((prev) => prev.map((x) => (x.id === it.id ? { ...x, keys: x.defaultKeys } : x)))}
                        >
                          <IconArrowBackUp className="size-3.5" />
                        </button>
                      </>
                    }
                  />
                )
              })}
          </SliceGroup>
        ))}
      </div>
    </>
  )
}

export function SettingsMockPage({
  variant,
  tab,
  onSelectTab,
}: {
  variant: SettingsVariant
  tab: SettingsTabId
  onSelectTab: (next: SettingsTabId) => void
}) {
  const activeTabLabel = SETTINGS_TABS.find((t) => t.id === tab)?.label ?? "网络"

  return (
    <div className="ss-shell" data-settings-variant={variant}>
      <div className="ss-titlebar">
        <div className="ss-traffic-lights" aria-hidden="true">
          <span className="ss-traffic-dot" style={{ background: "#ff5f57" }} />
          <span className="ss-traffic-dot" style={{ background: "#febc2e" }} />
          <span className="ss-traffic-dot" style={{ background: "#28c840" }} />
        </div>
        <div className="ss-nav-icons" aria-hidden="true">
          <IconArrowLeft className="size-3.5" />
          <IconArrowRight className="size-3.5 opacity-45" />
          <IconLayoutSidebar className="ml-1 size-3.5" />
        </div>
        <div className="ss-breadcrumb">
          <span>设置</span>
          <span className="opacity-45">/</span>
          <span className="ss-breadcrumb-current">{activeTabLabel}</span>
        </div>
      </div>

      <div className="ss-body">
        <nav className="ss-rail" aria-hidden="true">
          <div className="ss-rail-group">
            <span className="ss-rail-btn"><IconHome className="size-4" /></span>
            <span className="ss-rail-btn"><IconPuzzle className="size-4" /></span>
            <span className="ss-rail-btn"><IconClock className="size-4" /></span>
            <span className="ss-rail-btn"><IconTrendingUp className="size-4" /></span>
          </div>
          <div className="ss-rail-group">
            <span className="ss-rail-btn is-active"><IconSettingsFilled className="size-4" /></span>
            <span className="ss-rail-avatar">林</span>
          </div>
        </nav>

        <aside className="ss-sidebar" aria-label="设置导航">
          <div className="ss-sidebar-top">
            <div className="ss-sidebar-heading">设置</div>
            <button type="button" className="ss-sidebar-back">
              <IconArrowLeft className="size-3.5" />
              <span>返回</span>
            </button>
          </div>
          <div className="ss-sidebar-groups">
            {SIDEBAR_GROUPS.map((group) => (
              <div key={group.label}>
                <div className="ss-sidebar-group-label">{group.label}</div>
                <div className="ss-sidebar-list">
                  {group.items.map((item) => {
                    const Icon = item.icon
                    const isActive = item.tab === tab
                    const clickable = Boolean(item.tab)
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={cn("ss-nav-item focus-ring", isActive && "is-active", !clickable && "is-static")}
                        onClick={() => item.tab && onSelectTab(item.tab)}
                      >
                        <span className="ss-nav-item-icon" aria-hidden="true">
                          <Icon className="size-3.5" />
                        </span>
                        <span className="truncate">{item.label}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
        </aside>

        <main className="ss-stage">
          <div className="ss-column">
            {tab === "network" && <NetworkTab variant={variant} />}
            {tab === "models" && <ModelsTab variant={variant} />}
            {tab === "general" && <GeneralTab />}
            {tab === "account" && <AccountTab />}
            {tab === "keybindings" && <KeybindingsTab />}
          </div>
        </main>
      </div>
    </div>
  )
}
