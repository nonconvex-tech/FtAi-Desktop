# FtAi Chrome 扩展

**FtAi-开源金融终端**（FtAi Desktop）的 Chrome 扩展，让模型操作 Chrome 里本对话自己的标签页。扩展经 Chrome 原生消息连到本机宿主 `ftai-browser-host`（`apps/browser-host`），宿主再连到 FtAi。目前支持 macOS、Windows + Google Chrome。

Chrome 扩展开不开放跟随管理端的远程开关（能力键 `@ftai/browser-extension`，见下文「开放开关」），开发版与正式版同一规则，运行中当场生效；关着时设置里没有 Chrome 分组、模型工具里没有 Chrome、主进程不建 socket 也不装本机组件。

设置入口：有电脑操控页的系统（macOS 14 及以上）上，Chrome 分组在「设置 → 电脑操控」页最下面，电脑操控关着时也在；没有电脑操控页时（macOS 13）留在「设置 → 浏览器」，两处是同一套组件。分组只有一行「Google Chrome」，说明「用浏览器扩展让 FtAi 操作 Chrome 里的网页」（参考 ChatGPT「Computer use」页）：右侧是状态和当前唯一的那个按钮——没装时是当前途径的按钮（写了清单在等 Chrome 时换成「重启 Chrome」，应用商店确定用不了时改给离线包或无可用途径），装好后为「管理」（装了没连上时前面多一个「打开扩展页」）。离线包的分步、版本与安装方式、更新、换商店版、移除都在详情页。

正式档以 **Chrome 应用商店上架**为基础，有三条安装途径：「安装到 Chrome」（外部安装，Chrome 重启后自己从应用商店下载，见「外部安装」）、应用商店页、**离线直装包**（覆盖无法访问应用商店的环境，见「上架与离线直装」）。设置页**同一时刻只展示一条**，由「能否访问 Chrome 应用商店」的探测决定（见「只展示一个途径」）；几条路共用商店分配的同一个扩展 ID 与公钥，无需维护双 ID。开发档仍是从源码构建后用「加载已解压的扩展程序」安装。

Chrome 与内置浏览器共用一套工具：模型只看到 `ftai_browser` / `browser_*`。`browser_open` 带 `browser: "chrome"` 时在 Chrome 打开，其余工具按 `external:` 开头的标签页编号交给 Chrome。Chrome 一侧只操作本对话自己的标签页分组，不列出、不读取用户已有的标签页。

## 本地构建与安装

在仓库根目录执行：

```bash
pnpm build:browser-extension
pnpm build:browser-host
env -u NODE_OPTIONS pnpm dev:electron
```

本机组件（宿主）由 FtAi 启动时自动安装，Chrome 扩展需另外加载并启用：

1. 在 Chrome 打开 `chrome://extensions`，启用开发者模式。
2. 点击「加载已解压的扩展程序」，选择本仓库的 `apps/browser-extension/dist/dev`。
3. 在 FtAi 打开 Chrome 分组：macOS 14 及以上是「设置 → 电脑操控」页最下面，macOS 13 是「设置 → 浏览器」。
4. 不需要点安装：FtAi 启动、窗口出来后，主进程在后台把宿主复制到用户目录，并写入当前档位的 Chrome 清单（缺了装、坏了修、正常不动）。准备期间那一行显示「正在准备本机组件…」；失败时行说明给出原因，右侧出现「重试」。
5. 组件就绪后点击「管理」进入 Google Chrome 详情页，查看 Chrome 与扩展版本、启用或移除扩展。

「Google Chrome」那一行按本机组件状态显示：正在准备、安装失败（「重试」）、宿主程序缺失（「本机组件已损坏，请重新安装 FtAi Desktop。」，构建命令写在主进程日志的 `host_ensure_failed` 里）、组件就绪但未装扩展（开发档在下面给出安装步骤，正式档给唯一途径的按钮）、装了没连上（「已安装，未连接：确认 Chrome 已打开、扩展已启用」，右侧是「打开扩展页」与「管理」两个按钮）、已连接（「已连接」与「管理」）。检测只读扫描 Chrome 根目录及各个配置目录，停用的扩展仍算已安装；页面进入及窗口重新聚焦时检测。握手通过本档扩展 ID 核对的连接也算已安装，用来补足非标准 Chrome 数据目录的检测盲区。

主进程有改动时必须完整退出并重新启动 `pnpm dev:electron`，只刷新窗口不会加载新的主进程代码。先启用扩展、后启动 FtAi，或 FtAi 退出重启后，扩展会自动恢复连接：活跃的 service worker 每 5 秒重试，另用周期 0.5 分钟的 Chrome 闹钟在 worker 被回收后唤醒；连接成功后清除定时器和闹钟。

