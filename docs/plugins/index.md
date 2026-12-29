---
description: 了解 FtAi-开源金融终端（FtAi Desktop）插件能做什么、如何运行、与 DeepSeek Harness 插件的兼容性、目前有哪些限制，以及应该从哪里开始开发。
---

# 插件开发概览

**FtAi-开源金融终端**（FtAi Desktop）是面向金融研究的桌面 AI Agent：用户在会话中提出任务，Agent 调用模型和工具来完成。插件可以扩展它的能力：既可以改变 Agent 的行为，例如给模型增加工具、在工具执行前进行检查；也可以扩展应用的界面，例如增加页面和设置项，或者把模型回复中的数据显示成卡片。

插件是一个 npm 包。用户可以从 FtAi 的插件市场安装，也可以填写包名安装，应用不需要重启。

FtAi 的插件接口有意沿用 DeepSeek Harness（dsh）的写法。如果你写过 dsh 插件，可以直接运用已有的经验，已有的插件也容易移植过来，见[与 DeepSeek Harness 的兼容性](#与-deepseek-harness-的兼容性)。

本文档对应**插件契约 2.5.0**，需要 FtAi Desktop 0.14.12 及以上版本。插件契约约定了插件可以使用的接口和构建产物，它的版本号就是 `@ftai/plugin-sdk` 的版本号。契约 2.4.0 由 FtAi Desktop 0.14.11 实现，更早的版本对应关系见[版本兼容性](./reference/compatibility.md)。如果你的插件是按契约 1.x 编写的，需要迁移后才能继续使用，请阅读[移植指南](./porting.md)。

## 与 DeepSeek Harness 的兼容性

与 DeepSeek Harness 插件尽可能兼容，是 FtAi 插件体系的目标之一。服务、方法和扩展点的名称都尽量沿用 dsh 的叫法，这样你可以用熟悉的方式编写插件，也可以用较小的改动把已有的插件移植过来。

例如，下面是一个只有后端的工具插件。把它从 DeepSeek Harness 移植到 FtAi 时，源码只需要修改两行 import，这个改动可以由 `ftai-migrate-plugin` 自动完成：

```diff
-import type { Context } from '@deepseek-ai/cordis'
-import { defineTool } from '@deepseek-ai/dsh-tools'
+import type { Context } from 'cordis'
+import { defineTool } from '@ftai/plugin-sdk/host'

 export const name = 'acme-weather'
 export const inject = ['tools']

 export function apply(ctx: Context) {
   ctx.tools.register(defineTool({
     name: 'acme_weather_forecast',
     description: 'Look up the weather forecast for a city.',
     parameters: {
       city: { type: 'string', required: true, description: 'City name' },
     },
     output: {
       schema: { type: 'string' },
       render: (_args, value) => [{ type: 'text', text: value }],
     },
     async execute(args, exec) {
       const url = `https://api.example.com/forecast?city=${encodeURIComponent(args.city)}`
       const response = await fetch(url, { signal: exec.signal })
       return await response.text()
     },
   }))
 }
