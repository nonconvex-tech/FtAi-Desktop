# 内联可视化（Visualize）

模型在对话流中直接生成并展示 **SVG 示意图/架构图、HTML Mock UI、可交互演示小组件与数据图表** 的内置常驻能力。后端由 Rust 核心插件 `ftai-plugin-visualize`（`apps/rust-host/plugins/visualize`）提供，前端复用并增强应用的 MCP App 双层隔离沙箱管线（`ftai-mcp-app://` 与 `@modelcontextprotocol/ext-apps`）。

## 一、定位与工具分工

内联可视化是内置常驻能力（同 `present`、`send_file`），默认开启，不在「功能与插件」页单列开关，也不出现在「设置 → MCP」或「能力中心 → MCP」的外部服务器列表中。

宿主注册两个核心工具与一段简短的系统提示词：

| 工具 | 作用 |
|---|---|
| `visualize_read_guide` | 按需返回所选视觉模块（`diagram`、`mockup`、`interactive`、`chart`）的 FtAi 设计 Token 表、排版尺寸与代码编写规范。模型在当前对话首次绘图或切换到新模块前静默调用 |
| `show_widget` | 接收 `title`、`loading_messages` 与 `widget_code`（`<svg>` 开头的裸 SVG 或不含文档外壳的 HTML 片段），向用户内联展示可视化画布；结算时在 `tool/result.data.meta` 写入标准 `McpAppResultMeta`（`server: "ftai_visualize"`，`resourceUri: "ui://ftai-visualize/widget.html"`） |

与其他工具的职责边界：

- **对话内生成示意图、Mock UI、动态图表或可交互演示**：先调 `visualize_read_guide`，再调 `show_widget`；
- **向用户提问收集信息或选项确认**：必须调用 `ask_user_question`，不得用 `show_widget` 拼装提问表单；
- **展示或交付磁盘上已有的本机图片与成品文件**：行内配合说明用 Markdown 图片语法，单独发送本机文件用 `send_file`，声明任务最终交付物用 `present`。

## 二、流式渐进渲染与会话兼容

1. **瞬态流式通道**：`apps/rust-host/crates/agent/src/turn.rs` 的桌面跟随流（`is_follow_chunk`）在文本与思考增量之外向 `session.follow` 放行 `tool-call-delta`；手机远程控制沿用原有的 `is_interface_chunk`，协议不变。
2. **前端增量解析**：`services/rust/chat-events.ts` 在流式阶段只累积 `show_widget` 的 `tool-call-delta`（其他工具的增量丢弃），经 `lib/partial-json-widget.ts` 容错提取 `title`、`loading_messages` 与未闭合的 `widget_code`。卡片更新按墙钟 `50ms` 合并（中途跟随补放的一批增量只出一次），合并掉的尾巴由下一个增量、下一个工具调用开始或持久的 `tool/call` 补上；`stores/react/mcp-apps.ts` 同样按 `~50ms` 节流发送 `ui/notifications/tool-input-partial`。
3. **渐进绘制与定稿**：
   - `widget_code` 尚未形成可绘制节点时，容器展示 `loading_messages` 轮播骨架；
   - 流式期间每帧重绘补全了未闭合标签的标记，且不执行任何代码：先在惰性的 `<template>` 里解析，去掉 `<script>`、内嵌页面（`iframe`、`object`、`embed` 等）、`meta`/`base` 与全部 `on*` 内联事件属性，再放进画布；
   - SVG 流式期间新出现的图形柔和淡入；
   - HTML 流式期间做静态布局预览，待 `ui/notifications/tool-input` 定稿到达后一次性挂载并执行 `<script>`，同时在画布右上角叠加悬停操作栏（内联态悬停显现、侧栏全屏时常驻右上角，脱离文档流不占高度也不随超长内容滚出视口），支持复制 PNG/SVG、复制代码、下载 `.svg`/`.html`、在右侧面板展开/收起。