原生宿主清单位于 `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/<宿主名>.json`，指向 `~/Library/Application Support/FtAi/NativeMessagingHosts/<宿主名>/<副本名>`：dev 是 `tech.ft.ftai.browser.dev/FtAi for Chrome Dev`，production 是 `tech.ft.ftai.browser/FtAi for Chrome`，该文件是随包宿主的独立副本。不要把清单直接指回 Desktop/Documents 下的仓库：macOS 的文件访问检查会让宿主卡在加载器阶段，进而触发扩展的 10 秒握手超时。Chrome 扩展开放时（启动时已开，或运行中打开），FtAi 确保当前档位的宿主就绪：清单与应写入的内容整份比较，不一致就重写；副本按 SHA-256 与当前用户能否执行来校正。第一次开放时还会按固定路径删掉早期验收留下的探针清单 `tech.ft.ftai.browser.probe4a`，其他清单一概不碰。管理端开关关着时什么都不做（不装也不删已有清单）；开关从开变关时先等在途的准备写完，之后不再写，也不删。

正式档也可以用本地构建的 production 产物演示，不需要下载：

```bash
pnpm build:browser-extension:production
env -u NODE_OPTIONS FTAI_BROWSER_CHANNEL=production pnpm dev:electron
```

在 `chrome://extensions` 开启开发者模式并加载 `apps/browser-extension/dist/production`，启动后宿主自动装好。正式档本地连不上：宿主会核对 FtAi 的签名，只有发版签名的安装包能通过。设置页不提供卸载；确需清理某档组件时，先退出 FtAi，再手动删除该档清单 `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/<宿主名>.json` 与副本目录 `~/Library/Application Support/FtAi/NativeMessagingHosts/<宿主名>/`，下次用该档启动会重新装上。

### 本机组件、扩展移除与扩展开关的区别

| 操作 | 本机宿主 | Chrome 扩展 | 预期状态与恢复方式 |
|---|---|---|---|
| Chrome 扩展开放（FtAi 启动时开关已开，或运行中打开） | 确保当前档位副本及清单就绪：缺了装、坏了修、正常不动 | 不自动安装；正式档用户在设置页点「安装到 Chrome」并确认后才写外部安装清单，启用仍由用户在 Chrome 的提示里点 | 扩展装好、启用后自动连接 |
| 运行中关掉开关 | 保留（不删清单与副本） | socket 停掉，扩展按断线照旧低频重试 | Chrome 分组与模型的 Chrome 工具当场撤下；再打开时自动连上 |
| 设置页「重试」（只在安装失败时出现） | 再确保一次当前档位副本及清单 | 不变 | 成功后按扩展状态显示；再次失败仍显示原因 |
| FtAi「打开 Chrome 扩展管理页」 | 不变 | 指定 Chrome 打开管理首页 | 用户自行用开发者模式加载当前档位产物 |
| FtAi「移除扩展程序」 | 不变 | 打开当前档位扩展的 Chrome 详情页 | 仅打开页面；用户在 Chrome 中自行移除 |
| Chrome 中停用扩展 | 保留 | worker 与 Native Messaging 连接停止 | 停用当前档后显示「已安装，未连接」；另一档不能接管 |
| Chrome 中重新启用扩展 | 保留 | 启动并尝试连接 | App 运行时自动恢复；组件缺失时 FtAi 下次启动会补上 |
| 关闭／重启 FtAi | 保留；下次启动确保就绪（缺了装、坏了修） | 启用时在离线期间重试 | App 回来后自动恢复，无须重新安装或切扩展开关 |

## 上架与离线直装

正式档的安装途径共用 Chrome 应用商店分配的**同一个扩展 ID 与公钥**（写在 `channels.json` 的 `production` 档）：

- **安装到 Chrome**：FtAi 写一份外部安装清单，Chrome 重启后从应用商店下载扩展并提示启用，无需开启开发者模式并支持商店自动更新，见下节「外部安装」；
- **应用商店页**：用 Chrome 打开 `https://chromewebstore.google.com/detail/<正式档 ID>`，只在用户在 Chrome 里移除过扩展时给（Chrome 不会再按清单安装）；
- **离线直装包**：覆盖无法访问 Chrome 应用商店的环境。构建注入了 `FTAI_BROWSER_EXTENSION_DOWNLOAD_URL` 时，引导用户用 Chrome 下载带商店公钥的 zip，在开发者模式下拖进 `chrome://extensions`（与商店版同 ID，可直接复用同一本机组件清单与宿主身份核对）。没设下载地址的构建（开源构建、本地构建）没有这条途径。

### 只展示一个途径

设置页同一时刻只展示一条安装途径，由「能否访问 Chrome 应用商店」决定：

