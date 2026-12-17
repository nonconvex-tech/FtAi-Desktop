---
description: 让 Claude Code、Codex、Cursor 等 AI 编程助手读取插件文档，在仓库中配置项目规范，并按清单验收它的工作。
---

# 使用 AI 编程助手开发

Claude Code、Codex、Cursor 等 AI 编程助手可以直接读取这份文档，按它生成、修改和构建插件。要得到可靠的结果，需要做好三件事：让它读到文档，让它知道项目规范，并给出明确的完成标准。

FtAi 自己的 Agent 自带这些文档和规范，还能把插件装进当前应用调试，见[在 FtAi 中开发插件](./develop.md)。

## 让它读到文档

本站提供所有文档的 Markdown 原文：

| 地址                                      | 内容                                                                |
| ----------------------------------------- | ------------------------------------------------------------------- |
| `https://ftai.chat/desktop/llms.txt`      | 文档索引，列出每页的标题、简介和原文地址                            |
| `https://ftai.chat/desktop/llms-full.txt` | 全部文档合并成的一个文件，适合一次读完                              |
| 页面地址加上 `.md`                        | 单个页面的原文，例如 `https://ftai.chat/desktop/docs/plugins/ui.md` |

接口的准确定义在 SDK 的类型声明中，位于 `node_modules/@ftai/plugin-sdk/lib/*.d.ts`。文档与类型声明不一致时，以类型声明为准。

## 在仓库中写明项目规范

把下面的内容保存为插件仓库根目录的 `AGENTS.md`，AI 编程助手开始工作时就会读取它。Claude Code 读取的是 `CLAUDE.md`，可以在其中写一行 `@AGENTS.md` 引用这个文件。

