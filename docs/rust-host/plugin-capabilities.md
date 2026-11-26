# 插件能力声明与授权

契约写到 `^2.3.0` 及以上的 TS 插件须在 `package.json` 的 `ftai.capabilities` 中预声明用到的敏感与危险能力；宿主在接口边界按声明放行，危险能力另需用户按插件授权。面向插件作者的摘要见 [plugin-contract.md](plugin-contract.md#能力声明)。

> **安全前提**：声明与授权仅约束宿主扩展接口，不提供进程沙箱或代码隔离；插件仍是用户信任的代码，具备访问用户文件与网络的完整 Node 权限。

## 能力清单（共 12 项：9 敏感 + 3 危险）

```json
"ftai": {
  "contract": "^2.5.0",
  "host": "./lib/index.js",
  "capabilities": ["tools.intercept", "approval.observe", "approval.answer"]
}
```

| 能力 | 级别 | 约束的接口 | 引入版本 |
|---|---|---|---|
| `tools.intercept` | 敏感 | 监听 `tools/pre-execute`；`ctx.tools.guard` | 2.3.0 |
| `approval.observe` | 敏感 | 监听 `approval/request` | 2.3.0 |
| `prompt.rewrite` | 敏感 | 监听 `system-prompt/assemble` | 2.3.0 |
| `llm.rewrite` | 敏感 | 监听 `llm/stream` | 2.3.0 |
| `permissions.set` | 敏感 | `permissionPresets.set`（完全访问以外的预设）、`approval.setPolicy` | 2.3.0 |
| `credentials.shared` | 敏感 | 经 `credentials.resolve` / `describe` 读取他人保管的凭据（另需按「插件 × 引用名」允许） | 2.3.0 |
| `web.routes` | 敏感 | `ctx.webServer` 的 `register` / `registerUpgrade` / `registerFallback` / `tapIndex`、`ctx.connection.fetch.register` | 2.3.0 |
| `presets.register` | 敏感 | `ctx.agentPresets.register`（注册 Agent 预设） | 2.4.0 |
| `sessions.history` | 敏感 | `ctx.sessionPersistence` 的 `list` / `stat` / `read` 以及其上的 `ctx.sessionQuery` | 2.4.0 |
| `permissions.full-access` | **危险** | `permissionPresets.set` 切到完全访问 | 2.3.0 |
| `approval.answer` | **危险** | `approval/request` 答 `allowed-once`；`tools/pre-execute` 答 `allow` 代答默认询问 | 2.3.0 |
| `ftshare.token` | **危险** | `ctx.ftshare.accessToken()` 取当前用户的 FTShare 短期访问令牌 | 2.5.0 |

### 声明校验规则
- **危险项不顶替敏感项**：切到完全访问需同时声明 `permissions.set` 与 `permissions.full-access`；经 `approval/request` 代答需同时声明 `approval.observe` 与 `approval.answer`。
- **未声明即调用**：注册监听或网页路由时同步抛错，调用服务返回 `plugin/capability-not-declared`。声明了但未使用允许正常加载。
- **安装门禁**：`ftai.capabilities` 必须是字符串数组且不得包含本版本不认识的能力名，否则拒绝安装（`plugin_capabilities_invalid`）；市场上架校验限制单版本最多 32 项、单项不超过 64 字符。
- **旧契约兼容**：仅对 `ftai.contract` 下限 ≥ `2.3.0` 的插件强制声明；更早契约插件视为声明全部能力并在详情页标「未声明能力」，但危险项照常要求用户授权。
- **一方插件与 `ftai app`**：一方插件同样须声明能力，免于人工授权；`ftai app` 命令行装入 profile 的插件声明了危险项即视为授权（与用户插件进程的授权互不沿用）。
- **无归属调用**：经 `agent.ctx` 发起且不归属插件的调用不查声明，但危险项一律不可授权（代答与切完全访问不算数，取 FTShare 令牌报 `ftshare/not-allowed`）。

## 危险能力的按插件授权

授权按插件包名存储在宿主 `plugins/trust.json`（`crates/plugin-host/src/trust.rs`）：**升级保留，卸载删除**；用户可在插件详情页或设置「功能与插件 → 插件权限」撤销。授权均在插件**首次实际调用时**询问，安装时不问。

1. **切换为完全访问（`permissions.full-access`）**
   - 未授权时在桌面端弹框「插件 {插件} 请求将对话「{对话名}」切换为完全访问」，提供「仅允许本次」「始终允许此插件」「拒绝」，最多等待 **60 秒**；多个请求排队，一次只弹一个；答「始终允许此插件」时，同一插件对同一能力还在排队的请求一并放行，不再逐条弹；关闭弹框或超时按拒绝。
   - 拒绝、超时或桌面端未打开时返回 `permission/full-access-not-allowed`，对话权限不变；撤销授权不会将已切至完全访问的会话切回。
   - 用户主动切换（界面、远程控制、`ftai app --preset`）不受限制。
2. **代为批准操作（`approval.answer`）**
   - 未授权时，插件的 `allowed-once` / `allow` 视为未表态，继续流转至审批卡；桌面端审批卡附加「插件 {插件} 建议批准」及「批准，并允许 {插件} 今后代为批准」选项（批准本次并授权）。
   - 收紧结论（拒绝、取消、要求审批）无需授权；审批策略 `never` 与「替我审批」仍优先于插件代答；无界面应答时未授权代答不算数；手机端审批卡不显示插件建议与授权选项。
3. **获取 FTShare 短期访问令牌（`ftshare.token`，SDK 2.5.0）**
   - 走与「切换为完全访问」相同的 60 秒按插件弹框流程，但授权**额外按 FtAi 登录用户隔离**（切换登录账号后重新询问，插件权限组仅列出当前用户的该项授权）。
   - 未登录时直接返回 `ftshare/signed-out`（不弹框）；未授权、拒绝、超时或桌面端未打开返回 `ftshare/not-allowed`；向账号服务经 OAuth2 Token Exchange 换取令牌失败返回 `ftshare/unavailable`。
   - 同一用户与主体在一枚令牌的前一半有效期内复用缓存令牌（保证返回令牌至少剩余一半有效期）；仅以 `Authorization: Bearer` 访问 FTShare 网关，不暴露完整用户身份。

## 界面展示与商店外安装强提示

- **能力展示口径**：界面统一称「插件申请的敏感权限」，逐项展示动作名称与说明，危险项右侧标「需你允许」或「已授权 + 撤销授权」；列表下方固定提示「敏感权限仅涉及 FtAi 提供的接口。插件仍可访问你有权访问的全部文件与网络。」
- **按包名安装强提示**：要安装的 `包名@版本` 不在插件市场中（含版本未上架/已撤回、拉不到市场列表，或仅写包名/标签/范围无法确定市场精确版本）时，首次安装该包展示警告样式确认框「安装未上架的插件」，列出发布者、发布时间与声明能力，须勾选「我已了解上述风险」才可继续安装；已安装插件换版本不再重复提示。
- **风险文案红线**：统一使用否定式书面语「切勿安装来源不明或作者不可信的插件」，不使用口语化表述。