| 应用商店 | 其他条件 | 展示的途径 |
|---|---|---|
| 正在检查 | 没写清单（或 Chrome 记着移除过） | 那一行右侧「正在检查…」，不先摆出某条途径 |
| 还没探 / 正在探 / 能访问 | 写了清单、Chrome 没记着移除过 | 「已添加到 Chrome」与「重启 Chrome」，不退回正在检查；访问不了或条目未发布时同最后两行，按构建有没有下载地址给离线包或无可用途径，清单留着 |
| 能访问 | 没移除过 | 「安装到 Chrome」 |
| 能访问 | Chrome 记着移除过 | 「前往应用商店」，说明移除过；详情页里这一步的标题是「从应用商店安装」 |
| 访问不了 / 条目未发布 | 构建有下载地址 | 离线包：那一行「用离线包安装」进详情页看下载与四步，带「重新检查」 |
| 访问不了 / 条目未发布 | 构建没有下载地址 | 只说明访问不了、这个版本没有离线安装包，带「重新检查」 |

- **探测怎么做**：主进程（`main/browser/external/web-store-probe.ts`）用 Electron 非持久 Session 的 `fetch`（Chromium 网络栈，走系统代理含 PAC，不带凭据、不跟随跳转）请求一次应用商店的更新服务 `https://clients2.google.com/service/update2/crx?response=updatecheck&acceptformat=crx3&prodversion=<内置 Chromium 版本>&x=id%3D<正式档 ID>%26uc`，超时 5 秒（无依据）。不带扩展版本号：带上时商店可能回 noupdate，看不出能不能真拿到安装包。只有 HTTP 200、正文是完整的更新服务回应、本扩展的 `app` 与 `updatecheck` 状态都是 `ok` 才算能访问；`app` 状态是 `error-unknownApplication` 算条目未发布；其余（超时、连不上、非 200、跳转、正文读不懂、noupdate）都算访问不了。条目未发布与访问不了一样处理：两者都装不上商店版。
- **什么时候探**：进入页面时探一次（第一次拿到用得上它的状态时：正式档、扩展没装或装的是离线包）；本次打开期间沿用；窗口重新获得焦点且距上次探测超过 5 分钟再探（5 分钟无依据）；访问不了时可以点「重新检查」马上重探。通道 `browser_external_check_web_store` 只在正式档、开关开着时注册，同时到来的探测合并成一次请求，主进程日志每次请求记一行 `[ExternalBrowser] web_store_probe`。
- **走查「访问不了」**：开发版（未打包）可以设环境变量 `FTAI_DEV_WEB_STORE_PROBE_URL` 把探测地址整个换掉（例如换成连不上的本机端口），正式安装包里设了也不生效。

### 安装方式与更新

状态检测读 Chrome 配置时顺带读出已装扩展的安装方式（`installSource`）：`extensions.settings[<扩展 ID>].location` 为 `1` 是应用商店、`6` 是外部安装、`4` 是离线包（解压版），其余为其他（编号是 Chrome 内部的枚举值，实测）。范围与扩展检测相同：以可读的 `Secure Preferences` 为准，配置里有条目但扩展目录已不在算没装，多个配置目录装着不同方式时取扫描顺序第一个装着的；扩展没装或读不出来时不带这个字段。详情页显示「安装方式：应用商店 / 外部安装 / 离线包」，并据此给出：

- **更新**（需要更新或有新版时）：商店版、外部安装由 Chrome 从应用商店更新，提示重启 Chrome 让它自动更新或去商店更新；离线包不会自动更新，提示下载新版离线包拖进扩展页（构建没有下载地址时只说明这个版本没有提供新版离线安装包）；不知道方式时按商店给。
- **建议换成商店版**：装的是离线包、应用商店能访问时，详情页建议换，给两步：先在 Chrome 扩展详情页移除离线版（同 ID 的离线版装着时商店版装不上），再按设置页给出的按钮装上商店版（「安装到 Chrome」，之前点过、清单还在时是「重启 Chrome」，Chrome 记着移除过时是「前往应用商店」）；装好后安装方式显示为「外部安装」（从应用商店页装的显示「应用商店」），都由 Chrome 自动更新。

### 外部安装

只做 macOS、正式档、Google Chrome（Beta、Canary 等其他版本和其他浏览器不做），入口在 Chrome 分组那一行与「管理」详情页的安装步骤里，扩展没装、应用商店能访问、没移除过时出现（写了清单、在等 Chrome 安装时，还没探出结果也保持这个等待状态；应用商店确定用不了时改给离线包或无可用途径）。做法参考 Claude 桌面端：

