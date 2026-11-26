# 命令行工具 `ftai`

把 Rust 宿主装到没有桌面端的机器上（Linux 服务器）用的命令行工具；桌面端的安装包里也带着它，给终端与外部应用用（见「桌面安装包里的 `ftai`」）。它是宿主的又一个客户端，与桌面端主进程平级：拉起同目录的宿主，经宿主协议调用，业务都在宿主里（`apps/rust-host/crates/cli`）。现在有三类用处：远程控制（登录、开关远程控制、确认配对、管理已配对的设备）、跑一次任务（`ftai run`，见「跑一次任务」），与给外部应用拉起插件（`ftai app`，见「外部应用」）。

## 安装包

`pnpm package:cli`（`scripts/package/package-cli.mjs`）打出 `dist-cli/ftai-<版本>-linux-x64.tar.gz`，`scripts/package/verify-cli-package.mjs` 核对包的内容。正式版的压缩包放在下载 CDN 的版本目录（`<版本>/ftai-<版本>-linux-x64.tar.gz`）。压缩包里面是一个目录：

| 文件 | 内容 |
|---|---|
| `ftai` | 命令行工具 |
| `ftai-rust-host` | 宿主，与桌面端里的是同一份代码 |
| `ftai-rust-host.json` | 安装说明，来历是 `cli`（`crates/host/src/install.rs`） |
| `skills/`、`packs/` | 内置 Skill 与能力包 |

解包后把 `ftai` 链接进 PATH 即可：`ftai` 按自己的真实位置找同目录的宿主，宿主按安装说明找其余部分。数据目录由 `FTAI_HOST_HOME` 指定，默认 `~/.ftai/harness`，与桌面端相同。

### 安装脚本

用户装的是官网的安装脚本：`curl -fsSL https://ftai.chat/desktop/install.sh | sh`；桌面端「添加新的 Linux 服务器」给的是带添加码的同一条命令：`curl -fsSL https://ftai.chat/desktop/install.sh | sh -s -- --join <添加码>`。脚本随官网发布，不在本仓库；官网构建时填入下载区的版本，所以每次发版要重新部署官网。它做的事：

- 只支持 Linux x64、glibc 2.28 及以上，其他系统、架构与 musl 系统说明原因后退出；要 `tar`、`gzip`，下载要 `curl` 或 `wget`。
- 从 CDN 的版本目录下载这个压缩包（`--version` 指定版本，`--file` 用已下载的包、不联网），装进固定目录：root 是 `/opt/ftai`，其他用户是 `~/.local/share/ftai`，不要 sudo。升级时在原目录里逐个换掉文件，路径不变：开机自动运行的 `ExecStart` 写的就是这个位置。
- 在 `~/.local/bin`（root 是 `/usr/local/bin`）建 `ftai` 的链接，这个目录不在 PATH 里时提示怎么加。
- 首次安装、能打开 `/dev/tty` 时，最后执行 `exec ftai setup </dev/tty`（脚本经管道运行，stdin 不是终端）；打不开（没有控制终端）时提示在终端里运行 `ftai setup`。升级不再设置。
- 带了 `--join` 时升级也设置：执行 `exec ftai setup --join <添加码> </dev/tty`。添加码原样交给 `ftai setup`，脚本不打印它；打不开 `/dev/tty` 时提示在终端里重新运行桌面端给的命令。
- `--upgrade` 只升级已有的安装（`ftai upgrade` 用）：安装目录里没装着时失败，已是脚本里的版本时不下载；不动 `ftai` 的链接，也不提示 PATH。文案语言先看 `FTAICLI_LANG`，`ftai upgrade` 按它这次用的语言给出。

### 升级

`ftai upgrade` 用官网的安装脚本升级这份安装（`crates/cli/src/upgrade.rs`）：用 curl 或 wget 取下脚本，运行 `sh install.sh --upgrade --dir <这份安装的目录>`。下载、解包与换文件只在安装脚本里写一份；命令行工具不带 TLS，下载交给系统的工具。

- 只在 Linux 上、安装脚本装的安装里能用：桌面安装包里的 `ftai` 随桌面端更新，从源码编出来的（版本是 dev）不能这样升级，都说明后以 1 退出。
- 当前用户改不了安装目录时（装在 `/opt/ftai` 的是 root 装的）不下载，提示用安装它的用户运行。
- 换掉文件后，在跑的后台服务等跑着的对话结束后自己退出；`ftai serve` 常驻的随即以新版本拉起，没有常驻的下次运行命令时拉起新版本。
- 依赖官网上的脚本认 `--upgrade`：官网要先于带 `ftai upgrade` 的版本部署。

来历是 `cli` 的宿主与桌面端里的不同之处：

- 凭据存在数据目录下的文件里（`credentials-file`，文件权限 0600），不用钥匙串。
- 日志写在数据目录的 `logs/`。
- 不导入旧版数据。
- 没有 TS 插件进程，随应用分发的 TS 插件都不在；没有钥匙串小助手与 `officecli`。
- 与安装包里的桌面端一样默认上报 Sentry，`FTAI_SENTRY_ENABLED=0` 关掉。

## 桌面安装包里的 `ftai`

`ftai` 放在宿主旁边，随桌面端签名、公证（`scripts/package/prepare-rust-host.mjs` 编进仓库的 `binaries/`，`electron-builder.yml` 收进包）：

| 平台 | 位置 |
|---|---|
| macOS | `<FtAi Desktop.app>/Contents/Resources/binaries/ftai` |
| Windows | `<安装目录>\resources\binaries\ftai.exe` |

- 不进 PATH。外部应用按上面的位置找；要在终端里直接敲 `ftai`，自己建链接（`ftai` 按真实位置找宿主，经链接运行也行）。
- 连的是桌面端用的那个后台服务：同一个宿主可执行文件、同一个数据目录（默认 `~/.ftai/harness`）。启动环境里的 `FTAI_*` 不同也照样连上在跑的那个，不会替换它（`crates/host/src/daemon.rs`：有效的宿主不会被隐式替换）；只有 `FTAI_HOST_HOME` 不同才是另一个数据目录。
- 来历是桌面端（安装说明由 `scripts/package/after-pack.cjs` 写），与命令行安装包的宿主不同：凭据在系统钥匙串里，远程控制不是无人值守的，开关打开后也要桌面端或外部入口连着才连（分级见 [architecture.md](architecture.md)）。
- 开发版的 `binaries/ftai` 同样在仓库的宿主旁边。

