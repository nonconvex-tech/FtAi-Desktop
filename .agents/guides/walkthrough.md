# e2e 与走查

从开源仓根目录执行。完整体验靠走查，脚本化 e2e 只覆盖已有场景。独立测试机上的 [Agent 用例](../../tests/agent-cases/README.md) 由 Agent 以普通用户身份操作打包版，不开调试工具，按该目录说明准备。

## 专项用例

改到以下功能时手动执行对应检查，不再扩充 `tests/e2e/`。

| 场景 | 命令与条件 |
|---|---|
| 内置浏览器 webview | `pnpm test:e2e:browser` 先构建主进程。用 `FTAI_BROWSER_E2E_OUTPUT_DIR` 指定截图和报告目录 |
| MCP App 沙箱 | `pnpm test:e2e:mcp-apps` |
| 文档预览、Office、工具结果图片 | 本机需 Chrome 或 Edge。运行 `npx playwright test -c tests/e2e/document-preview.playwright.config.ts` |

## 启动前隔离

1. 先确认当前工作树没有其他开发版实例。每个会话独占工作树、走查目录与端口。同一树起第二个开发版会覆盖 `binaries/ftai-rust-host`，导致新宿主被 SIGKILL。
2. 三个数据目录都指向走查目录。默认开发宿主和 userData 会使用 `~/.ftai/harness-dev` 与「FtAi Desktop Dev」，默认 `FTAI_HOME` 还会读写正式版 `~/.ftai` 中的数据源、Skill 和插件缓存。不要使用这些默认路径。
3. 下例在 macOS 的同一终端中执行。复用自己的隔离目录时，将第一行换成已核实的绝对路径。登录态存在 `FTAI_HOST_HOME`，全新目录需要用户本人登录。Agent 不代登录，重复走查时只重置需要的数据，保留登录态。

```sh
walk_dir="$(mktemp -d "${TMPDIR:-/tmp}/ftai-walk.XXXXXX")"
mkdir -p "${walk_dir:?}/host" "$walk_dir/ftai" "$walk_dir/userData"
```

**先选场景再启动。**

- 普通只读走查先执行下面的合并步骤，避免抢占同账号正式版与手机的远控连接。重复运行保留其他禁用项。读取或解析失败时停止启动并核查配置。
- 测远程控制时跳过禁用步骤，使用该插件可用的独立目录。
- 测导入时用全新宿主目录，不写 `disabled.json`，否则宿主不会采纳 0.12 的开关。将旧数据样本的**副本**放在 `$walk_dir/ftai`，开发版启动时额外设置 `FTAI_IMPORTER=1`。不要指向真实的 `~/.ftai`。

```sh
node - "${walk_dir:?}/host/plugins/disabled.json" <<'JS'
const fs = require('node:fs')
const path = require('node:path')
const file = process.argv[2]
const disabled = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []
if (!Array.isArray(disabled) || disabled.some(item => typeof item !== 'string')) {
  throw new Error('disabled.json 应为插件名数组')
}
const id = '@ftai/plugin-remote-control'
if (!disabled.includes(id)) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify([...disabled, id]) + '\n')
}
JS
```

仅核对导入结果时，可直接跑无界面示例。样本目录给副本，宿主目录给临时目录。

```sh
cargo run --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-importer --example run_sample -- "${walk_dir:?}/ftai" "$walk_dir/host"
```

## 选择一个启动方式

本地调试端口没有鉴权，可访问主窗口的全部能力。只在本机走查时开。每次启动前移除本实例上次留下的 `DevToolsActivePort`，指定端口 `0` 让系统分配。

### 开发版

```sh
rm -f "${walk_dir:?}/userData/DevToolsActivePort"
FTAI_HOST_HOME="$walk_dir/host" FTAI_HOME="$walk_dir/ftai" \
  pnpm dev:electron --user-data-dir="$walk_dir/userData" --remote-debugging-port=0 \
  > "$walk_dir/dev.log" 2>&1 &
```

开发版使用文件凭据。应用界面持续构建，启动壳就地替换，引用应用的插件界面一起换代。插件界面通过 `vite build --watch` 就地更新。Rust 宿主、TS 插件宿主侧、插件运行时和启动壳改动后需重跑启动命令。它会先停掉该数据目录上的后台服务，有对话时最多等 60 秒，构建后重启。

