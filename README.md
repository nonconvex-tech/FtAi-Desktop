<p align="center">
  <img src="./resources/icons/icon.png" width="112" alt="FtAi-开源金融终端（FtAi Desktop）图标">
</p>

<h1 align="center">FtAi-开源金融终端（FtAi Desktop）</h1>

<p align="center">
  从投资研究到开发运维，一个桌面 Agent 就够了<br>
  <a href="https://ftai.chat/desktop/">官网与下载</a> · <a href="https://ftai.chat/desktop/docs/getting-started">使用文档</a> · <a href="https://ftai.chat/desktop/docs/plugins/">插件开发</a> · <a href="./CHANGELOG.md">更新记录</a>
</p>

<p align="center">简体中文 | <a href="./README.en.md">English</a></p>

![FtAi-开源金融终端（FtAi Desktop）：从投资研究到开发运维，一个桌面 Agent 就够了](./resources/readme/poster-light.webp)

**FtAi-开源金融终端**（FtAi Desktop）是一个装在你电脑上的全功能 AI Agent：会读写文件、执行命令、编写代码，接入专业金融数据，在对话里画出图表和可交互工具。投研分析、代码开发、服务器运维，都可以交给它。

## 核心能力

### 投资研究

- **可视化**：一句话画出研究图表。模型在回答里直接生成数据图表、示意图和可交互工具（如拖动参数就重新计算的 DCF 估值、产业链图谱），图可以复制、下载，也能在右侧面板放大查看。
- **专业数据**：在输入框的「数据」里勾选数据分类，模型按需查询。FTShare 覆盖股票、基金、ETF、债券、期货、宏观与指数等数据，回答用到的数据源在「来源」里都能看到。
- **自选与行情**：多只股票的走势同屏对照，列表、六宫格、行情分栏等布局一键切换；「市场」页分综合、指数、行业与主题指数查看行情，置顶小窗随时盯盘。

### 工作与开发

- **代码开发**：绑定已有目录或新建项目，让 Agent 读代码、改代码、跑测试；改动在审阅面板里逐条查看，也可以在单独的 Git worktree 里隔离开发。
- **远程控制**：用微信扫码，在 FtAi 小程序里继续这台电脑上的对话、处理审批；把 Linux 服务器加为远程设备，让 Agent 直接上去排查和修复。
- **插件市场**：在「插件」页浏览官方与社区插件，装上就能用。插件接口沿用 DeepSeek Harness（dsh）的写法，写过 dsh 插件就能上手，已有插件也容易移植过来。
- **ACN 知识网络**：安装官方插件「ACN 知识网络」后，Agent 会从工作对话里提炼有依据、带适用范围的经验（Claim），在之后的会话中复用；接入团队服务后，还能共享和检索团队的经验。

### 更多

| 能力 | 说明 |
| --- | --- |
| 技能与 MCP | 用 Skill 包和 MCP 服务扩展模型能力，在能力中心统一管理 |
| 沙箱与权限分级 | 命令默认在沙箱内执行，升级与风险操作按你设定的档位请求审批 |
| Office 文档 | 创建、读取和编辑 Word、Excel、PowerPoint 文件，也能读取 PDF |
| 定时任务 | 让 Agent 按计划定期执行任务，跑完后通知你查看结果 |
| 内置浏览器 | 打开网页、读取内容、操作页面，查资料不必在应用之间来回切换 |
| Linux 命令行 | 没有桌面的服务器装上 `ftai` 命令行，也能由其他设备远程使用，见 [Linux 服务器](https://ftai.chat/desktop/docs/linux) |

## 下载

前往[官网](https://ftai.chat/desktop/)下载安装包：

- macOS 13 及以上（Apple 芯片）；Intel 版本已暂停发布
- Windows 10 及以上（64 位）
- Linux 服务器：安装 `ftai` 命令行，见 [Linux 服务器](https://ftai.chat/desktop/docs/linux)

## 匿名活跃统计（可选）

**同意前不发送。** 新安装或首次升级到支持这项统计的版本后，进入主界面时会询问一次。只有选择「同意并继续」才会开启。选择「不参与」或关闭弹窗都表示拒绝，不影响使用。应用会记住你的选择，以后升级不再询问。

在弹窗中悬停或点击「统计详情」可查看发送内容、频率和保存期限。你也可以随时在「设置 → 常规 → 隐私 → 匿名活跃统计」更改选择。

开启后，无论是否登录，桌面端都会向 FtAi 发送六项信息：每月更换的随机标识、发行版、版本号、操作系统、登录状态和事件类型（主动操作、成功完成对话或检测到登录）。

这项统计不发送账号标识、对话内容、模型名称、文件路径或密钥。关闭后停止发送并清除本机统计标识，不改变已有的登录后基础使用统计。详见[凭据、数据与隐私](./docs/security/privacy-and-credentials.md#匿名活跃统计)。

## 参与开发

本地开发环境、常用命令、仓库结构与自己打包的方法见 [CONTRIBUTING.md](./CONTRIBUTING.md)，开发约定见 [AGENTS.md](./AGENTS.md)，安全漏洞披露见 [SECURITY.md](./SECURITY.md)。

## 开源协议

**FtAi-开源金融终端**（FtAi Desktop）采用 [Apache License 2.0](./LICENSE) 开源（插件 SDK `@ftai/plugin-sdk` 与 `@ftai/plugin-host-api` 采用 MIT 协议）；第三方许可声明见 [NOTICE](./NOTICE)。