## 命令

| 命令 | 作用 |
|---|---|
| `ftai setup [--join <添加码>]` | 一键设置，安装脚本首次安装后接着运行它；`--join` 是桌面端给的添加码，见「一键设置」 |
| `ftai login` | 设备登录：终端里显示网址与验证码，在任意设备的浏览器里登录并确认。若宿主账号扩展要求额外凭据则接着检查，见下 |
| `ftai logout [--yes]` | 退出登录 |
| `ftai status` | 后台服务、命令沙箱、登录与远程控制的状态，以及宿主账号扩展附加的状态行。只连不拉起（宿主的 `--find`）：后台服务没在跑时说没在跑、怎么拉起，以 1 退出 |
| `ftai serve` | 让后台服务一直在跑：没在跑就拉起，不在了过 3 秒重新拉起。交给 systemd 之类的进程管理器。另一份安装的后台服务在用这个数据目录时不抢，说明后以 1 退出 |
| `ftai remote-control on [--pairing required\|none] [--autostart]` | 开启远程控制，开启时问连接到这台机器要不要配对确认、要不要开机自动运行 |
| `ftai remote-control off [--yes]` | 关闭远程控制，连着的设备随即断开 |
| `ftai remote-control status` | 远程控制的开关与配对方式、连接、已配对的设备数；同 `ftai status` 只连不拉起 |
| `ftai remote-control pair` | 在终端里确认新设备的配对：输入新设备上显示的验证码，按 Ctrl-C 结束 |
| `ftai remote-control devices` | 已配对的设备：行内界面里是列表，选中后确认就移除；纯文本里逐行列出编号与设备名 |
| `ftai remote-control revoke [<id> [--yes]]` | 移除一台已配对的设备；不给编号时在行内界面里从列表选 |
| `ftai remote-control qr <文件>` | 把手机扫码用的小程序码存成图片 |
| `ftai run --provider <路由> --model <模型> [选项] [--] [任务...]` | 跑一次任务后退出，见「跑一次任务」 |
| `ftai app --profile <名> [--preset <预设>] [-- 参数...]` | 给外部应用拉起只装这个 profile 的插件的进程，见「外部应用」 |
| `ftai plugin --profile <名> add <包>`、`remove <包名>`、`list` | 往 profile 装插件、卸载、列出，见「外部应用」 |
| `ftai stop` | 停掉后台服务（宿主的 `--stop`）。设置了开机自动运行时先停掉那个服务，否则它几秒后又把后台服务拉起来；服务仍启用着，说明下次开机还会起来 |
| `ftai upgrade` | 升级到最新版本，见「升级」 |
| `ftai language [zh-CN\|en-US]` | 界面语言：给了就存下；不给时在行内界面里选，纯文本里说当前的语言 |
| `ftai completion bash\|zsh` | 输出 Tab 补全的脚本 |
| `ftai version` | 版本 |

帮助分两层（`crates/cli/src/messages.rs` 的 `TOPICS`）：`ftai --help`（或不带参数）按组只列命令名与一句话；`ftai <命令> --help`、`ftai help <命令>` 列这条命令的全部写法与选项，以及与它有关的说明（语言、Tab 补全、数据目录）。`--` 之后的 `--help` 是交给任务或插件的，不算。只敲 `ftai remote-control`、`ftai completion` 给它们的用法；命令写错时说哪里不对，附上那条命令的用法，认不出是哪条命令时只指去 `ftai --help`。

文案有简体中文与英文两份（`crates/cli/src/messages.rs`）。用哪种依次看：命令前的 `--lang zh-CN|en-US`（只认紧跟在 `ftai` 后面的，如 `ftai --lang en-US status`），环境变量 `FTAICLI_LANG`，存下的选择，最后按 `LC_ALL`、`LC_MESSAGES`、`LANG` 里第一个非空的定（以 `zh` 开头是中文，其余是英文）。

- 存下的选择在数据目录的 `cli.json`（`crates/cli/src/prefs.rs`，数据目录的规则与宿主相同），宿主不读它。
- 第一次在能用行内界面的终端里运行交互命令（见下）时先问语言，默认选中按 locale 定的那项，选了就存下；给了 `--lang` 或 `FTAICLI_LANG` 时不问。`ftai language` 修改。
- `--lang` 与 `FTAICLI_LANG` 都不存下。环境变量不以 `FTAI_` 开头：那一族会被抄进开机自动运行的服务文件，宿主也按它们比对构建，换语言不该让后台服务被替换。

命令都不连生命周期通道（`serve` 也不连）：查状态、改设置不该让宿主以为有人在用而把后台活动都启动起来。`ftai run` 跑着时要宿主照常运行，经宿主协议的 `host.attend` 拿着分级（`crates/host/src/tier.rs`），结束就放开。命令会拉起后台服务（没在跑时），结束后服务留在后台；`status` 与 `remote-control status` 除外，查状态不拉起。

`ftai` 写 stdout 时下游先走了（`ftai status | head -1`），安静地以 1 退出，不报错。

输出带样式（`crates/cli/src/style.rs`）：结果与状态按好坏标绿、黄、红，名字、设备与编号加粗，要敲的命令与验证码用青色加粗，网址加下划线。标准输出与标准错误都是终端时才加；交给 systemd、重定向到文件或管道时是纯文本。`NO_COLOR` 非空或 `TERM=dumb` 时也不加。交互命令说出的结论（行内界面插到区域上方的，与纯文本里对应的行）行首另带符号：成功 `✓`、要留意 `!`、失败 `✗`，中性的说明不带；没有颜色时也分得清，颜色只做强化。

### 交互界面

