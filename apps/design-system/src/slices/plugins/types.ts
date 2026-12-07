export type PluginSliceTabId = "plugins" | "packs" | "skills" | "mcp" | "devices" | "teamIm" | "chatSync"

export type PluginSliceVariant = "baseline" | "pure-modern"

export const PLUGIN_SLICE_TABS: { id: PluginSliceTabId; label: string; group: "center" | "feature" }[] = [
  { id: "plugins", label: "插件", group: "center" },
  { id: "packs", label: "能力包", group: "center" },
  { id: "skills", label: "技能", group: "center" },
  { id: "mcp", label: "MCP", group: "center" },
  { id: "devices", label: "设备", group: "feature" },
  { id: "teamIm", label: "团队消息助手", group: "feature" },
  { id: "chatSync", label: "私信助手", group: "feature" },
]

export interface MockTsPlugin {
  id: string
  name: string
  version: string
  description: string
  enabled: boolean
  updateVersion?: string
  origin?: "official" | "community"
  category: string
  featured?: boolean
  status?: "installed" | "updateAvailable" | "available"
  tone: string
  monogram: string
}

export interface MockPack {
  id: string
  name: string
  version: string
  description: string
  enabled: boolean
  builtin?: boolean
  skills: number
  mcp: number
  category: string
  author: string
  featured?: boolean
  updateVersion?: string
  status: "installed" | "updateAvailable" | "available"
  tone: string
  monogram: string
}

export interface MockSkill {
  id: string
  name: string
  command: string
  description: string
  scope: "user" | "repo" | "pack" | "system"
  sourceLabel: string
  fromPack?: string
  enabled: boolean
}

export interface MockMcpServer {
  id: string
  title: string
  transport: "HTTP" | "STDIO"
  state: "ready" | "failed" | "needsLogin" | "disabled"
  statusLabel: string
  tools: number
  description: string
  fromPack?: string
  enabled: boolean
}

export interface MockConversation {
  id: string
  title: string
  sender: string
  preview: string
  time: string
  messages: { id: string; sender: string; time: string; text: string; attachment?: string }[]
}

export const INSTALLED_TS_PLUGINS: MockTsPlugin[] = [
  {
    id: "@example/plugin-team-im",
    name: "团队消息助手",
    version: "1.4.2",
    description: "只读查询本机团队即时通讯会话与群聊消息，支持按时间范围同步与关键词检索。",
    enabled: true,
    updateVersion: "1.5.0",
    origin: "official",
    category: "办公协作",
    status: "updateAvailable",
    tone: "#2563eb",
    monogram: "协",
  },
  {
    id: "@example/plugin-chat-sync",
    name: "私信助手",
    version: "1.2.0",
    description: "只读查询本机单聊与群聊消息，本地加密归档，不代发消息。",
    enabled: true,
    origin: "official",
    category: "办公协作",
    status: "installed",
    tone: "#16a34a",
    monogram: "聊",
  },
  {
    id: "@example/plugin-pages",
    name: "静态站点发布",
    version: "0.9.4",
    description: "在对话中将静态页面或报告一键发布为可分享的站点，支持权限管理与版本回滚。",
    enabled: false,
    origin: "official",
    category: "效率工具",
    status: "installed",
    tone: "#7c3aed",
    monogram: "站",
  },
]

