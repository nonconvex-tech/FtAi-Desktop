---
description: "@ftai/plugin-sdk 的入口模块、三个命令行工具、前端构建预设和编译选项。"
---

# SDK 与命令行工具

`@ftai/plugin-sdk` 只在开发和构建时使用，请写在 `devDependencies` 中。它的版本号就是插件契约的版本号，本页对应 2.5.0。手动安装时请写明大版本：

```bash
pnpm add -D @ftai/plugin-sdk@2
```

## 入口模块

| 入口                                    | 内容                                                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `@ftai/plugin-sdk/host`                 | 插件后端的接口：宿主服务和扩展点的类型、`defineTool`、`deferredToolIndex`、插件记录、`TypertRemoteService`、`@Remote`、`RemoteError`           |
| `@ftai/plugin-sdk/remote`               | 前端调用 `ctx.remote` 时的类型：命名空间表、`RemoteResult`、流和 `$stream`。只有类型                                      |
| `@ftai/plugin-sdk/app`                  | 应用提供的 React 组件和 API，全部是具名导出，见[应用组件与 API](./app-api.md)                          |
| `@ftai/plugin-sdk/features`             | 挂载点的类型、文案作用域和 `ctx.ftaiFeatures`，见[挂载点](./slots.md)。只有类型，用 `import type` 引用 |
| `@ftai/plugin-sdk/tokens`               | 设计 token 清单 `DESIGN_TOKENS`，见[样式](../ui.md#样式)                                                          |
| `@ftai/plugin-sdk/vite`                 | 前端构建预设 `defineClientConfig`                                                                                         |
| `@ftai/plugin-sdk/tsconfig.host.json`   | 后端的编译选项                                                                                                            |
| `@ftai/plugin-sdk/tsconfig.client.json` | 前端的编译选项                                                                                                            |

本站的参考文档与 SDK 同步维护。两者不一致时，以 `node_modules/@ftai/plugin-sdk/lib/*.d.ts` 中的类型声明为准。

## `ftai-create-plugin`

根据模板生成一个同时包含前后端的插件项目：

```bash
npx --package=@ftai/plugin-sdk@2 ftai-create-plugin <目录> --name <包名> [--id <插件 id>] [--sdk <版本范围>]
```

| 参数     | 说明                                                                                  |
| -------- | ------------------------------------------------------------------------------------- |
| `<目录>` | 生成项目的目录，必须不存在或者为空                                                    |
| `--name` | npm 包名，可以带作用域，必须全部小写                                                  |
| `--id`   | 插件 id，只能使用小写字母、数字和单个连字符，以字母开头。默认取包名去掉作用域的部分   |
| `--sdk`  | 写入 `devDependencies` 的 `@ftai/plugin-sdk` 版本范围，默认是当前 SDK 版本的 `^` 范围 |

命令会把模板中的包名和标识替换成新插件的值，并把当前 SDK 的版本写入 `ftai.contract`。从 SDK 2.3.0 起，生成的 `package.json` 还带有空的 `ftai.capabilities`，用到敏感接口时请补上，见[能力声明与授权](../capabilities.md)。生成的目录中，`README.md` 是插件详情页显示的说明，发布前要换成自己的；`DEVELOPMENT.md` 是给开发者看的说明，不会发布。以插件 id `acme-hello` 为例，生成的标识如下：

| 标识                    | 值                 | 规则                 |
| ----------------------- | ------------------ | -------------------- |
| 功能 id                 | `acme-hello`       | 与插件 id 相同       |
| 卡片的语言标识          | `acme-hello-card`  | 插件 id 加后缀       |
| 工具名                  | `acme_hello_greet` | 连字符换成下划线     |
| 服务名、Remote 命名空间 | `acmeHello`        | 驼峰形式             |
| 插件类名                | `AcmeHello`        | 首字母大写的驼峰形式 |

## `ftai-plugin-remote`

读取后端源码，根据 `@Remote` 方法生成 Remote 调用描述。这个命令要在 `tsc` 之后运行，不写包目录时使用当前目录：

```bash
ftai-plugin-remote [包目录]
```

| 生成的文件        | 用途                                                                  |
| ----------------- | --------------------------------------------------------------------- |
| `lib/remote.d.ts` | 前端调用 `ctx.remote.<命名空间>` 时使用的类型                         |
| `lib/remote.js`   | 各方法的参数 schema，后端注册命名空间时交给宿主，用于在调用前检查参数 |

运行这个命令的前提是：`package.json` 声明了 `ftai.host` 和 `./remote` 导出；后端有继承 `TypertRemoteService` 的服务类，并从 `ftai.host` 指向的入口导出；命名空间写成 `super(ctx, '<服务名>')` 的字符串字面量，或者写在选项的 `namespace` 中。

## `ftai-migrate-plugin`

把按旧版契约编写的插件改写成 2.x 的写法，不写包目录时使用当前目录。多次运行的结果相同，`--help` 显示用法：

```bash
ftai-migrate-plugin [包目录]
```

它完成以下改写：

- 后端和 Remote 服务中可以确定的部分直接改写，包括更换 import、给变为异步的读取加上 `await`、去掉会话 id 等品牌类型的包装，以及给提示词段落补上旧版的默认值。
- 无法确定的地方插入 `TODO(ftai-sdk-2)` 注释，写明情况和改法。
- 改写 `package.json`，写入当前 SDK 的 `ftai.contract`。`package.json` 中还没有 `ftai.capabilities` 时，按源码列出用到的能力写进去，并在结束时打印这份清单。这份清单是草稿，需要逐项核对，见[迁移已有的插件](../capabilities.md#迁移已有的插件)。

它只改写 `src/` 下的 TypeScript 源码。手写 JavaScript、没有 `src/` 的插件只改写 `package.json`，并列出仍然引用旧包的文件，需要按对照表手工修改。插件前端需要手工改写。用法见[移植指南](../porting.md)。这个命令是为契约 1.x 的插件设计的，用在 DeepSeek Harness 插件上时主要改写 import，完整的做法见[兼容与迁移](../deepseek-harness.md#迁移步骤)。

## 构建预设 `defineClientConfig`

插件前端的 Vite 配置只有两行：

```ts
import { defineClientConfig } from '@ftai/plugin-sdk/vite'

export default defineClientConfig(import.meta.dirname)
```

这个预设会完成以下工作：

- 入口固定为 `src/client/index.ts`，产物是单个文件 `lib/client.js`，同时生成 sourcemap 和 `lib/client.packages.json`（打包进产物的第三方包清单）。
- 把 `react`、`react/jsx-runtime`、`react/jsx-dev-runtime`、`react-dom` 和 `react-dom/client` 留给应用共享的 `@ftai/client-react`。
- 把 `@ftai/plugin-sdk/app` 转为请求应用的实现 `@ftai/client-app`。
- 把 `cordis` 留给应用共享的那一份，这个模块不需要写进 `external`。
- 把样式打包进产物，插件加载时注入页面，停用时移除。

其他第三方包都会打包进产物。但是，未声明的 `@ftai/*` 包和 `react`、`react-dom` 未公开的子路径不能打包，否则运行时会多出一份实例，因此预设遇到它们的运行时引用时会直接报错。如果只是引用类型，请改用 `import type`。

需要调试时，可以运行 `vite build --mode development`，产物会使用开发版的运行时和组件。

## 编译选项

插件的 tsconfig 继承 SDK 提供的两份编译选项。后端的 `tsconfig.json` 负责编译，前端的 `tsconfig.client.json` 只做类型检查：

::: code-group

```jsonc [tsconfig.json]
{
  "extends": "@ftai/plugin-sdk/tsconfig.host.json",
  "compilerOptions": { "rootDir": "src", "outDir": "lib" },
  "include": ["src"],
  "exclude": ["src/client"]
}
```

```jsonc [tsconfig.client.json]
{
  "extends": "@ftai/plugin-sdk/tsconfig.client.json",
  "include": ["src/client"]
}
```

:::

这两份选项对写法有以下影响：

- 都开启了 `strict`、`noUncheckedIndexedAccess` 和 `exactOptionalPropertyTypes`。
- 都开启了 `verbatimModuleSyntax`，只引用类型时必须写 `import type`。
- 相对路径的引用要带后缀，例如 `./types.ts`，编译后端时后缀会被改写成 `.js`。
- 后端不包含 DOM 类型，前端包含。
- 前端使用 `react-jsx`，并开启了 `resolveJsonModule`，可以直接引用 `locale/*.json`。