1. 用户点「安装到 Chrome」，先弹确认框说明扩展能读取和操作 Chrome 里打开的网页、这些内容只在用户让 FtAi 操作 Chrome 时读取并发给用户选择的模型；取消则什么都不写。
2. 确认后主进程依次检查：没找到 Google Chrome → 提示先安装，不写；扩展已经装上 → 不写；用户在 Chrome 里移除过（任一配置的 `Secure Preferences` 或 `Preferences` 里 `extensions.external_uninstalls` 记着这个 ID，扫描范围与扩展检测相同）→ 不写，引导去应用商店；否则写清单。
3. 清单是 `~/Library/Application Support/Google/Chrome/External Extensions/<正式档 ID>.json`，内容只有应用商店的更新地址 `{"external_update_url":"https://clients2.google.com/service/update2/crx"}`，先写临时文件再改名。写好后设置页显示「已添加到 Chrome」，并问要不要现在重启 Chrome。
4. Chrome 只在启动时读清单。选「现在重启」：Chrome 开着就用 `osascript` 请它正常退出（与在 Chrome 里选「退出」一样），最多等 20 秒（取自 Claude 桌面端，产品约束），退出后再用 Chrome 打开；Chrome 没开就直接打开。没能让 Chrome 退出时——20 秒内没退出（比如卡在网页的离开提示）、`osascript` 失败（比如 macOS 没放行）、查不了 Chrome 进程——提示用户手动重启，不强制结束 Chrome。选「以后」时设置页留着「重启 Chrome」，点它同样先问一次再重启；不点的话，下次打开 Chrome 时一样会提示。
5. Chrome 读到清单后从应用商店下载扩展，提示用户启用（实测 Chrome 158 不弹框，菜单按钮变成「请采取行动」，点开才看到）。设置页、重启询问框里的说法统一为「重启 Chrome 后，按 Chrome 的提示启用扩展（提示可能在右上角的『请采取行动』里）」。启用后扩展连上，设置页显示已连接。

约定：

- **不清除移除记录**：用户在 Chrome 里移除过就是不要它，FtAi 不改 Chrome 的配置去重新装上，只引导去应用商店；移除记录只读，不写回。
- **清单从不删除**：关掉管理端开关、退出 FtAi 都不删，与本机组件一样；开关关着时也不写，关的时候等在途的写入写完。
- **所有 Chrome 用户都会看到提示**：清单在 Chrome 数据目录的根上，对这台电脑这个系统账号下的每个 Chrome 用户（配置）都生效，每个 Chrome 用户各自在提示里点启用。
- 状态里的 `externalManifest` 是清单文件在不在，与扩展是否已装在同一次检测里算；清单在而扩展没装，设置页按「等 Chrome 重启」显示，应用商店还没探出结果时也是这样，不退回正在检查；探测到访问不了或条目未发布时改给离线包或无可用途径，清单留着。这时还会只读地查一次移除记录（`externalRemoved`）：扩展按清单装上后用户又在 Chrome 里移除了（或在启用提示里点了移除），Chrome 不会再按清单安装，设置页改为说明移除过、引导去应用商店，不一直停在等待状态。
- **自动重启不保证成功**：FtAi 没有为退出 Chrome 申请发送 Apple 事件的签名权限，签名版能不能用 `osascript` 让 Chrome 退出，取决于 macOS 是否放行（可能先询问用户，也可能直接拒绝）。不放行时按上面第 4 步提示用户手动重启；清单已经写好，用户自己重启 Chrome 后一样会提示启用。主进程日志里有 `[ExternalBrowser] chrome_quit_failed`（带退出码与错误输出）可查原因。
- 外部安装同样从应用商店下载，商店条目发布之前装不上；连不上商店的用户仍要靠离线包。所以这条途径只在探测到能访问应用商店时给（见「只展示一个途径」）；例外是已经写了清单、Chrome 没记着移除过：还没探、正在探时也保持「已添加到 Chrome」与「重启 Chrome」，探测到访问不了或条目未发布才改给离线包或无可用途径，清单留着不删，商店恢复后照常安装。

**版本号**：扩展单独管理版本号（`apps/browser-extension/package.json` 的 `version`），从 `1.0.0` 起，**只有改了扩展才升**，不跟着 FtAi 的版本走。FtAi 构建时把这个版本作为配套版本带上（主进程常量 `__FTAI_BROWSER_EXTENSION_VERSION__`）；已连接的扩展比它旧、协议没变时，详情页提示「有新版扩展」（模型照常可用）。版本比较逐段按数字比，缺的段按 0，最多 4 段，读不懂的版本号不提示。

**两种出包**（在仓库根目录）：

```bash
pnpm package:browser-extension            # Chrome 应用商店上架包（不带 manifest.key）
pnpm package:browser-extension --keep-key # 离线直装包（写入 channels.json 正式档公钥，派生出与商店相同的扩展 ID）
```

产物均为 `apps/browser-extension/dist/store/ftai-browser-extension-<版本>.zip`。ZIP 里只有白名单构建产物：`manifest.json`、`background.js`、四档图标（16/32/48/128）与两份 `_locales`；私钥（`apps/browser-extension/keys.local/*.pem`）、源码与 `node_modules` 都进不去。