```markdown
# FtAi 插件开发规范

这个仓库是一个 FtAi-开源金融终端（FtAi Desktop）插件，遵循插件契约 2.5。开始工作前，请先阅读 https://ftai.chat/desktop/llms-full.txt。文档与 `node_modules/@ftai/plugin-sdk/lib/*.d.ts` 不一致时，以类型声明为准。

## 项目结构

- `src/index.ts` 是插件后端的入口，运行在 Node.js 中，是一个 Cordis 插件。
- `src/client/index.ts` 是插件前端的入口，使用 React 18.3.1。
- `src/types.ts` 只放前后端共用的类型。前后端之间只能用 `import type` 相互引用。
- 每次修改后都要运行 `pnpm build`，并确保构建通过。

## package.json

- `ftai.contract` 写成 `^X.Y.Z`，取能够提供插件所用全部接口的最低版本。
- `ftai.capabilities` 列出用到的敏感能力（`tools.intercept`、`approval.observe`、`prompt.rewrite`、`llm.rewrite`、`permissions.set`、`credentials.shared`、`web.routes`、`sessions.history`、`presets.register`、`permissions.full-access`、`approval.answer`、`ftshare.token`），只列实际用到的，名称不能写错。
- `ftai.host` 是 `./lib/index.js`，`ftai.client.entry` 是 `./lib/client.js`。
- `ftai.client.external` 按使用情况声明 `@ftai/client-app` 和 `@ftai/client-react`。
- `@ftai/plugin-sdk`、`cordis`、`react`、`react-dom` 和前端打包的库写在 `devDependencies` 中。
- 后端运行时用到的第三方库写在 `dependencies` 中，不能带安装脚本。

## 插件后端

- 宿主接口从 `@ftai/plugin-sdk/host` 引入，`Context` 从 `cordis` 引入。
- 不要引入 `@deepseek-ai/*` 包，也不要写 `dsh` 字段和 `cordis.patch.yml`。这些是 DeepSeek Harness 的写法，FtAi 不支持。
- 只依赖 https://ftai.chat/desktop/docs/plugins/reference/host-services.md 的服务清单中的服务。不要在 `inject` 中写 `pluginRemote`，否则插件会一直等待。
- 入口有默认导出时，`inject` 必须写成类的静态字段。
- 工具名、提示词名称、服务名和记录类型都要带插件 id 前缀。
- 宿主不校验工具参数，`execute` 要自行检查。`parameters` 不支持 `minLength`、`minimum`、`pattern`、`format`，注册时会抛出错误。`output` 是必填字段，`render` 只能返回文本块和图片块。
- 工具结果只放数据，对展示方式的要求写在 `description` 中。
- 只对一个会话生效的工具和提示词，在 `agent/created` 中注册到 `agent.ctx`。
- 定时器和连接放在 `ctx.effect()` 中创建。其他通过 `ctx` 完成的注册会自动注销。
- 读取宿主状态的方法是异步的，`stateOf()` 和 `appendPluginRecord()` 都要 `await`。
- 需要用户确认时，写 `needsApproval: true`，或者在 `tools/pre-execute` 中返回 `{ kind: 'ask', reason }`。
- 使用敏感接口之前，先在 `ftai.capabilities` 中声明对应的能力，否则注册或调用会报 `plugin/capability-not-declared`。代答审批和切到完全访问还要用户授权：未授权时代答不生效，切到完全访问会以 `permission/full-access-not-allowed` 失败，代码要处理这种情况，不要反复请求。
- 拦截类监听器失败时按「没有表态」处理。必须生效的拦截在注册时写 `{ failClosed: true }`。
- 写文件用 `ctx.fs.writeBytes(target, bytes, { execution: exec })`。

## Remote 服务

- 服务继承 `TypertRemoteService`，从 `ftai.host` 指向的入口导出，并在构造函数中写 `super(ctx, '<服务名>')`，服务名是字符串字面量。
- 参数和返回值必须是 JSON 能够表示的值。
- 失败时抛出 `new RemoteError(code, message, details)`，错误码写成 `<插件 id>/<原因>`，并在 `src/types.ts` 中登记到 `RemoteErrorDetailsMap`。
- 方法名不要使用 `remove`、`has`、`install`，它们是前端命名空间对象自身的成员。
- 后端失败不会让前端的调用抛出异常，结果是 `{ ok: true, value }` 或 `{ ok: false, error }`。
- 使用命名空间的代码放进 `ctx.inject(['remote.<命名空间>'], …)`，不要写进顶层 `inject`。

## 插件前端

- 用 `ctx.ftaiFeatures.register()` 注册功能，功能 id 使用插件 id。
- 不创建 React 根节点。组件不持有 `ctx`，由 `apply` 中的工厂函数创建。
- 状态在 `apply` 中创建，用 `ctx.effect` 释放，组件用 `useSyncExternalStore` 订阅。旧调用的结果不能覆盖新状态。
- 文案用 `createMessageScope()` 创建，同时提供 `zh-CN` 和 `en-US`。组件中通过 `useMessages()` 取得文案。`@`、`{`、`}`、`|` 作为普通字符时要转义。
- 状态影响 `label`、`available` 等取值函数时，调用 `ctx.ftaiFeatures.invalidate()`。
- 样式写在 CSS 文件中，类名带插件 id 前缀，颜色和圆角只用 `@ftai/plugin-sdk/tokens` 列出的变量，不用 Tailwind 类。
- 图标使用 `@tabler/icons-react`。设置页由 `SettingsPage`、`SettingsGroup`、`SettingsRow` 组成。
- 卡片的 `parse` 要检查必需字段的类型，不符合时返回 `null`，多余的字段可以忽略。卡片在历史会话中也会挂载，挂载时不要执行有副作用的操作。

## TypeScript

- 相对路径的引用要带后缀，例如 `./types.ts`、`./Views.tsx`。
- 只引用类型时使用 `import type`。
- 编译选项开启了 `strict`、`noUncheckedIndexedAccess` 和 `exactOptionalPropertyTypes`。
```

## 给出明确的任务

布置任务时，请说明要实现的功能、用到的挂载点或服务，以及如何判断完成。例如：

```text
在这个插件中增加查询天气的工具 acme_weather_forecast，参数是城市名，数据来自 https://api.example.com/forecast。
工具结果通过 acme-weather-card 代码块显示成卡片，卡片上有城市、最高气温和最低气温，还有一个通过 Remote 服务重新查询的「刷新」按钮。
界面文案同时提供中文和英文。
完成标准：pnpm build 通过；npm pack --dry-run 列出了 lib/index.js、lib/client.js 和 lib/remote.js。
```

## 验收它的工作

请 AI 编程助手在交付前逐项核对：

- [ ] `pnpm build` 通过，没有类型错误。
- [ ] `npm pack --dry-run` 列出的文件符合 [package.json](./reference/manifest.md#导出和发布的文件) 的要求。
- [ ] `ftai.contract` 声明的版本能够提供插件用到的全部接口。
- [ ] `ftai.capabilities` 与代码实际用到的敏感接口一致，见[能力声明与授权](./capabilities.md)。
- [ ] 新增的工具名、代码块语言标识和 Remote 命名空间都带插件 id 前缀。
- [ ] 新增的界面文案同时提供了中文和英文。
- [ ] 前端只从 `@ftai/plugin-sdk/app` 引用应用的运行时代码，也没有使用 Tailwind 类。
- [ ] 后端只注入了[服务清单](./reference/host-services.md#服务清单)中的服务。
- [ ] 代码和 `package.json` 中没有 `@deepseek-ai/` 的引用。迁移 DeepSeek Harness 插件时，可以使用[这份任务说明](./deepseek-harness.md#让-ai-编程助手完成迁移)。

构建通过不代表插件能在应用中正常工作。AI 编程助手完成后，请按[快速开始](./quickstart.md#在本机安装试用)的步骤把插件安装到本机的 FtAi 中试用。