export const MARKET_TS_PLUGINS: MockTsPlugin[] = [
  {
    id: "@ftai/plugin-linear-sync",
    name: "Linear 需求同步",
    version: "2.1.0",
    description: "自动拉取迭代任务与评论上下文，支持在对话中快速创建与更新 Issue。",
    enabled: false,
    origin: "official",
    category: "精选插件",
    featured: true,
    status: "available",
    tone: "#4f46e5",
    monogram: "Li",
  },
  {
    id: "@ftai/plugin-feishu-docs",
    name: "飞书文档助理",
    version: "1.3.1",
    description: "读取与检索飞书云文档、多维表格与知识库，直接作为对话引用来源。",
    enabled: false,
    origin: "official",
    category: "精选插件",
    featured: true,
    status: "available",
    tone: "#0284c7",
    monogram: "飞",
  },
  {
    id: "@example/plugin-team-im",
    name: "团队消息助手",
    version: "1.5.0",
    description: "只读查询本机团队即时通讯消息，支持每日摘要与待回复提醒。",
    enabled: true,
    updateVersion: "1.5.0",
    origin: "official",
    category: "办公协作",
    status: "updateAvailable",
    tone: "#2563eb",
    monogram: "协",
  },
  {
    id: "@ftai/plugin-calendar-bridge",
    name: "日程与会议纪要",
    version: "1.0.8",
    description: "汇总当日会议日程，会前自动整理相关文档与历史决策记录。",
    enabled: false,
    origin: "community",
    category: "办公协作",
    status: "available",
    tone: "#d97706",
    monogram: "日",
  },
  {
    id: "@ftai/plugin-sentry-triage",
    name: "Sentry 故障分诊",
    version: "1.1.4",
    description: "按发布版本聚合并分析线上异常堆栈，辅助定位根因与提交记录。",
    enabled: false,
    origin: "official",
    category: "研发效率",
    status: "available",
    tone: "#dc2626",
    monogram: "Se",
  },
  {
    id: "@ftai/plugin-figma-specs",
    name: "Figma 设计稿标注",
    version: "0.8.2",
    description: "直接读取设计稿节点尺寸、色值与切图资源，辅助前端高保真还原。",
    enabled: false,
    origin: "community",
    category: "研发效率",
    status: "available",
    tone: "#059669",
    monogram: "Fi",
  },
]

export const INSTALLED_PACKS: MockPack[] = [
  {
    id: "pack-finance-research",
    name: "财经投研套件",
    version: "2.3.0",
    description: "涵盖财报速读、行业对比、行情异动归因与机构研报整理。",
    enabled: true,
    skills: 6,
    mcp: 2,
    category: "金融投研",
    author: "FtAi 官方",
    updateVersion: "2.4.0",
    status: "updateAvailable",
    tone: "#2563eb",
    monogram: "研",
  },
  {
    id: "pack-office-docs",
    name: "办公文档增强",
    version: "1.8.1",
    description: "内置 PDF 解析、表格透视、PPT 大纲生成与长文校对技能。",
    enabled: true,
    builtin: true,
    skills: 5,
    mcp: 0,
    category: "文档协作",
    author: "FtAi 内置",
    status: "installed",
    tone: "#0891b2",
    monogram: "文",
  },
  {
    id: "pack-code-review",
    name: "代码审查与重构",
    version: "1.4.0",
    description: "结合提交差异自动检查安全边界、性能隐患与测试覆盖缺口。",
    enabled: true,
    skills: 4,
    mcp: 1,
    category: "研发工程",
    author: "FtAi 官方",
    status: "installed",
    tone: "#4f46e5",
    monogram: "审",
  },
  {
    id: "pack-data-viz",
    name: "图表与简报设计",
    version: "1.1.2",
    description: "一键生成现代扁平信息图、净值对比曲线与可导出动态短视频。",
    enabled: false,
    skills: 3,
    mcp: 0,
    category: "内容创作",
    author: "FtAi 官方",
    status: "installed",
    tone: "#d97706",
    monogram: "图",
  },
]