**离线下载地址**：安装包本身不带扩展，商业装配仓发版流水线用 `--keep-key` 打出直装 zip 传到下载站的 `browser-extension/` 目录（同名版本已在则跳过不覆盖），并在构建主进程时经环境变量 `FTAI_BROWSER_EXTENSION_DOWNLOAD_URL` 注入（`__FTAI_BROWSER_EXTENSION_DOWNLOAD_URL__`，计算在 `scripts/lib/browser-extension-build.mjs`；不是 https 地址时构建失败）。主进程拼成 `<下载目录>/ftai-browser-extension-<配套版本>.zip`，固定用 Chrome 打开。

**用户怎么装（离线包）**：探测到访问不了应用商店、构建有下载地址时，Chrome 那一行给「用离线包安装」，进详情页看四步：①用 Chrome 下载 zip；②打开开发者模式（要一直开着，关掉时扩展停用，重新打开后自动恢复）；③把 zip 拖进扩展管理页（可从 Chrome 的下载列表直接拖）；④确认连接。开发者模式开关是灰的（由管理员管理）时装不了，引导里请用户联系管理员。Chrome 把拖入的 zip 解压到自己的配置目录，之后删掉下载的 zip 不影响扩展；升级时把新版 zip 再拖一次，同 ID 原地升级。

**发版与改协议时的约定**：
- 扩展更新（尤其改了协议版本 `packages/shared/browser/external/protocol.ts`）时，**必须先升扩展版本、打无 `key` 上架包提交 Chrome 应用商店审核通过并发布**，再发带新版直装包与新协议的 FtAi，避免商店用户先看到「扩展需要更新」而商店里拉不到新版；
- 协议没变时两边可独立迭代，详情页轻提示有新版，模型照常可用。
- 宿主的身份核对把 `apps/browser-extension/channels.json` 编译时嵌进了 `ftai-browser-host`：**改动 `channels.json` 里的 ID 之后必须重新编译并分发宿主**（`pnpm build:browser-host`）。

## 身份、协议与进程

| 档位 | 固定扩展 ID | 宿主名称 |
|---|---|---|
| dev | `ikbhbhihckknlaklbahdfbcbhgabgmaf` | `tech.ft.ftai.browser.dev` |
| production | `cdppicojcgejabligdihhmadlglgmnil` | `tech.ft.ftai.browser` |

公钥和 ID 在 `channels.json`（`production` 使用 Chrome 应用商店分配的 ID 与公钥），本地构建与离线直装包把公钥写入 `manifest.key`（商店上架包不写），主进程安装模块从同一份数据生成 `allowed_origins`。私钥不入库（仓库的 `*.local` 规则忽略 `keys.local/`），构建和加载已解压扩展都不需要私钥，也不会重新生成身份。

两端共用 `packages/shared/browser/external/protocol.ts`。扩展发起请求使用 `ext-<n>`，App 使用 `app-<n>`。协议版本为 **8**，方法清单见下文「协议」；通知不带 id，不产生响应，未知通知直接忽略。握手必带 `extensionId`，业务错误的语义在 `error.data.code`，渲染进程按稳定码翻译。

握手先判断协议版本，再检查 `extensionId` 是否是非空字符串，最后从静态打包的 `channels.json` 查档位。协议不匹配优先给出升级方向，协议相同但 ID 缺失或类型不对返回 `invalid_params`；异档或未知 ID 返回 `extension_channel_mismatch`。后者只记日志，不改变设置页状态，也不影响已有正常连接。握手里的扩展 ID 是自报字段，身份核对由宿主完成（见下）。

Rust 宿主转换 Native Messaging 帧与 NDJSON，不解释 JSON、不持会话状态，任何方向 EOF 都结束进程。宿主核对两头身份：拉起它的必须是正版 Google Chrome，socket 另一端必须是正版 FtAi（macOS 的开发者团队 ID 由 `FTAI_APPLE_TEAM_ID` 注入；Windows 的 Authenticode 主体由 `FTAI_WINDOWS_SIGNING_SUBJECT` 注入；应用标识为 macOS 的 `tech.ft.ftai-desktop`、Windows 的 `FtAi Desktop.exe`）。Windows 本地未签名构建在未设置主体时由构建脚本注入固定主体，并且只允许同一安装目录布局的宿主与 FtAi 互连；正式签名包应显式设置主体，配合 `FTAI_WINDOWS_REQUIRE_PEER_SIGNATURE=1` 可彻底关闭未签名兜底。开发档不做这两条核对（实现见 `apps/browser-host/src/identity.rs`）。最大单帧 8 MiB，读取正文按 UTF-8 截断到 2 MiB；查询与初始握手的超时是 10 秒。

默认锚点是 `~/.ftai/browser-host.sock`；macOS 使用 Unix domain socket，Windows 由这个路径派生 Named Pipe，App 和宿主也都遵守 `FTAI_HOME`。Chrome 从图形界面启动时不会继承终端里临时设置的环境变量：使用自定义 home 时，应确保 App 与启动 Chrome 的环境一致。macOS 主进程将 home 设为 0700、socket 设为 0600；Windows 通过当前用户的 Named Pipe 权限隔离。只清理已拒绝连接的旧 socket，不删除同名普通文件，也不替换仍存活的服务。

