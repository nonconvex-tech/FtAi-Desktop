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
6. **后台命名键被丢时不补做**（`helper/tests/press_key_dropped.rs`、`apps/rust-host/plugins/computer-use/tests/point_click.rs`）：
   - 新建的文档窗口会丢掉定向投的回车、Tab、空格、退格。投键后回读没变也分不清是键被丢了还是应用还没处理完，补做可能让同一个键生效两次（退格删两个字、回车多一个换行），所以只投一次键；
   - 按键一律回报未确认，宿主提示模型重读状态核对。
7. **原始点击时真实光标在落点上**（`helper/tests/raw_click_cursor.rs`）：
   - 企业微信左侧导航这类控件要求点击那一刻真实光标也在它上面，定向投递不动光标就点不动。所以原始点击（后台带 Cmd、目标在前台直接点、短抢前台点）在条件允许时先把系统光标瞬移到落点（不发事件，盖在上面的别的应用看不到移动），投完再停 100 毫秒，然后瞬移回原位；用户这期间动了鼠标也照旧放回原位；
   - 有输入监控权限、用户 1 秒内没动过鼠标（不看键盘）、鼠标键没按着，三条都满足才瞬移；任一条不满足，或读不到光标位置、瞬移失败时，照旧定向点、不动光标，不等用户停手也不报错。
8. **编号表附元素在截图里的框**（`protocol/tests/element_frames.rs`、`apps/rust-host/plugins/computer-use/tests/point_click.rs`）：
   - 编号表、查找结果、焦点行、变化段的新增与变化行，在角色后面写 `[x,y 宽×高]`（截图像素，四舍五入），有名字的元素也写；消失的元素不写；
   - 倍数用这次读状态的截图，没截图用本会话这个窗口最近一次截图的，没截过图就不写。没名字的按钮靠它和截图对上，不用按顺序猜编号。