export const MARKET_PACKS: MockPack[] = [
  {
    id: "pack-quant-factors",
    name: "量化因子回测助手",
    version: "1.6.0",
    description: "提供多因子截面检验、回撤归因与策略脚本生成模板。",
    enabled: false,
    skills: 5,
    mcp: 1,
    category: "金融投研",
    author: "FtAi 官方",
    featured: true,
    status: "available",
    tone: "#0284c7",
    monogram: "量",
  },
  {
    id: "pack-finance-research",
    name: "财经投研套件",
    version: "2.4.0",
    description: "新增港股公告摘要与季报指标横向对比工作流。",
    enabled: true,
    skills: 7,
    mcp: 2,
    category: "金融投研",
    author: "FtAi 官方",
    featured: true,
    updateVersion: "2.4.0",
    status: "updateAvailable",
    tone: "#2563eb",
    monogram: "研",
  },
  {
    id: "pack-sql-analyst",
    name: "数据仓库分析",
    version: "1.2.4",
    description: "连接只读库表元数据，自动生成 SQL 查询与口径校验说明。",
    enabled: false,
    skills: 4,
    mcp: 1,
    category: "研发工程",
    author: "数据平台组",
    featured: true,
    status: "available",
    tone: "#7c3aed",
    monogram: "库",
  },
  {
    id: "pack-product-prd",
    name: "产品需求与评审",
    version: "1.0.9",
    description: "按团队模板起草 PRD、拆解验收清单并自动对照边界异常。",
    enabled: false,
    skills: 3,
    mcp: 0,
    category: "文档协作",
    author: "产品设计组",
    status: "available",
    tone: "#059669",
    monogram: "需",
  },
]

export const MOCK_SKILLS: MockSkill[] = [
  {
    id: "skill-financial-brief",
    name: "财报核心要点提炼",
    command: "/earnings-brief",
    description: "提取营收增速、毛利率变化、现金流与管理层指引，输出结构化一页纸简报。",
    scope: "pack",
    sourceLabel: "来自 财经投研套件",
    fromPack: "财经投研套件",
    enabled: true,
  },
  {
    id: "skill-zh-polish",
    name: "中文文案润色",
    command: "/zh-polish",
    description: "针对界面文案、公告说明与产品文档进行语感优化，消除翻译腔与冗余修饰。",
    scope: "user",
    sourceLabel: "用户",
    enabled: true,
  },
  {
    id: "skill-bump-version",
    name: "版本发布与变更日志",
    command: "/bump-version",
    description: "汇总开源内核与装配仓提交记录，生成双语 CHANGELOG 并校验构建产物。",
    scope: "repo",
    sourceLabel: "项目",
    enabled: true,
  },
  {
    id: "skill-pr-review",
    name: "提交差异深度走查",
    command: "/diff-review",
    description: "按安全边界、并发竞态与跨平台兼容维度审查当前分支改动。",
    scope: "pack",
    sourceLabel: "来自 代码审查与重构",
    fromPack: "代码审查与重构",
    enabled: true,
  },
  {
    id: "skill-slide-outline",
    name: "演示文稿大纲生成",
    command: "/slides-outline",
    description: "将长文研报拆分为逻辑清晰的汇报页结构与关键数据图建议。",
    scope: "pack",
    sourceLabel: "来自 办公文档增强",
    fromPack: "办公文档增强",
    enabled: false,
  },
]

export const MOCK_MCP_SERVERS: MockMcpServer[] = [
  {
    id: "mcp-notion",
    title: "Notion 知识库",
    transport: "HTTP",
    state: "ready",
    statusLabel: "已就绪",
    tools: 18,
    description: "检索团队 Wiki、需求文档与会议纪要，支持结构化写入。",
    enabled: true,
  },
  {
    id: "mcp-sentry",
    title: "Sentry 线上监控",
    transport: "HTTP",
    state: "needsLogin",
    statusLabel: "需要登录",
    tools: 0,
    description: "授权令牌已过期，请重新登录以查询异常事件与发布状态。",
    enabled: true,
  },
  {
    id: "mcp-market-feed",
    title: "实时行情数据服务",
    transport: "STDIO",
    state: "ready",
    statusLabel: "已就绪",
    tools: 12,
    description: "查询 A 股、港股与美股行情快照、历史 K 线及公告索引。",
    fromPack: "财经投研套件",
    enabled: true,
  },
  {
    id: "mcp-postgres-ro",
    title: "分析库只读代理",
    transport: "STDIO",
    state: "failed",
    statusLabel: "连接失败",
    tools: 0,
    description: "无法连接至 10.24.8.15:5432（connection refused），请检查内网代理设置。",
    enabled: true,
  },
  {
    id: "mcp-context7",
    title: "Context7 开发文档",
    transport: "HTTP",
    state: "ready",
    statusLabel: "已就绪",
    tools: 2,
    description: "按版本检索 React、Tailwind、Electron 等开源框架官方文档。",
    enabled: false,
  },
]