两个档位可同时启用，但只有当前 App 档位的扩展能连接。另一档被拒绝后每 5 秒重试，worker 回收后由 30 秒闹钟唤醒；用户切换 App 档位后，它无需重新启用即可恢复连接。异档不会接管；同档的最新成功握手会替换旧连接，主进程先发 `connection.superseded` 再结束旧连接，被接管实例停止重试。

版本不匹配的新连接不会覆盖仍可工作的当前连接。FtAi 需要升级时继续重试；扩展需要升级时停止重试。停止原因存入 `chrome.storage.session`，不会因 worker 回收而丢失。`instanceId` 跨普通重连和 worker 回收保留，在扩展会话重建时更新，陈旧标签 ID 无法操作新实例里复用数字 ID 的标签。

## 开放开关

Chrome 扩展开不开放由管理端的远程开关决定：服务端下发的功能可用性里的键 `@ftai/browser-extension`（就是本扩展的包名），规则同受管控的一方功能（按账号、版本与平台下发，缓存与离线沿用，换账号时拉到新结果之前不开放）。它是宿主登记的能力键，不是插件行，不进「功能与插件」页。缺这个键或拿不到结果时按不开放。三个进程一起跟随：

- Rust 宿主：可用性服务在插件启动之前提供，browser 核心插件跟随它整套切换工具（开放时 `browser_open` 多一个 `browser` 参数、多 `browser_dialog`，工具说明带上 Chrome 的用法；不开放时同只有内置浏览器，`external:` 编号一律报找不到标签页）；
- 渲染进程：从 `tsPlugins.availability` 读这一键，决定设置页有没有 Chrome 分组、浏览器工具有没有 Chrome 那一套后端，并在第一份快照到达后、每次变化时经 `browserExternalIpc.setEnabled` 告诉主进程；受众为内部时 Chrome 行标题旁显示「内部」标记；
- 主进程：`ExternalBrowserFeature` 开时建 socket 服务与本机组件安装器、注册其余外部浏览器 IPC，关时撤掉，不删已装文件（Chrome 里的扩展照旧低频重试，会拉起本机组件，连不上 socket 就退出）。

开发与走查用环境变量强制开 / 关，开发版与正式构建同一规则：`FTAI_BROWSER_EXTENSION=1` 强制开（不登录也开放），`=0` 强制关（内部账号也不开放），其他值不写、跟随管理端开关。它写进宿主的安装说明（`browserExtension`），在宿主层生效，推给界面的这一键也是固定值（`internalOnly` 为 false）；命令行宿主没有 TS 插件进程，只有强制开时才有 Chrome 工具。改了这个变量要重新构建并重启宿主。

```bash
FTAI_BROWSER_EXTENSION=1 pnpm dev:electron
FTAI_BROWSER_EXTENSION=0 pnpm dev:electron
```

临时侧边对话（Side Chat）与子 agent 没有任何浏览器工具。


## 工具与读取

模型默认用内置浏览器，只有用户点名 Chrome 或他自己的浏览器时才用 `browser: "chrome"`；任何一个浏览器出错都不自行换到另一个，停下来问用户。`browser_tabs` 不审批，一次列出两种浏览器在本对话的标签页，每条带 `browser` 字段；Chrome 用不了时内置照列，结果另附 `chromeUnavailable`。`browser_read` 必须指定标签页。地址、标题、正文和整份列表都包在不可信边界里。

读取不切页、不唤醒休眠页、不等加载完成；非 HTML、Chrome 内部页、应用商店页和权限受限页返回明确错误。审批时的 origin 原样传到扩展，注入前后核对；同站路由变化允许，结果带实际地址。扩展 20 秒返回 `read_timeout`，App 25 秒兜底同样报 `read_timeout`；其它请求维持 10 秒兜底，报 `command_timeout`。App 的请求超时只算这一条请求失败，不断开连接、不牵连别的在途请求；断线只看连接关闭与扩展心跳失败。扩展读取前先查这一页有没有已知的对话框，有就立即报 `dialog_pending`；读取连同读前的光晕注入整体限时 22 秒，页面被扩展不知道的对话框卡住时也能在 App 兜底之前返回。

## 协议

扩展申请 `debugger` 权限，用途：取页面结构、截图、点击输入、处理对话框、前进后退、上传文件。只在模型需要时才挂到某个标签页，一轮结束或 FtAi 断线 / 失联（心跳 30 秒、3 秒无回应）时卸掉；只开网页、读正文不使用。只操作本对话分组里的标签页，转发的命令受白名单限制（`EXTERNAL_BROWSER_DEBUGGER_COMMANDS`）。