```

其他方面也大多保持一致：

- **插件框架相同。** 两者都基于 Cordis，`apply`、`inject`、`Service`、`ctx.on()`、`ctx.effect()` 和 `ctx.inject()` 的用法相同。
- **工具的写法相同。** 两者都用 `defineTool()` 和 `ctx.tools.register()`。区别是 FtAi 的宿主不校验工具参数，模型漏传参数时 `execute` 也会被调用，所以要自己检查。
- **服务和扩展点同名。** `ctx.tools`、`ctx.systemPrompt`、`ctx.sessions`、`ctx.agents`、`ctx.fs`、`ctx.llm`、`ctx.webServer`、`ctx.credentials` 等服务，以及 `tools/pre-execute`、`tools/post-execute`、`agent/pre-step`、`llm/stream`、`approval/request` 等扩展点，都沿用原来的名称。区别是读取宿主状态改为异步，事件中的对象改为句柄。
- **前后端通信相同。** 两者都用 `TypertRemoteService`、`@Remote`、`RemoteError` 和 `ctx.remote.<命名空间>`。
- **前端都使用 React。** 组件内部的逻辑通常可以保留，要修改的是注册方式：从 `ctx.slots` 改为 `ctx.ftaiFeatures`。
- **包的声明不同。** `dsh.bundle` 和 `dsh.client` 改为 `ftai.host` 和 `ftai.client`，`ftai-migrate-plugin` 可以改写其中的大部分。

目前 FtAi 还不能直接安装 DeepSeek Harness 的包，插件要移植后重新发布到 npm。增加工具、提示词或界面的插件，以及使用会话、子 Agent、沙箱等服务或者介入 Agent 循环的插件，大多可以移植；替换 Agent 的驱动、使用脚本运行时或者覆盖其他插件的插件，目前还没有对应的接口。完整的对照和步骤见 [DeepSeek Harness 插件的兼容与迁移](./deepseek-harness.md)。

## 插件能做什么

插件由两部分组成：运行在 Node.js 中的插件后端和运行在应用窗口中的插件前端，详见[插件如何运行](#插件如何运行)。改变 Agent 行为的能力由插件后端提供：

| 你想做的事                               | 使用的接口                                                 |
| ---------------------------------------- | ---------------------------------------------------------- |
| 让模型调用你的数据或服务                 | [工具](./host.md#给模型提供工具)                  |
| 向模型说明固定的规则或背景               | [系统提示词](./host.md#补充系统提示词)            |
| 针对单个会话增减工具或提示词             | [`agent/created`](./host.md#按会话调整-agent)     |
| 在工具执行前放行、拒绝，或者请求用户审批 | [`tools/pre-execute`](./host.md#在工具执行前把关) |
| 经用户授权后代答审批或切换对话的权限     | [代答审批](./host.md#代答审批)                    |
| 在会话中保存插件自己的状态               | [插件记录与会话投影](./host.md#在会话中保存状态)  |
| 读写用户的文件，并让改动显示在改动面板中 | [`ctx.fs`](./host.md#读写文件)                    |
| 在插件内部调用模型，或者接入新的模型服务 | [`ctx.llm`](./host.md#调用模型)                   |

插件后端还可以创建会话并驱动 Agent、注册 Agent 预设、读取历史会话、修改工具结果、改写系统提示词和模型输出、注册后端斜杠命令和 Skill、在沙箱中执行命令、接收 Webhook，以及保存自己的数据和配置，完整的清单见[宿主服务与扩展点](./reference/host-services.md)。拦截工具调用、代答审批等敏感接口要先在 `package.json` 中声明，见[能力声明与授权](./capabilities.md)。

扩展界面的能力由插件前端提供：

| 你想做的事                               | 使用的挂载点                                                    |
| ---------------------------------------- | --------------------------------------------------------------- |
| 把模型回复中的数据显示成卡片             | [`markdownBlocks`](./ui.md#把工具结果显示成卡片)       |
| 增加与聊天并列的页面                     | [`view`](./ui.md#增加页面)                             |
| 增加设置页                               | [`settings`](./ui.md#增加设置页)                       |
| 在右侧栏增加标签                         | [`sidePanelTab`](./ui.md#增加右侧栏标签)               |
| 增加菜单命令和快捷键                     | [`commands`](./ui.md#增加菜单命令和快捷键)             |
| 增加输入框斜杠命令                       | [`slashCommands`](./ui.md#增加斜杠命令)                |
| 在输入框旁增加控件，或者在发送前进行检查 | [`composer`](./ui.md#扩展输入框)                       |
| 显示横幅、弹窗或会话提示                 | [`banner`、`overlay` 等](./ui.md#横幅、浮层与其他位置) |

前端需要直接读取或操作后端的数据时，可以调用后端的 [Remote 方法](./remote.md)。

## 插件如何运行

一个插件最多包含两部分。它们写在同一个 npm 包里，一起安装、启用和卸载。你也可以只写其中一部分。

- **插件后端**运行在 FtAi 启动的 Node.js 进程中，这个进程称为**插件进程**，由用户安装的所有插件共用。后端的写法遵循 Cordis 插件框架，这一点与 DeepSeek Harness 相同，`ctx`、`inject`、`ctx.effect()` 都来自它。
- **插件前端**是一组 React 组件，运行在应用窗口中。它向应用注册一份功能定义，应用再把其中的组件放到导航栏、设置页、聊天区等位置。

Agent 和会话由 FtAi 的核心部分管理，文档中称之为**宿主**。插件后端通过宿主提供的服务注册工具、监听事件。

```mermaid
flowchart TD
  front["插件前端<br/>（应用窗口）"]
  host["宿主：Agent 与会话"]
  back["插件后端<br/>（插件进程）"]

  front -- Remote 调用 --> host
  host -- 模型回复 --> front
  host -- 调用工具 / 转发 Remote --> back
  back -- 注册工具、监听事件 --> host