export const TEAM_IM_CONVERSATIONS: MockConversation[] = [
  {
    id: "im-1",
    title: "桌面端视觉升级专项群",
    sender: "陈林",
    preview: "设置页纯白现代版实机效果很利落，下午同步下插件中心和设备页的预览稿。",
    time: "14:52",
    messages: [
      {
        id: "m1",
        sender: "林夏",
        time: "14:38",
        text: "设置页个人指令单层卡片改完后清爽多了，深色模式的边框对比也很自然。",
      },
      {
        id: "m2",
        sender: "陈林",
        time: "14:52",
        text: "设置页纯白现代版实机效果很利落，下午同步下插件中心和设备页的预览稿，大家统一过一遍。",
      },
    ],
  },
  {
    id: "im-2",
    title: "周明",
    sender: "周明",
    preview: "附件《v0.1.33 发版验证清单.xlsx》已经更新，麻烦确认 Windows 安装包签名项。",
    time: "11:20",
    messages: [
      {
        id: "m3",
        sender: "周明",
        time: "11:20",
        text: "发版验证清单已经更新，麻烦确认 Windows 安装包签名与自动更新回滚项。",
        attachment: "v0.1.33 发版验证清单.xlsx",
      },
    ],
  },
  {
    id: "im-3",
    title: "客户端架构与插件 SDK",
    sender: "赵越",
    preview: "FeaturePage 的列宽与 SettingsPage 共用 --settings-content-width，切页不会跳动。",
    time: "昨天",
    messages: [
      {
        id: "m4",
        sender: "赵越",
        time: "昨天 18:14",
        text: "确认过 FeaturePage 已经复用 .settings-column，只要把现代字阶与控件规则同步覆盖到 .feature-page，所有一方插件都能平滑受益。",
      },
    ],
  },
]

export const CHAT_SYNC_CONVERSATIONS: MockConversation[] = [
  {
    id: "cs-1",
    title: "产品体验核心用户群",
    sender: "王珂",
    preview: "新版远程控制直接扫码就能看本机任务进度，地铁上审批一次过很方便。",
    time: "15:10",
    messages: [
      {
        id: "w1",
        sender: "王珂",
        time: "15:10",
        text: "新版远程控制直接扫码就能看本机任务进度，地铁上审批一次过很方便。如果设备页把多余的小灰标签精简一下就更耐看了。",
      },
    ],
  },
  {
    id: "wx-2",
    title: "李哲",
    sender: "李哲",
    preview: "周五下午 3 点一起过一下 Q4 投研能力包的开放计划，资料我晚点发群里。",
    time: "13:05",
    messages: [
      {
        id: "w2",
        sender: "李哲",
        time: "13:05",
        text: "周五下午 3 点一起过一下 Q4 投研能力包的开放计划，资料我晚点发群里。",
      },
    ],
  },
  {
    id: "wx-3",
    title: "AI 桌面端内测交流",
    sender: "许宁",
    preview: "希望 MCP 列表的状态一眼就能分清哪个需要重新登录，少一点杂乱标签。",
    time: "昨天",
    messages: [
      {
        id: "w3",
        sender: "许宁",
        time: "昨天 20:41",
        text: "希望 MCP 列表的状态一眼就能分清哪个需要重新登录，少一点杂乱标签。",
      },
    ],
  },
]