`setup`、`login`、`remote-control on`、`remote-control pair`、`remote-control devices`、`remote-control revoke` 与 `language` 在终端里用行内界面（ratatui 加 crossterm，`crates/cli/src/tui`）：在之前的输出（如安装脚本的）后面画一块固定高度的区域，不进全屏。

- 区域里是此刻的样子：向导的步骤清单（登录、模型 Key、远程控制、配对，带进度与对勾）、大字的登录码、输入框、选项与列表。做完的结论插到区域上方，进滚动记录；结束时把最后的步骤清单与总结也插上去，再清掉区域，终端里留下的是一段普通的输出。
- 是非题改成选择项（↑↓ 选、回车确认）；Key 的输入框不回显，只画同样多的圆点，粘贴整段收到（括号粘贴）；配对码只收 6 位数字，输满 6 位或空着（拒绝）时回车才交，不满 6 位时回车不交、提示还差几位。
- 选择题里按 Esc 是不答，含义写在底部的按键说明里：配对方式与语言取默认选中的那项，开机自动运行是不设置，改用这一份安装与移除设备是取消，设备列表是退出。
- 设备列表一屏最多画 6 台，多出来时上下各说还有几台；过长的设备名与步骤后的结果（登录者、设备名）按剩下的宽度截断、末尾加「…」，设备编号整个留着。
- 运行中把终端拉窄、拉矮到放不下（不到 60 列，或低于这条命令的高度，见下）时，整块区域换成一句「终端太小」的提示，说要放大到多大；放大回来后画回原界面。
- Ctrl-C、出错返回与 panic 时都把终端恢复原状。
- 不在终端里（标准输入或输出不是终端）、`TERM=dumb`、不到 60 列宽或放不下这一屏的高度时照旧输出纯文本（`crates/cli/src/plain.rs`）。命令的参数、退出码与 `--json` 输出不随界面变，脚本与 systemd 不受影响。
- 流程只写一份（`crates/cli/src/flow`）：调用宿主、看推送、要输入，经同一个界面接口交给行内界面或纯文本。测试对着按宿主协议收发的假宿主跑流程，界面用 ratatui 的测试后端按屏、按语言、按宽度做快照（`crates/cli/src/tui/snapshots`）。

### Tab 补全

`ftai completion bash|zsh` 输出补全脚本，在 shell 的配置文件里 eval 它：

- bash：在 `~/.bashrc` 里加 `eval "$(ftai completion bash)"`。
- zsh：在 `~/.zshrc` 里 `compinit` 之后加 `eval "$(ftai completion zsh)"`。

补命令、`--pairing` 的取值、`language` 的语言、`completion` 的 shell 名、`run`、`app` 与 `plugin` 的选项名，以及 `remote-control qr` 的文件名与 `run --cwd` 的目录。不补 `remote-control revoke` 要的设备编号：那要连后台服务，按一次 Tab 就会把它拉起来。命令树在 `crates/cli/src/completion.rs`，测试核对它与命令解析、帮助里的命令一致。

### 托管模型扩展凭据（可选）

当宿主注册了需要额外凭据的 `AccountExtension` 时，命令行会以宿主驱动的通用协议完成凭据校验与输入，命令行本身不硬编码任何具体扩展平台：

- `ftai login` 登录成功后（已登录时也是）调用宿主的 `ftaiAccount.checkCredential`。返回 `not-required` 或 `ready` 即结束；返回 `prompt` 时按宿主给出的标签、提示与说明在终端里请用户粘贴凭据，输入不回显。
- 粘贴的凭据交给宿主的 `ftaiAccount.submitCredential`：宿主校验通过并持久化后返回 `accepted`，随即刷新模型清单；校验失败返回 `rejected`（附带本地化原因）时不覆盖原凭据，命令行说明原因后再问。
- 行内界面里空着按回车不交，按 Esc 是跳过；纯文本里直接回车是跳过（问题里写着），读到输入的结尾同样算跳过。跳过时说明用不了模型、下次运行哪条命令再填，`ftai login` 以 0 退出，`ftai setup` 接着往下做。按 Ctrl-C 以 130 退出；不在终端里时不问，只说没填、怎么补，以 1 退出。
- 宿主核对或保存凭据时答不上（连不上服务等）：说明账号已经登上，只是现在核对不了，稍后重新运行，以 1 退出。
- 已登录时运行 `ftai login`：说当前账号，并说要换账号先运行 `ftai logout`。

### 命令沙箱

模型跑的命令在 Linux 上用 bubblewrap（`bwrap`）围进沙箱（`crates/agent/src/sandbox/runner.rs`）。宿主启动时探测一次：用只读配置跑 `true`，找不到程序是没装（`missing`），其余失败是装了用不了（`unusable`，多见于容器里，或系统限制了非特权用户的命名空间）。之后装好或修好要重启后台服务（`ftai stop`）才认。

- 能用时同 macOS：受限的两种模式下命令在沙箱里跑，不逐条问；要更宽的权限时模型带 `sandbox_permissions` 申请，经审批。
- 用不了时同 Windows 的 pwsh：模型的 `bash` 说明里写明命令不进沙箱、每条先经批准，参数表没有提权的两项；注册为要批准的工具，按命令规则判（`plugins/sandbox`）：完全访问不问，请求批准问用户（审批卡上可以选总是允许，写进命令规则），替我审批交给审查者。不再先被拒、再申请完全访问。文件工具照常按会话的沙箱策略围住；插件经 `ctx.shell` 跑的命令仍要沙箱，用不了时报 `SANDBOX_UNAVAILABLE`。
- 宿主协议的 `host.status` 带 `commandSandbox`（`ready`、`missing`、`unusable`、`unsupported`）。`ftai status` 显示它；`ftai setup`、`ftai login`、`ftai remote-control on`、`ftai remote-control pair` 在 `missing`、`unusable` 时建议装上或修好：没装时给出这个发行版的安装命令（按 `/etc/os-release` 选 apt、dnf、zypper、pacman 或 apk，认不出时用 apt，root 不加 sudo），装了用不了时给出查看原因的 `bwrap --ro-bind / / true`。

## 跑一次任务

