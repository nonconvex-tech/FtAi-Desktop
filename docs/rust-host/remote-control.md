# 远程控制：架构与协议

远程控制使手机小程序或另一台 FtAi 桌面端作为**控制端**，经中继服务（`/api/v1/desktop/remote/*`）端到端加密连接到同账号的**被控端**（桌面端或 Linux 服务器上的 `ftai` 宿主），远程浏览、发起与审批对话。用户可见的交互规则见 [docs/features/remote-control.md](../features/remote-control.md) 与 [docs/features/sidebar-session-list.md](../features/sidebar-session-list.md)。

## 角色与连接模型

- **被控端**（`apps/rust-host/plugins/remote-control/src/{service,relay,clients,hub,rpc,switch,join}.rs`）：任何开启远程控制的宿主（桌面端或 `ftai` CLI 宿主）。握手、端到端加密与信封协议均由中继只转发密文。
- **控制端**（`apps/rust-host/plugins/remote-control/src/controller.rs`、`packages/client/app/src/client/services/rust/{remote-devices,placement,rust-client}.ts`）：小程序或桌面端。桌面控制端通过宿主连 `/api/v1/desktop/remote/servers/{id}/ws`（复用出网代理），独立持有长期私钥凭据 `FTAI_REMOTE_CONTROL_CONTROLLER_KEY`。
- **分级与无人值守**：
  - 命令行安装的宿主开启远程控制且已登录时，由远程控制持有 `presence::hold`，允许无人值守运行并转发审批/提问；
  - 桌面端仍要求应用打开（退出桌面端即离开 `Attended` 并断开远程控制）。

## 开关、配对与添加码

- **单一开关存储**：实时开关复用插件目录 `disabled.json`（`ftai_ext::switch`，即设置「功能与插件」与设备中心/CLI `ftai remote-control on|off` 操作的同一开关）。插件常驻，关闭时不断开已配对名单与设置页访问，只停止连接中继。
- **配对策略持久化**：`storages/ftai_remote_control_switch.json`（`switch.rs`）持久化 `pairing`（`required` 默认 / `none`）；写入时 `enabled` 固定写 `Some(false)` 仅作降级兼容。
  - `required`：信任依据为「同账号 + 本机确认配对」；
  - `none`：信任依据为「同账号」，该期间接入的设备**不写入已配对名单**；切回 `required` 时会以 `handshakeFailed`（而非 `deviceRevoked`）断开未配对设备，要求重新配对。
- **添加码接入（Linux 服务器，`join.rs`）**：
  - 控制端 `startJoin` 生成一次性高强度添加码并向账号服务登记，经 `watchJoin` 追踪设备登录；被控端 `ftaiRemoteControl.join {joinCode}` 发起挂在登记上的设备登录并暂存添加码（10 分钟有效、仅存内存）。
  - 握手 HKDF 派生出额外的 32 字节会话绑定值，双方分别在 `e2e/reveal` 与 `e2e/ready` 中携带 `joinProof` 互证，通过后直接写入已配对名单并作废此前离线移除记录；随后仅新接入设备可调用一次 `join/complete` 完成可选托管凭据共享（载荷由 `AccountExtension` 扩展钩子编码/校验，30 秒超时收尾，`ftaiAccount` 命名空间始终不放开）。

## 协议与权限边界

### 1. JSON-RPC 上行方法（12 个，`rpc.rs`）
手机/控制端在端到端加密通道内调用的专用方法共 12 个（含基础会话/审批/权限与虚拟连接入口 `host/open`、添加码收尾 `join/complete`）。全部种类审批（命令、文件、浏览器、电脑操控、MCP 工具）经 `interactions.rs` 转发。