4. **会话格式 v4 兼容**：流式增量不落盘；落盘事件仍为标准 `assistant/message`、`tool/call`、`tool/result`（含 `meta`），与 `session-shapes.json` 完全一致，旧版可正常打开。

## 三、主题 Token 与第三方库加载

1. **设计系统对齐**：容器根据 `hostContext.theme` 同步切换 `:root` 与 `[data-theme="dark"]` 语义变量（亮色纯白表面，暗色严格对齐 `#181818` → `#212121` → `#282828` 石墨黑阶梯与方向性 scrim，控件 hover 不做颜色渐变）。
2. **同源离线静态库**：主进程 `ftai-mcp-app://<instance-id>/vendor/<file>` 只读白名单路由直接从 `dist-electron/mcp-app-vendor/` 提供随包分发的离线库（`mermaid.min.js`、`echarts.min.js`、`katex.min.js`、`katex.min.css` 及 KaTeX `woff2` 字体），断网与内网环境下零延迟可用。
3. **受控 CDN 白名单**：长尾可视化库（如 D3、Three.js）可通过 `_meta.ui.csp` 放行的 `https://esm.sh`、`https://cdn.jsdelivr.net`、`https://cdnjs.cloudflare.com` 加载。

## 四、产品约束清单

以下影响用户可见结果的约束已明确固定：

1. **内联高度上限**：内联态最大高度为 **`1440px`**（初始默认占位高度 `240px`）；超出高度的画布在容器内裁切或滚动，用户可通过操作栏全屏按钮移至右侧面板完整查看。
2. **并发活跃上限与视口休眠**：全应用最多同时保活 **`10` 个** MCP App / 可视化沙箱实例（`MCP_APP_MAX_ACTIVE = 10`）。超出上限时，优先选择当前不在视口内（`visible === false`）且处于内联模式的最早实例转入休眠（`hibernated`），释放 iframe 但保留最后一次测量的高度占位；当用户将休眠卡片滚回视口预取范围（上下 `240px`，`McpApps.tsx` `rootMargin: '240px 0px'`）时自动重建恢复（组件内部未持久化的临时前端交互状态会回到初始态；右侧面板 `fullscreen` 实例不参与自动休眠）。若同屏/全屏同时锁死满 10 个实例，第 11 个显示超限提示与手动「重新打开」按钮。
3. **单次代码体积上限**：`show_widget.widget_code` 单次最大 **`256 KB`（262,144 字节）** 且不能为空白；超出上限或缺少必填字段时工具返回参数错误，引导模型精简代码或改写为独立文件经 `present` 交付。
4. **模块枚举范围**：`visualize_read_guide.modules` 仅支持 `diagram`、`mockup`、`interactive`、`chart` 四类（单次至少传 1 项），不提供内联提问表单模块。
5. **权限预设一致性**：作为无磁盘写入、无本机凭据访问的沙箱展示工具，`visualize_read_guide` 与 `show_widget` 在全部四种权限预设（只读、工作区可写、替我审批、完全访问）下均免审批直接执行。
6. **网络与设备权限边界**：沙箱强制禁用摄像头、麦克风、地理位置权限；外网仅允许访问 `esm.sh`、`cdn.jsdelivr.net`、`cdnjs.cloudflare.com` 三个公共前端库源，其余外网请求均被协议层 CSP 阻断；`sendPrompt(text)` 只在用户刚在这个画布里点击或按键（焦点在它的 iframe 上且页面带瞬时用户激活，约 5 秒内）、且所属会话空闲可接收消息时发送文本；脚本在加载、休眠唤醒或重开会话时自动调用会被拒绝。第三方 MCP App 的 `ui/message` 不受这条限制。
7. **平台与终端范围**：支持 macOS 与 Windows 桌面端的主对话及侧聊；手机远程控制端与无界面命令行（`ftai run`）仅同步文本回复与工具记录，不渲染可视化 iframe。