`ftai run` 建一个会话（或接着 `--session` 给的），发一条，等这一轮结束后写出结果、退出（`crates/cli/src/run.rs`）。连用户的后台服务跑，不另起宿主：

- 数据目录就是用户的（`FTAI_HOST_HOME`，默认 `~/.ftai/harness`），不再要求隔离，也不停用远程控制等连接类功能。跑出来的会话和桌面端的放在一起，侧栏里看得到、能接着聊。
- 跑着时宿主照常运行：定时任务、远程控制等连接类功能、MCP 服务器同桌面端开着时一样。
- 没有人应答：这个会话的审批一律拒绝、提问一律按关掉，模型收到后继续；不想被拒的工具换 `--preset`（`read-only`、`workspace-write`、`guardian` 是替我审批、`danger-full-access` 是完全访问）。别的会话的审批与提问不碰，桌面端开着时照常弹卡。桌面端开着时，这个会话的审批卡也会出现，随即被拒。
- 后台服务里有插件没加载起来时照常跑。
- 命令不进沙箱时（Windows，或 Linux 上没有能用的 bwrap）命令要逐条批准，而这个会话的审批一律拒绝：要跑命令用 `--preset guardian`（审查者批准）或 `danger-full-access`。
- 冷启动（后台服务刚被它拉起）后立刻发送：先等账号的模型清单第一次拉完（最多 10 秒）。等完还没有 `--provider` 给的路由时以 1 退出，写明原因：没登录、连不上服务端、服务端拒绝或返回的清单读不懂、账号缺少必需模型凭据、账号没有模型、这条路由不适用于当前账号，或 10 秒内没拉回来。

| 选项 | 作用 |
|---|---|
| `--provider <路由>`、`--model <模型>` | 模型路由与模型，必填 |
| `--preset <预设>` | 权限预设，默认 `workspace-write` |
| `--reasoning <档位>` | 推理强度 |
| `--session <id>` | 接着这个会话；不存在时以 1 退出 |
| `--timeout <秒>` | 从启动算起（拉起后台服务也算），到了就取消这一轮，默认 1800 |
| `--cwd <目录>` | 工作目录，默认当前目录 |
| `--json` | stdout 逐行写记录，而不是只写最后的回复 |

任务是命令行上剩下的参数（以空格连起来，`--` 之后的都算）；没给或写 `-` 时读 stdin，没给又在终端里时报参数错。

`--json` 的记录每行一个 JSON：`{ type: "event", event }` 是落盘的会话事件；`{ type: "interaction", kind, sessionId, toolName?, outcome }` 是代答的审批（`rejected`）与提问（`cancelled`）；最后一行是 `{ type: "result", sessionId, model, provider, preset, durationMs, reason, text }`，`reason` 是 `turn/end` 的原因，超时为 `{ kind: "timeout" }`；出错时写 `{ type: "error", message }`。不带 `--json` 时 stdout 只有最后的回复，原因写在 stderr。

| 退出码 | 含义 |
|---|---|
| 0 | 这一轮正常答完 |
| 1 | 这一轮以别的结局结束（报错、取消），连不上后台服务，会话不存在，或 stdout 的下游先走了 |
| 2 | 参数错 |
| 124 | 超时，已取消这一轮 |
| 130 | Ctrl-C 或 SIGTERM，已取消这一轮 |

超时、Ctrl-C、stdout 的下游先走时，先取消这一轮（最多等 5 秒）再退出；`ftai` 被强行结束时取消不了，这一轮在后台服务里照常跑完。

## 外部应用

外部应用（如 Open Design）运行 `ftai app --profile <名> -- <参数>`，同 dsh 的 `dsh --profile <名> --stdio`：宿主为这一次另起一个插件进程，只装数据目录下 `profiles/<名>/plugins/` 里的插件（布局与再核对同 `plugins/`），`--` 之后的参数交给插件的 `ctx.cmdlineArgs`，`ftai` 的 stdin、stdout、stderr 接到插件（宿主一侧 `crates/plugin-host/src/apps.rs`，协议见那里的模块说明）。

- profile 只放插件：登录、会话、设置、模型路由与 MCP 和用户共用同一个数据目录与后台服务。外部应用建的会话默认出现在桌面端的侧栏里。
- 会话的来源：应用经 `agents.create` 建的、经 `sessions.fork` 分叉出的会话，宿主在会话日志里记下是哪个 profile 建的（插件记录 `plugin:ftai/app`，0.12 跳过），会话目录据此多一列。只看「谁建的」：应用续上用户自己的会话不改它；经 `sessions.prepare`、`enter` 放进来的会话不记。
- 不列出：会话里有应用自己的内容、只该在应用里看时，应用建会话时给 `listed: false`。
  - 桌面端的侧栏、搜索、已安排任务的对话选择不列它，启动时也不停在它上面；手机上的列表不列，也读不了它的内容。
  - 从审批通知等入口打开时只读：输入框换成「这个对话由 <应用> 创建，请在 <应用> 中查看和继续」，不能发送、编辑、分叉或开侧聊；有待审批或提问时照常在这里作答。应用名与「打开」按钮取桌面端声明了这个 profile 的功能（插槽 `externalApp`），没有时写 profile 名、不放按钮。
  - 从它分叉出的会话沿用不列出；仍算在设置「存储空间」的「对话记录」里，卸载插件时选删除数据也不删它们。
  - 只有应用进程能给 `listed: false`，用户的插件进程里给了报 `invalid_params`。改动之前建的会话没有这条记录，照旧列出。
