# FtAi Computer Use（macOS 电脑操控小程序）

本工作区包含 macOS 电脑操控小程序 `FtAi Computer Use.app`（`helper`）、JSON-RPC 协议定义（`protocol`）与自测客户端（`cli`），由宿主核心插件 `apps/rust-host/plugins/computer-use/` 经本用户临时目录下的 Unix socket 调用，前端设置与会话授权区块位于 `packages/plugins/computer-use/`。

> 开发与验证命令见根目录 `AGENTS.md`（改动后需在本目录分别带与不带 `--all-features` 各跑一遍 `cargo test --workspace`）。

## 行为不变量（由自动化测试守卫）

1. **本对话授权与撤销**（`apps/rust-host/plugins/computer-use/src/session_grants.rs`、`tests/session_grants.rs`、`packages/plugins/computer-use/src/client/react/SessionGrants.tsx`）：
   - 审批卡选择「本对话允许」在会话日志追加授权记录，在对话「来源」卡片中撤销则追加撤销记录，最终名单由日志顺序折算；
   - 渲染侧通过 `watchSessionGrants` 订阅实时变化（本对话授权/撤销或全局「始终允许」变更时重算），行尾撤销按钮满足悬停/键盘聚焦可见与可访问性约束。
2. **用户操作让路**（`helper/tests/yield_user.rs`、`apps/rust-host/plugins/computer-use/tests/yield_user.rs`）：
   - 检测到用户正在操作目标应用时，小程序不等待、立即返回 `user_interacting`（带 `retry_after_ms`），由插件按退避/提示交给模型，避免与用户抢鼠标键盘。
3. **无障碍坐标点击回退与防遮挡**（`helper/tests/point_click_fallback.rs`、`apps/rust-host/plugins/computer-use/tests/point_click.rs`）：
   - 命中测试拿不到可用 AX 元素（如企业微信会议卡片返回 `kAXErrorNoValue`）时，走原始坐标点击回退，点前仅核对目标应用自身窗口未遮挡该点；
   - 缺屏幕录制权限时，在不可信边界 `<external_…>` 闭合标签之后补齐统一提示。
4. **AX 动作超时与弹出菜单清理**（`helper/tests/ax_action_timeout.rs`、`helper/tests/popup_menu_cleanup.rs`）：
   - 无障碍动作返回超时但实际已送达应用（如动画/模态框）时，向模型返回明确提示而非静默重试；
   - 原始点击弹出的第 101 层菜单在短抢焦点失败时也必须清理关闭。
5. **文本输入、插入点与窗口枚举边界**（`helper/tests/reverify_fixes.rs`、`helper/tests/caret_and_windows.rs`）：
   - 网页读不到 AX 时，无目标元素的 `type` 需短抢前台发字；
   - 覆盖插入点定位与 Chromium 多窗口枚举的边界回归。