### 2. 虚拟宿主协议连接（`Caller::Controller`，43 个放行方法）
- 控制端调用 `host/open` 获取 `{methods: [{name, stream}]}` 并在同一加密连接内开启虚拟宿主协议流，之后双向以 `host/frame {frame}` 传递与本机 WebSocket 相同的 JSON 帧。每条连接最多一条虚拟流，重复 `host/open` 替换旧流。
- **默认拒绝白名单**：分发器（`crates/remote`）对 `Caller::Controller` 仅放行经 `Remote::open_to_controllers(&[…])` 显式声明的方法，其余一律返回 `unknown_method`。
- **自动化守卫**：全部 **43 个**放行方法锁定在 [`apps/rust-host/crates/host/tests/controller-methods.txt`](../../apps/rust-host/crates/host/tests/controller-methods.txt)，由 `apps/rust-host/crates/host/tests/controller_methods.rs` 真实组合宿主逐条比对，并硬断言以下敏感命名空间/方法绝不放开：
  - 终端与文件：`terminal`、`ftaiFiles`、`ftaiGit`、`ftaiWorktree`、`ftaiWorkspaceChanges`
  - 账号与凭据：`ftaiAccount`、`providers`、`pluginCredentials`、`ftaiDataSources`
  - 机器配置与执行面：`tsPlugins`、`ftaiCommandRules`、`ftaiNetwork`、`ftaiMemory`、`ftaiWebSearch`、`ftaiMcp`/`ftaiSkills`/`ftaiPacks` 写方法
  - 远程控制自身与本机数据：`ftaiRemoteControl`、`ftaiImport`、`ftaiBrowser`、`storageUsage`、`ftaiAnnouncement`
  - TS 插件：`pluginRemote`
  - 会话中途改权限：`session.setPermissionPreset`（仅允许首条消息 `setup.permissionPreset` 或专用方法调整）

### 3. 桌面控制端路由与边界（渲染进程）
- **自动重连与错误分类**：已添加设备存于本机偏好 `remote-control:devices`（`services/rust/remote-devices.ts`），网络类故障 1s→30s 指数退避自动重连；配对类/被撤销/版本过旧/未登录停止自动重连并给出对应出路（唯一错误码表 `lib/remote-device-status.ts`）。偏好不可读时拒绝添加/移除以防覆盖。
- **路由与订阅合并**：`services/rust/placement.ts` 按 `sessionId`/`projectId`/`workspaceId` 定位设备，路由请求至对应宿主；`catalog.watch`、`workspace.watch`、`interactions.watch`、`models.watch` 按设备分别订阅并合并，审批/提问 id 加 `remote:<设备>:` 前缀防冲突。
- **远程会话功能边界**：统一由 `lib/session-location.ts`（`onRemoteDevice` 与 `REMOTE_UNSUPPORTED`）控制——绑本机功能分三档处理：灰掉并提示（附件/数据源/插件输入栏）、过滤（`/` 不列本机 Skill、`@` 不列本机文件/包/异机对话）、收起（右栏/底栏/侧聊/摘要卡/worktree/本机文件打开）。审批卡仅提供「允许这一次」与「拒绝」。

## 单连接与 `4000 replaced` 退避（`relay.rs`）

服务端按 `(账号, $FTAI_HOME/installation_id)` 登记设备，同一 `server_id` 只保留一条长连接，后连上者顶替前者并向被顶者发送关闭码 `4000 replaced`。

- **稳定阈值 60 秒**：连接存活满 60 秒才清零退避计数；否则按 `200ms → 30s` 指数退避，防止同机多实例（如开发版与正式版共用 `~/.ftai`）高频互顶。
- **被动轮询恢复**：收到 `4000` 后不直接重连，改为每 **10 秒（±10%）** 轮询 `GET /api/v1/desktop/remote/servers` 查询自身 `online` 状态：
  - `online: true` → 维持 `LinkStatus::Replaced` 等待（不抢回连接）；
  - `online: false` → 按退避重连；
  - 不在列表 → 重新登记并连接。

## 后续待办

- **第二批协议放开**：远程会话附件上传、只读 Skill 与 MCP 列表、多设备 `commands.watch` 订阅。
- **不做**：经 SSH 端口转发直连远端宿主；服务端强制统一配对策略；放开终端/文件/账号/TS 插件协议。