- 插件的注册只作用于这个进程建的、续上的会话及其子会话：它的工具、提示词段与扩展点监听碰不到用户在桌面端的对话；读会话的接口照旧能读全部。用户装的插件与核心照常作用于它的会话。
- 每次拉起一个进程，同一个 profile 同时开几个就有几个，互不相干。插件注册的全宿主共用的名字（remote 命名空间等）与已有的撞了（同一个 profile 同时开两个、与用户装的插件同名），后开的那个报出插件名、以 1 退出，先开的照常。
- 跑着时宿主照常运行，同 `ftai run`（`host.attend`）。
- 权限：`--preset <预设>` 给这个进程建的、续上的、分叉出的会话指定权限预设，取值同 `ftai run`，可以是完全访问。在调用答复插件之前切好，插件拿到会话时已经是这个预设；续上的会话也照它，用户在界面上改过的随之被换掉。认不出的预设在起进程之前报错，列出认得的。不给时不动，新会话是 `workspace-write`。
- 要审批的动作：桌面端开着时审批卡出现在它的会话里，等用户作答；没有界面时拒绝（`unavailable`）。插件可以代答（监听 `approval/request`），也可以自己切会话的预设（`ctx.permissionPresets.set`；切到完全访问要用户先在设置「功能与插件」页的「插件权限」里允许，默认不允许，要完全访问时用 `--preset`）。
- 进程的工作目录与环境变量都是 `ftai` 的（同 dsh 进程继承调用方的；名字或值不是 UTF-8 的几项交不过去，略掉），宿主要设的几项（`ELECTRON_RUN_AS_NODE`、`FTAI_APP_*`）以宿主的为准。
- 模型跑的命令在后台服务里起，用的是后台服务的环境，不是调用方的；插件要把调用方给的变量交给命令，在 `ctx.agents.create`、`resume` 时给 `env`（只给这个会话及其子 agent 的命令，插件放手或进程退出时撤掉，不记进会话日志）。
- 不提供 `ctx.webServer`：对外的 Web 端口只有一个，归用户的插件进程。
- 用户插件进程里的插件要拉起外部应用、让它经 `ftai app` 连回来时，`ftai` 的位置与要带的环境从 `ctx.localInstall.cli` 取（[插件契约](plugin-contract.md)），由外部应用原样交给它起的 `ftai`。

profile 的插件用 `ftai plugin --profile <名>` 装卸（宿主一侧 `crates/plugin-host/src/profiles.rs`，同 dsh 的 `dsh plugin --profile <名> add`）。用户自己用的插件在设置页装，这个命令只管 profile，没给 `--profile` 时报参数错。

- `add <包>`：本地的包文件（npm 打出的 `.tgz`；以 `.tgz`、`.tar.gz` 结尾或以 `.`、`/`、`~` 开头的参数都按包文件），或源上的「包名[@版本、范围或标签]」。profile 不存在时建出来。门禁同设置页装插件：来源、契约、界面一半引用的行与发布冷却。本地包文件只放行插件本身，复制进 profile 的 `tarballs/` 后再装，原来的文件删了不影响；它依赖的包照常从源上装；开了白名单时不收。与 FtAi 自带的插件同名的不装。装卸不要用户确认。
- `remove <包名>`：卸载；不再有插件引用的包文件随之删掉。
- `list`：每行一个插件与版本，没加载起来的写原因。
- 装卸不影响已经开着的应用进程，下次 `ftai app` 起生效；同一个 profile 的装卸与 `ftai app` 读插件清单互相等。
- 退出码：成功 0；门禁拒绝、profile 不存在、没装这个插件、连不上后台服务为 1；参数错（含没给 `--profile`）为 2。

| 退出码 | 含义 |
|---|---|
| 插件给的 | 插件调了 `ctx.appExit(code)`（0～255，超出的按 1） |
| 1 | profile 的插件有没加载起来的（报出名字）、应用进程崩溃（不重启）、profile 不存在、`--preset` 给的预设认不出（列出认得的）、连不上后台服务，或 stdout 的下游先走了 |
| 2 | 参数错（没给 `--profile`、`--preset` 没给值、交给插件的参数写在 `--` 之前） |
| 130 | Ctrl-C 或 SIGTERM |

`ftai` 退出、被杀或连接断开时，宿主结束应用进程，它的注册随之撤销；stdin 读到结尾时关掉插件的 stdin，插件还能接着写完。

## 无人值守的远程控制