### 打包版

先运行 `pnpm package:dir`。打包版默认启用导入器，同样使用隔离目录。加 `FTAI_DEV_FILE_CREDENTIALS=1` 沿用走查目录的文件凭据，否则会访问系统钥匙串，授权弹框须由用户处理。以下为 macOS arm64 示例。

```sh
rm -f "${walk_dir:?}/userData/DevToolsActivePort"
FTAI_HOST_HOME="$walk_dir/host" FTAI_HOME="$walk_dir/ftai" FTAI_DEV_FILE_CREDENTIALS=1 \
  "dist-package/mac-arm64/FtAi Desktop.app/Contents/MacOS/FtAi Desktop" \
  --user-data-dir="$walk_dir/userData" --remote-debugging-port=0 \
  > "$walk_dir/dev.log" 2>&1 &
```

Windows 用 `dist-package\win-unpacked\FtAi Desktop.exe`，同样传三个隔离目录和动态端口。核对与停止使用 Windows 对应命令，按完整 `--user-data-dir` 确认归属。交给他人在 VM 验证时，先装 rustup 与 MSVC 生成工具，在全新 clone 依次跑 `pnpm install --frozen-lockfile`、`pnpm typecheck`、`pnpm build`、`pnpm test`。清单写完整启动命令，只列跨平台相关项。

## 连接与操作

每次连接前等端口文件生成并重读首行。端口冲突时窗口可能仍会打开。以下第一条应无匹配，端口必须有效且最后一条必须显示本实例的启动参数。任一检查不符就不要连接。

```sh
grep -F 'Address already in use' "${walk_dir:?}/dev.log"
port=$(head -1 "$walk_dir/userData/DevToolsActivePort")
pid=$(lsof -nP -iTCP:"${port:?}" -sTCP:LISTEN -t)
ps -ww -o command= -p "${pid:?}" | grep -F -- "--user-data-dir=$walk_dir/userData"
```

- 等 `http://127.0.0.1:<端口>/json/list` 出现 `ftai-app://` 页面，再用 `@playwright/test` 的 `chromium.connectOverCDP('http://127.0.0.1:<端口>')` 连接。优先按真实 DOM、角色和可访问名称操作，收集 `pageerror` 和 console error。
- 开发版连接真实服务与账号，不点会修改账号或服务端数据的保存、提交、发送。验证写入时先在宿主插件里临时短路真实请求，结束后还原。`maxlength` 可能使 Playwright 的 `fill` 截断输入而绕过本地校验。
- 需要发对话时优先用 FTAI 的 DeepSeek V4 Flash 或当前可用的轻量模型，结果中写明模型。模型文本专项复现另按[实际会话](model-visible.md#实际会话)要求。
- 被输入框挡住的对话区底部元素用 `dispatchEvent('click')`，避免 `click()` 滚动 `overflow: hidden` 的 `.chat-frame`。错位时先查其 `scrollTop`。
- macOS 应用与宿主共写 `~/Library/Logs/FtAi Desktop/<日期>.log`，宿主行带 `(host)`。并行实例无法按行区分，启动输出看本实例的 `dev.log`。临时状态探针只绑定当前实例，放仓库外，不作为产品 API，不记录凭据或完整应用状态。

## 结束与重启

只结束核对过的实例。按完整 userData 参数核实进程后关闭该窗口或结束对应 PID，禁止按端口或进程名批量结束。宿主随应用退出。只有用命令行 `ftai` 起过后台服务时，才要再停对应数据目录的宿主。

```sh
FTAI_HOST_HOME="${walk_dir:?}/host" binaries/ftai-rust-host --stop
```

Windows 对应 `binaries\ftai-rust-host.exe` 或安装包 `resources\binaries\` 下的宿主。停止时等待进行中的对话，最多 60 秒。宿主无响应时约 10 秒后强制结束。插件进程、MCP 服务器、终端随之退出。撤销临时探针和短路改动，脚本、截图和日志留在仓库外。重启后重新核对端口和目录。