```

前端和后端位于不同的进程，不能相互引用运行时代码，只能共用类型。它们之间有两种通信方式：

- **Remote 调用**：前端直接调用后端的方法，适合按钮、表单这类由界面发起的操作。
- **通过模型回复传递**：工具结果带上一个代码块，模型把它写进回复，前端再把它渲染成卡片。结果会保留在会话中。

## 开发流程

开发插件通常包含以下步骤。[快速开始](./quickstart.md)会引导你完成整个流程。

1. 用 `ftai-create-plugin` 生成项目，模板里已经包含工具、Remote 服务、设置页和卡片的示例。
2. 修改代码，运行 `pnpm build` 构建。
3. 在应用中安装试用：让 FtAi 的 Agent [直接安装](./develop.md)，或者发布到本机的 npm 源再从「插件」页面安装。
4. 用 `pnpm publish --access public` 发布到 npm，用户就可以按包名安装了。

你需要 Node.js 22 和 pnpm，并且熟悉 TypeScript。如果要写插件前端，还需要了解 React。本文档的命令在 Node.js 22 和 pnpm 11 上验证过。

## 目前的限制

以下能力在插件契约 2.5.0 中还没有提供，规划插件时请先确认是否需要它们：

- 脚本运行时，例如 Code mode 和 `run_code`。
- 替换 Agent 的驱动，或者替换内置的搜索、抓取、Skill 和子 Agent 的提供方。
- 修改其他插件的配置或开关。
- 读取当前用户的身份。

完整的清单见[尚未提供的能力](./reference/host-services.md#尚未提供的能力)。

移植 DeepSeek Harness 插件之前，请先[评估插件依赖的能力](./deepseek-harness.md#评估能否迁移)。

## 安全须知

> [!WARNING]
> **插件没有沙箱**
>
> 插件拥有与 FtAi 相同的权限。插件后端可以使用 Node.js 的全部能力，所有插件共用一个进程；插件前端与应用运行在同一个页面中。插件上架插件市场前经过人工审核，但审核不改变插件拥有的权限，用户应当只安装信任的作者发布的插件。

[能力声明](./capabilities.md)让用户知道插件会使用哪些敏感接口，代答审批、切到完全访问、使用用户的 FTShare 订阅这三项危险操作还要用户按插件授权。它只约束宿主提供的接口，不是隔离。

作为插件作者，请不要把密钥写进日志或工具结果，只声明真正需要的能力，也不要为插件之外的操作请求用户审批。

## 接下来读什么

- 第一次开发插件：从[快速开始](./quickstart.md)开始，把示例插件装进自己的应用中试用。
- 让 FtAi 的 Agent 编写和调试插件：阅读[在 FtAi 中开发插件](./develop.md)。
- 已经写过 DeepSeek Harness 插件：阅读[兼容与迁移](./deepseek-harness.md)，了解两者的差异，并把已有的插件移植过来。
- 用 AI 编程助手开发：把[文档入口和项目规范](./agents.md)交给它。
- 升级按契约 1.x 开发的插件：阅读[移植指南](./porting.md)。
- 写具体功能：阅读[插件后端](./host.md)、[插件前端](./ui.md)和[前后端通信](./remote.md)。用到敏感接口时，阅读[能力声明与授权](./capabilities.md)。
- 发布插件：阅读[发布与安装](./publish.md)。
- 遇到错误：在[故障排查](./troubleshooting.md)中按提示文字查找。
- 查接口：参考部分列出了 [package.json](./reference/manifest.md)、[宿主服务与扩展点](./reference/host-services.md)、[挂载点](./reference/slots.md)、[应用组件与 API](./reference/app-api.md)、[SDK 与命令行工具](./reference/sdk.md)和[版本兼容性](./reference/compatibility.md)。