远程控制由它的功能开关管：与桌面端「功能与插件」里那一行是同一份，宿主记在数据目录的 `plugins/disabled.json`（`ftai_ext::switch`），`ftai remote-control on | off` 改的就是它；配对方式存在 `storages/ftai_remote_control_switch.json`。规则见 [remote-control.md](remote-control.md#开关配对与添加码)。命令行安装的宿主无人值守（组合给远程控制插件的配置 `unattended`）：

- 开关开着、已登录就连，不要求有进程陪着。连着期间远程控制拿着分级（`ftai_ext::presence::hold`），宿主没有客户端也按有人在用运行：审批与提问照常发给连着的设备，定时任务照常投递。关掉或退出登录就放开。
- 开启时问要不要配对确认，直接回车取上次的选择，第一次是要。不在终端里（脚本）用 `--pairing` 指定；没指定按要，并把结果打印出来。
- 要配对时，新设备连上来后要有人在终端里运行 `ftai remote-control pair`，输入新设备上显示的验证码。不要配对时同账号的设备直接连上，不记进已配对名单；改回要配对时，不在名单里的设备被断开，重新连接时走配对。
- `ftai remote-control on` 开上之后最多等 10 秒，看连接有没有结论：连上了只说已开启；出错、被这台机器上另一个开着远程控制的实例占着、没登录时没连、到时还在连，都照实再说一句。
- 后台服务不在（被停掉、重启机器后、升级时被替换），远程控制也不在。`ftai serve` 让它一直在：只连宿主协议，不影响分级，开关关着时宿主照常空闲。
- 开机自动运行（`crates/cli/src/autostart.rs`）：`ftai remote-control on` 在 Linux 上经用户同意（`ftai setup` 不问，直接设置），把 `ftai serve` 登记成 systemd 用户服务 `ftai.service`。终端里在配对之后问一句（直接回车是要），说明会添加什么、关闭远程控制时撤掉；用了 `--autostart` 不问；不在终端里又没用 `--autostart` 时不设置，提示怎么设置。已经设置过的只说一声。
  - 服务文件在 `~/.config/systemd/user/ftai.service`：`ExecStart` 是 `ftai` 的真实位置（安装脚本装在固定目录，升级后不变），启动环境里的 `FTAI_*` 照抄进 `Environment=`（后台服务由它拉起时用的就是这些设置；服务文件与这一份安装会写的不一样时算没设置过，重新设置时改写并重启），`KillMode=process`（停服务只停 `ftai serve`，后台服务照旧由 `ftai stop` 停）。
  - 用户级服务开机后要 linger 才运行：没开时先试着自己开（`loginctl enable-linger`，有 polkit 的系统允许），开不了时给出 `sudo loginctl enable-linger <用户>` 让用户运行，不在命令里调 sudo。
  - `ftai remote-control off` 停用并删掉服务文件；`ftai status`、`ftai remote-control status` 在 Linux 上多一行开机自动运行的情况：设置过时另看 linger 开没开（没开时重启后不会起来，给出 sudo 的命令）、服务此刻在不在跑（`ftai serve` 让给另一份安装后以失败退出，systemd 重试几次后放弃，这里说没在运行）；用不了用户级 systemd 时说不支持。
  - 用不了用户级 systemd 的机器（系统不是 systemd 启动的，或连不上当前用户的 systemd，如 `su` 进来没有登录会话）不问，照旧提示把 `ftai serve` 交给进程管理器。

### 一键设置

`ftai setup` 把服务器设置到其他设备能直接用，与 `login`、`remote-control on`、`remote-control pair` 共用流程（`crates/cli/src/flow/setup.rs`）。

不带添加码：

1. 没登录时设备登录，同 `ftai login`：终端里醒目地显示登录码，用户在任意设备的浏览器里打开网址输入它并确认。已登录时只说一声。（桌面端不再代为确认登录：从桌面端添加服务器走带添加码的那条路。）
2. 若宿主账号扩展要求额外凭据则接着补填，同 `ftai login`。
3. 开启远程控制，配对方式固定为要确认，并直接设置开机自动运行，都不再问。用不了用户级 systemd 的机器同 `remote-control on`，提示把 `ftai serve` 交给进程管理器。
4. 停在配对等待里，提示桌面端会显示一串 6 位数字、在这里输入（手机连接时输入手机上显示的验证码）。起来时已经配对过的设备不算，第一台新设备配对上后做完。

带添加码（`--join <添加码>`，桌面端给的命令里带着）：用户粘贴命令、在浏览器里点一次确认，终端里不用输入。添加码是不透明的字符串，只在发起登录时原样交给宿主一次，不解析、不写进日志、不存盘；不经 `FTAI_*` 环境变量传，免得被抄进服务文件、让宿主按构建不同互相替换。

1. 即使已登录也重新设备登录，由 `ftaiRemoteControl.join { joinCode }` 发起：宿主发起设备登录并准备好自动配对，添加码只传这一次。返回值同 `ftaiAccount.startDeviceSignIn`，进展照旧看 `ftaiAccount.watch` 的 `signIn`。添加码格式不对、无效、过期或已用过时这次调用以 `ftai-remote-control/join-code-invalid` 失败，提示回桌面端重新生成命令，以 1 退出。等确认期间不显示大号登录码，主提示是请在浏览器里确认（桌面端替用户打开确认页）和本机名，下面以次要样式给出 `verificationUriComplete`：桌面端的窗口被关掉、浏览器没打开时用户自己打开它。被拒绝、过期同不带添加码时。
2. 开启远程控制：`ftaiRemoteControl.turnOn { pairing: "required" }`，同不带添加码时；开机自动运行照旧直接设置。
3. 看 `ftaiRemoteControl.watch` 状态里的 `join`：没有添加码时是 `null`；调了 `join` 之后是 `{ status, credential }`，`status` 从 `waiting` 开始，之后是 `paired`、`failed` 或 `expired`；`credential` 在 `paired` 时有意义，取 `none`（桌面端没共享）、`stored`（已存下且能用）、`rejected`（共享了但没通过校验）。
   - `paired` 就是做完了。自动配对时设备先进已配对名单，`join` 要等凭据去向定了（最多 30 秒）才变成 `paired`，这期间照旧等着，不按新设备算做完。
   - 等着的时候来了人工配对请求（如手机），照常请用户输入验证码；用户在这里答应的设备配对上了，同样做完。
   - `failed`、`expired`，或 `join` 仍是 `null`（宿主不认添加码）时，说一声，改为手动输入配对数字，同不带添加码的第 4 步。
4. 若 `credential` 不是 `stored` 且宿主账号扩展要求额外凭据，则接着补填，同 `ftai login`。所以带添加码时步骤清单的顺序是登录、远程控制、配对、凭据。

做完时给一张总结：本机名、已配对的设备、开机自动运行、命令沙箱建议（用不了时）与下一步，以 0 退出。

- 这台机器上另一份安装的后台服务在用这个数据目录时，先问要不要改用这一份（见「产品约束」），不改就以 1 退出，什么都不动。
- 只能在终端里运行（要看登录码、可能要输入配对的数字），不在终端里时报错，以 1 退出。
- 任何一步按 Ctrl-C（或 SIGTERM）以 130 退出，做完的步骤留着；重新运行时跳过已登录（不带添加码时）、已填 Key 与已设置的部分。按 Esc 跳过 Key 时接着往下做，提示之后重新运行 `ftai setup` 填。某一步出错时那一步画成失败，再说原因。
- 登录码过期：行内界面里原地换一个新的，用户一直看着屏幕，不必退出重跑；纯文本照旧以 1 退出、提示重新运行，免得没人看着时一直换下去。带添加码时不换（添加码随第一次登录交出去了），以 1 退出。
- 与后台服务的连接断了时以 1 退出。

### 其他设备怎么找到这台机器

登记用的名字是主机名。远程控制连上之后，小程序与桌面端的设备列表里就有这台机器（服务端按账号列出全部登记的设备），不必扫码；`ftai remote-control qr` 存下的小程序码只是手机的另一个入口。一个账号下可以同时有多台，互顶只发生在安装标识相同的两台之间：安装标识在 `$FTAI_HOME/installation_id`（默认 `~/.ftai/`），从同一个镜像克隆出来、带着这个文件的机器会互相顶掉。

### 还没做的

当前尚未支持的项（后续规划见 [remote-control.md](remote-control.md#后续待办)）：

- 手机新建对话只能选已登记的项目，或落在宿主的默认目录 `~/FtAi`；命令行里还不能登记项目。
- 手机发起的对话用什么权限预设：桌面端由界面在启动时告诉远程控制，只存在内存里。命令行没有告诉它，所以用会话自己的预设；手机可以改，宿主重启后丢失。
- 移除已配对的设备只能在这台机器上做。

## 设备登录

给没有浏览器的机器用。宿主的方法是 `ftaiAccount.startDeviceSignIn`，返回 `{ id, userCode, verificationUri, verificationUriComplete, expiresIn }`；进展与浏览器登录共用 `ftaiAccount.watch` 里的 `signIn`，取消也是 `ftaiAccount.cancelSignIn`。宿主自己轮询账号服务，令牌不经过发起的客户端（`plugins/ftai-account`）。

- 同一时刻只有一轮登录在进行，新的一轮顶掉上一轮，浏览器登录与设备登录互相也是。
- 用户在确认页拒绝，记为已取消（`cancelled`）。
- 账号服务一时不可达或答得不对，接着轮询到这一轮过期为止。
- 令牌只给一次：校验它时账号服务不可达（`unreachable`），宿主留着令牌按同样的间隔重试，到过期为止。

> 以下两张表是宿主依赖的账号服务接口（JSON，字段 snake_case）：

| 接口 | 登录态 | 请求 | 响应 |
|---|---|---|---|
| `POST /api/v1/user/login/device/start` | 不要 | `client_name`、`device_name` | `device_code`、`user_code`、`verification_uri`、`verification_uri_complete`、`expires_in`、`interval` |
| `POST /api/v1/user/login/device/token` | 不要 | `device_code` | 恒为 200，`status` 是 `pending`、`slow_down`（带 `interval`）、`denied`、`expired`、`approved`（带 `token`，只给一次） |
| `GET /api/v1/user/login/device/info` | 要 | `user_code` | 发起方的 `client_name`、`device_name`、`ip`、`created_at`、`expires_in` |
| `POST /api/v1/user/login/device/approve`、`deny` | 要 | `user_code` | 空对象 |

发给设备的是和普通登录一样的登录态 JWT，不走 OAuth2 的 token 端点。宿主报的 `client_name` 是 `FtAi`，`device_name` 是主机名。

### 挂在添加登记上的设备登录

桌面端「添加新的 Linux 服务器」（`docs/features/sidebar-session-list.md`「六」）用它把服务器登进同一个账号：桌面端先以自己的登录态登记一次添加，服务器发起设备登录时带上登记标识与自己的设备标识（安装标识），桌面端就查得到是哪台机器发起的、登录有没有被确认。确认仍由用户在浏览器里做，页面是账号服务的增强验证页；桌面端不代为确认。

| 接口 | 登录态 | 请求 | 响应 |
|---|---|---|---|
| `POST /api/v1/user/login/device/enroll` | 要 | `enrollment`（64 位小写十六进制）、`client_name`、`device_name`（登记方的自述） | `expires_in` |
| `GET /api/v1/user/login/device/enroll` | 要 | `enrollment` | `status` 是 `waiting`、`pending`（带 `device`、`verification_uri`）、`approved`（带 `device`）、`denied`、`expired`；`device` 有 `client_name`、`device_name`、`device_id`、`ip`、`created_at` |
| `POST /api/v1/user/login/device/start` | 不要 | 多两个可选字段 `enrollment`、`device_id` | 不变；登记不被认（没登记、过期、已被认领、格式不对）时回 400，原因文字固定为「登记无效或已过期」 |

- 登记 600 秒内要被认领；认领后与那次设备登录一同过期。确认页是 `/device/verify?verification_id=…`，标识是登记标识的哈希。
- 登记标识由添加码派生（`plugins/remote-control/src/join.rs`），账号服务拿不到添加码本身。
- 批准人必须是登记的那位用户，签发的登录态用登记时的主体。
- 宿主一侧：账号插件的 `start_device_sign_in` 可以带登记，另有 `enroll_device`、`device_enrollment`（都只在宿主内部给远程控制插件用，不登记成宿主协议的方法）。登记不被认时是 `ftai-account/device-enrollment-invalid`，远程控制的 `ftaiRemoteControl.join` 把它报成 `ftai-remote-control/join-code-invalid`。
- 已登录时也能发起设备登录，确认后换成新登录的身份。

## 产品约束

- 单独的命令行安装包只出 Linux x64，glibc 最低 2.28，安装只走官网的安装脚本；桌面安装包（macOS arm64、Windows x64）里也带 `ftai`，不进 PATH。
- 验证码 10 分钟有效，轮询间隔 5 秒（由账号服务给出，宿主照做）。
- Linux 上命令沙箱要系统装了 bubblewrap（`bwrap`）并且能用；用不了时命令不进沙箱，除完全访问外每条先经批准（可以总是允许），`ftai run` 默认的预设下跑不了命令。宿主启动时探测，装好或修好后要重启后台服务。
- Windows 上没有命令沙箱：除完全访问外每条命令先经批准，`ftai run` 默认的预设下同样跑不了命令。
- `ftai setup`、`ftai login`、`ftai remote-control on`、`ftai remote-control pair` 在命令沙箱用不了时建议装上或修好 bubblewrap，不拦命令本身。
- 命令行安装包不带 TS 插件运行时，依赖 TS 插件的功能没有。
- 命令行里没有交互式对话：`ftai run` 一次跑一轮，接着聊用 `--session`；其他设备照常能发起对话。
- `ftai app`：必须带 `--profile`；`--preset` 作用于建的、续上的、分叉出的会话，续上时换掉用户在界面上改过的预设，不给时不动；进程的环境变量是 `ftai` 的，模型跑的命令只多出插件经 `env` 给的；不提供 `ctx.webServer`；崩溃不重启；全宿主共用的名字撞了后开的退出。
- `ftai plugin`：必须带 `--profile`，只管 profile，用户自己用的插件只在设置页装；本地包文件只放行插件本身、开了白名单时不收；同一版本重新打的包按内容区分，装的是新的那份；装卸不影响已经开着的应用进程。
- 后台服务刚启动时，要模型路由的调用（发送、建会话、插件列模型）先等账号的模型清单第一次拉完，最多 10 秒；离线时不缓存上次的清单，等完照样没有路由，报出原因。
- `ftai run`：`--provider`、`--model` 必填，新建会话前先核对模型可用，不可用时直接报错、不留下空会话；默认权限预设 `workspace-write`、时限 1800 秒；这个会话的审批一律拒绝、提问一律按关掉；超时、Ctrl-C、stdout 的下游先走时取消这一轮。
- `ftai remote-control on` 不在终端里又没用 `--pairing` 指定时按要配对；`ftai remote-control pair` 只能在终端里运行。
- `ftai serve` 在后台服务不在后过 3 秒重新拉起；另一份安装的后台服务占着数据目录时不抢，以 1 退出。
- `ftai status`、`ftai remote-control status` 不拉起后台服务，没在跑时以 1 退出；等正在启动的后台服务答得上最多 15 秒。
- `ftai stop` 在设置了开机自动运行时连同 `ftai.service` 一起停，下次开机还会起来；要彻底关掉用 `ftai remote-control off`。
- `ftai remote-control on` 开上之后最多等 10 秒看连接，没连上不改退出码。
- 同一个用户装了两份（如先后装在不同目录）：后台服务归先起的那一份，另一份的命令只报出是谁占着、不动它，退出码 1；`ftai setup` 会问一次要不要改用这一份，确认后停掉指着另一份的开机自动运行服务、请那一份的后台服务退出（它先等进行中的对话结束，最多 60 秒）、接管，再把开机自动运行登记到这一份。不在终端里问不了时按不改处理。
- 开机自动运行的服务文件要与这一份安装会写的一模一样才算设置过；指着另一份安装、或启动环境里的 `FTAI_*` 变了的，重新设置时改写并重启服务。
- 这一版之前的 `ftai stop` 停不掉这一版的后台服务，要用这一版的。
- 安装脚本只在首次安装、能打开终端时运行 `ftai setup`，升级不运行；带了 `--join` 时升级也运行。安装目录固定（root 是 `/opt/ftai`，其他用户是 `~/.local/share/ftai`）。
- `ftai setup`：只能在终端里运行；配对方式固定为要确认、开机自动运行直接设置，不问；第一台新设备配对上后以 0 退出，已经配对过的设备不算；Ctrl-C 以 130 退出。
- `ftai setup --join`：即使已登录也重新登录；等确认时给出确认页的网址作备用，不显示大号登录码；自动配对失败、过期或宿主不认添加码时改为手动输入配对数字；等自动配对时来的人工配对请求照常问，在这里答应的设备配对上也算做完；宿主账号扩展要求的凭据不是 `stored`（桌面端没共享、没通过校验，或是人工配对的）时请用户粘贴；登录码过期时不原地换新。
- 交互命令在终端里用行内界面，要标准输入与输出都是终端、`TERM` 不是 dumb、至少 60 列宽，且放得下这条命令的高度（`setup` 19 行，`login` 17 行，`remote-control on`、`pair`、`devices`、`revoke` 13 行，选语言 8 行）；否则输出纯文本，行为同以前。`NO_COLOR` 非空时行内界面不用颜色。
- 行内界面里登录码过期时原地换新的，纯文本里照旧以 1 退出。
- 纯文本的 `ftai setup` 把开机自动运行的结果与命令沙箱的建议放在最后的总结里，不再在等配对之前说。纯文本里问题挂着时到了别的消息，先换行写消息，再把问题问一遍。
- 界面语言只有简体中文与英文。第一次在能用行内界面的终端里运行交互命令时问一次，默认选中按 locale 定的，存在数据目录的 `cli.json`；纯文本里不问，用存下的，没有时按 locale。`--lang` 只认紧跟在 `ftai` 后面的；`--lang` 与 `FTAICLI_LANG` 优先于存下的选择，都不存下。
- `ftai remote-control revoke` 不带编号只在行内界面里能用（从列表选），纯文本里报错、以 2 退出；行内界面里移除前要确认，默认停在「取消」上。给的编号不在已配对的设备里时报错、以 1 退出。
- 会断开或撤掉东西的 `ftai logout`（已登录时）、`ftai remote-control off`、`ftai remote-control revoke <id>` 先确认：终端里问一句，默认不做，答不做时以 1 退出；带 `--yes`（`-y`）不问；不在终端里又没带 `--yes` 时不做，以 2 退出并说要带上它。`ftai remote-control devices` 在行内界面里是可以移除设备的列表，按 Esc 结束。
- 配对码是 6 位数字，直接回车是拒绝：行内界面里只收数字，不满 6 位时回车不交、提示还差几位；纯文本里不是 6 位数字的一行不交，说明后再问。粘贴 Key 时行内界面按 Esc、纯文本里直接回车是跳过，流程照常往下走（纯文本不用 Ctrl-D：读到结尾后后面的配对就没法输入了）。
- 行内界面运行中终端被拉得放不下时只显示「终端太小」的提示，放大回来后照常；设备列表一屏最多画 6 台，其余的上下各说还有几台。
- 结论行首带 `✓`、`!`、`✗`（纯文本也是，写到 stdout 还是 stderr 不变）。
- 开机自动运行只在 Linux 上、用户级 systemd 可用时提供，要用户同意（终端里问，默认是要；或用 `--autostart`；运行 `ftai setup` 即算同意）才设置，`ftai remote-control off` 时撤掉；系统不允许用户自己开 linger 时，要用户自己用 sudo 运行一条命令。
- 输出只在标准输出与标准错误都是终端时带样式；`NO_COLOR` 非空或 `TERM=dumb` 时不带。
- Tab 补全只支持 bash 与 zsh，要用户自己在配置文件里加一行；不补已配对设备的编号。
- 若宿主账号扩展要求额外凭据，登录后需粘贴有效凭据 `ftai login` 才成功；凭据输入时不回显。