协议版本 **8**：扩展方法 `browser.info`、`group.list`、`tabs.open`、`tabs.read`、`tabs.close`、`group.close`、`debugger.send`、`turn.end`、`debugger.resume`；FtAi 方法 `handshake`、`ping`；扩展通知 `debugger.event`、`debugger.detached`。网页自己开的新标签页不通知模型，扩展照旧把它收进分组，模型用 `browser_tabs` 看；FtAi 收到旧版本的 `tabs.opened` 静默丢弃。旧扩展连上来会收到升级提示并停止重试；两档扩展都要重新构建并在 Chrome 里重新加载。

- `turn.end` 带对话当前标题 `title`（FtAi 取不到时用新对话默认标题的同一条文案「新会话」/ New chat）；没带标题时扩展沿用最近一次请求带来的标题。
- `debugger.detached` 通知带这个标签所属对话的 `conversationId`。
- `debugger.resume`（参数只有 `conversationId`，回 `{}`）：用户在同一轮里亲手发了消息、FtAi 解除「已取消」时调用，扩展清掉这个对话本轮的取消标记（见下文「取消」）。
- 调试命令白名单里有 `DOM.setFileInputFiles`（上传）；拖拽与网页原生拖放只用 `Input.dispatchMouseEvent`（按下 → 分步移动 → 松开），不加拦截拖放的命令。

### 权限模型与上传

内置浏览器与 Chrome 同一套规则：

- 系统只审批「访问这个站点」：打开、按网址跳转、前进后退按目标站点问；读取、取结构、截图、点击、填写等页面动作按页面**实际所在**的站点问。批准后这个站点上的读写都不再问。列、关标签页不问。没有站点的页（`about:blank` 等）不问。
- 用户拖进分组、而且还在拖进来时站点的页不问访问（只对这一个标签页有效、不写进名单）；跳到别的站点后按新站点问。
- 工具没有 `consequence` 参数，也没有写操作、离开、弹窗确定的确认卡。`browser_dialog` 点确定（accept）按页面站点核对、点取消（dismiss）不核对；点击、提交、离开未保存页面这类危险动作靠工具说明里的确认策略，让模型先在对话里问用户。
- 授权两种浏览器共用、分「访问」「上传」两类：「本对话内允许」存在对话记录里（点停止不清、重启仍在），「总是允许」存在偏好里、可在「设置 → 浏览器 → 网站权限」查看与移除。「替我审批」模式下站点与上传交给自动审查，不弹卡。
- 上传：Chrome 标签页上 `browser_upload` 先过访问、再过上传权限，FtAi 主进程检查本机文件存在（不存在报 `browser_file_not_found`），再经扩展转发 `DOM.setFileInputFiles`。扩展只负责按白名单转发这条命令，路径与权限都由 FtAi 核对。
- 审批之后、执行之前页面跳到别的站点：这次不执行，报 `browser_page_navigated`（动作层执行前按审批时的站点再核对一次）。

`webNavigation` 权限用于识别页面自己打开的新标签页来自哪一页：链接（`target=_blank`）打开的标签页默认没有 opener，只有 `webNavigation.onCreatedNavigationTarget` 能告诉扩展来源。来源是本对话分组（或本对话小窗）里的页面才收编，其余不管。另外监听 `tabs.onReplaced`：Chrome 休眠标签页后会换 ID，记录要跟着迁到新 ID。

### 展示与交互

