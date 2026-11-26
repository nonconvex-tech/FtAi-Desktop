# 新标签页的「FtAi 中启动的网页」

内置浏览器新标签页列出的本机网页服务，只包含本应用启动的进程暴露的端口（包括由 Agent 启动的命令、应用内终端、TS 插件进程及其子进程）。

## 判定规则

一个监听端口的进程算「本应用启动的」，当且仅当同时满足：

1. 它不是宿主自身（宿主自己的端口不是网页服务）；
2. 满足以下任一条：
   - 当前连接的 Rust 宿主 pid 在它的祖先进程链上；
   - 它的环境变量包含 `FTAI_HOST_PID=<当前宿主 pid>`。

宿主在启动时将自身 pid 写入 `FTAI_HOST_PID`（`apps/rust-host/crates/host/src/main.rs`，常量在 `crates/host/src/lib.rs`），子进程及其子孙自动继承，从而覆盖父进程退出后被 `launchd` 收养的孤儿进程（如 `nohup` 后台服务）。

主进程在连上宿主时将宿主 pid 交给监视器（`apps/electron/main/host/host-manager.ts`），断开时给 `null`。进程祖先链与环境标记按 pid 缓存；探测与调度实现位于 `apps/electron/main/browser/browser-local-services.ts` 与 `browser-local-service-monitor.ts`（macOS/Linux 用 `lsof` + `ps` / `/proc`；Windows 用 `netstat -ano` + `Get-CimInstance Win32_Process`）。

## 产品不变量

- **包含**：宿主起的插件进程（TS 插件进程、MCP stdio 子进程）、Agent 命令（含后台任务）、应用内终端及其子孙进程。
- **不包含**：宿主本身、Electron 主/渲染进程（含调试端口）、其他工作树或正式版宿主、本机其他程序。非本应用端口不做 HTTP 探测。
- **Windows 孤儿进程**：Windows 无法读取他进程环境，仅依赖进程树判定，中间进程退出后不再显示。
- **宿主重启 / 断开**：宿主重启后旧宿主起的孤儿进程（旧 `FTAI_HOST_PID`）不再显示；宿主未连接或进程信息无法读取时一律不显示（不会回退列出全部本机服务）。
- **macOS 平台二进制**：`/bin/sleep` 等 Apple 平台二进制读不到环境，仅按进程树判定。
- **文案**：中文「FtAi 中启动的网页」/「还没有在 FtAi 中启动的网页服务」；英文 `Web pages started in FtAi` / `No web server started in FtAi yet`。