- **分组名与状态**：分组名为「⏳ FtAi - 对话标题」/「✅ FtAi - 对话标题」，「FtAi」中英文都不翻译；标题部分合并空白，超过 60 个字截断加「…」。从本轮第一次对本对话做事（开页、读正文、截图、任何调试命令、关页；只列标签页不算）起一直是 ⏳，到 `turn.end`、FtAi 断线或心跳失联才改 ✅；标题只在 ⏳ / ✅ 切换时刷新，同一轮中途改名不刷新，轮末用 `turn.end` 带来的标题。⏳ / ✅ 只在扩展内存里记；扩展后台重启后收到 `turn.end`，照样把挂着的 ⏳ 换成 ✅。扩展后台重启（或断线重连）握手成功时，还会把存储里记录在案的 FtAi 分组中仍以「⏳ FtAi - 」开头的改成 ✅，并撤掉这些分组里标签的光晕；不是记录在案的分组不碰，本后台正在进行的这一轮也不碰。
- **后台工作**：`tabs.open` 在后台打开新标签（`active: false`），不把窗口拉到前台、不还原最小化的窗口；一个普通窗口都没有时新建的窗口不聚焦（`focused: false`）。已有分组时放进分组所在的窗口，否则放进最近聚焦的普通窗口。这样调试器挂上时 Chrome 的提示条不会压矮用户正在看的页，也不抢键盘焦点；用户中途切到 agent 的标签时视口会被提示条压矮，下一次坐标动作报 `browser_screenshot_required`，模型重截即可。网页自己弹出的新标签照旧由 Chrome 决定前台还是后台。
- **光晕**：按标签计算，从本轮第一次碰到这个标签（开页、读正文、任何调试命令）起一直亮，到这一轮结束（含断线、心跳失联）撤掉；没碰过的标签没有光晕。页面跳转后在新文档里重新亮起来。每个标签的光晕亮 / 撤各排一队，不和分组名排在一起：一个标签的注入卡住（最多等 3 秒）不会拖慢同一对话里别的标签的命令。用户拖进分组的页被 `browser_close` 还给用户后，撤掉它的光晕，之后页面跳转也不再点亮。颜色固定用 FtAi 浅色主题主色（`oklch(0.585 0.2 257)`，需要 Chrome 111 起），样子与内置浏览器一致（主色内描边加呼吸），尊重「减少动态效果」。
- **光标**：与内置一致的圆点（12px 实心圆点加 2px 白描边、30px 外圈、点击扩散 480ms 放大到 2.1 倍、静止 2 秒降到 40%、透明度过渡 360ms、位移 240ms），常量与内置共用 `packages/shared/browser/agent/agent-overlay-style.ts`，FtAi 主进程按下前的停顿也引用其中的位移时长。样式随 `moveAgentCursor(x, y, style)` 这一次注入一起传，一个鼠标事件只注入一次。只在看得见的页面上画；按着鼠标键移动（拖拽途中）时光标跟着走，但不逐步等动画。一轮结束一律撤掉。
- **截图前藏起**：转发 `Page.captureScreenshot` 之前临时藏起这个标签的光标与光晕，截完（成功或失败）放回，截图里不会出现它们。放回那一步失败时，下一次画光标、亮光晕会把藏着的宿主元素显示出来。
- **取消**：用户在调试横幅上点「取消」后，扩展在本轮内不再重挂，同时在 `debugger.detached` 里带上对话 ID；FtAi 据此给对话记「已取消」，在用户亲手发新消息之前，这个对话除列标签页以外的 Chrome 操作在 FtAi 侧直接拒绝（目标模式自动续的下一轮也拒绝），不再发给扩展。用户在同一轮里亲手发消息（插话、放进排队）解除「已取消」时，FtAi 发 `debugger.resume` 让扩展也清掉本轮的取消标记，同一轮里接下来的 Chrome 操作照常执行。
- **停止与取消的错误码**：`browser_debugger_cancelled`（内部码 `debugger_cancelled`）只表示用户在横幅上点了「取消」或「✕」，以及 FtAi 侧因「已取消」直接拒绝，属于「停下来问用户」；用户点停止导致的中止报 `browser_turn_stopped`（内部码 `turn_stopped`）——FtAi 主进程 `endTurn` 作废进行中的动作、扩展因轮次结束（turn.end / 断线，代数过期）拒绝的命令，以及某一轮已经发过 `turn_end` 之后同一轮迟到的 Chrome 调用（FtAi 侧直接拒绝、不调扩展，不会重新挂上 ⏳ 或点亮光晕）；它不属于「停下来问用户」。
- **拖拽中途出错**：按下之后任何一步出错，FtAi 尽力补发一次 `mouseReleased`（补发失败就吞掉，原错误照常返回）；用户点停止时拖拽还按着，FtAi 在 `turn.end` 之前就把松开发给扩展。

## 验证

```bash
pnpm vitest run tests/browser-external-*.test.ts tests/i18n-messages.test.ts
cargo test --manifest-path apps/browser-host/Cargo.toml
pnpm exec tsc --noEmit -p apps/browser-extension/tsconfig.json --allowImportingTsExtensions
pnpm build
pnpm build:electron:main
```

如果本机 pnpm 11 在运行命令前试图重新安装依赖，可在已有依赖有效时临时使用 `pnpm --config.verifyDepsBeforeRun=false <命令>`；此开关不改变仓库配置。UDS 集成测试需要运行环境允许创建本地 socket。

自动化之外，改动扩展、宿主或握手后在真实 Chrome 里核对：

- 加载扩展与安装清单后，连接状态、标题、图标和实际标签一致；点击切换能将正确窗口带到前面。
- 先开 App 直接连接；后开 App、App 退出重启时均自动恢复连接，无需停用再启用扩展。
- 停用扩展后状态及时变为未连接；未装扩展或清单时有明确说明，不显示空标签列表。
- 刚关闭的标签点击后提示已不存在，并刷新列表；中英文切换不重启，页面和 `document.documentElement.lang` 同步更新。
- dev 与 production 同时启用时只允许当前档连接；异档拒绝后继续重试，切换 App 档位后自动恢复。同档新实例仍可接管，旧 ID 不串号。
- macOS 安装包中的 sidecar 能通过 hardened runtime 签名、公证及实际 Chrome 启动验证；自动化不能替代此项。

协议版本不匹配已由自动化覆盖两个升级方向。若要在真实 Chrome 复验，应在仓库外副本改变协议版本，备份并暂时替换公开扩展产物，完成后恢复并重新加载正常版本；不修改主工作区协议文件。
