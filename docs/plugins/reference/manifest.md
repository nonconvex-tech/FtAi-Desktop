---
description: 插件 package.json 各字段的含义，包括契约版本、能力声明和多个入口，依赖的写法，以及不使用 Remote 服务、只有后端或只有前端时需要做的修改。
---

# package.json

`package.json` 决定 FtAi 能否安装插件，以及如何加载插件。本页对应插件契约 2.5.0。下面是模板为 `@acme/hello` 生成的完整内容：

```json
{
  "name": "@acme/hello",
  "description": "FtAi Desktop 插件模板：后端注册一个工具并提供 Remote 服务，前端把工具结果渲染为卡片并调用 Remote 服务",
  "version": "0.1.0",
  "type": "module",
  "main": "lib/index.js",
  "exports": {
    ".": { "types": "./lib/index.d.ts", "default": "./lib/index.js" },
    "./types": { "types": "./lib/types.d.ts", "default": "./lib/types.js" },
    "./remote": { "types": "./lib/remote.d.ts", "default": "./lib/remote.js" },
    "./package.json": "./package.json"
  },
  "files": ["lib", "locale"],
  "ftai": {
    "contract": "^2.5.0",
    "host": "./lib/index.js",
    "capabilities": [],
    "client": {
      "entry": "./lib/client.js",
      "external": ["@ftai/client-app", "@ftai/client-react"]
    }
  },
  "scripts": {
    "build": "tsc -p tsconfig.json && ftai-plugin-remote && tsc -p tsconfig.client.json && vite build"
  },
  "devDependencies": {
    "@ftai/plugin-sdk": "^2.5.0",
    "@types/node": "^24.9.0",
    "@types/react": "18.3.31",
    "@types/react-dom": "18.3.7",
    "react": "18.3.1",
    "react-dom": "18.3.1",
    "typescript": "~6.0.3",
    "vite": "^8.3.6",
    "@tabler/icons-react": "3.46.0",
    "cordis": "4.0.0-rc.12"
  },
  "peerDependencies": {
    "react": "18.3.1",
    "react-dom": "18.3.1"
  }
}
```

## `ftai` 字段

`ftai` 字段表明这个包是 FtAi 插件，并声明前后端的入口。`contract` 必须填写，`host` 和 `client` 至少要有一个，否则这个包不会被识别为插件。

| 字段                   | 说明                                                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `ftai.contract`        | 插件要求的契约版本，只接受 `^X.Y.Z`，取能够提供插件所用全部接口的最低版本，见[版本兼容性](./compatibility.md)      |
| `ftai.host`            | 插件后端的入口，是包内的相对路径。只有前端的插件不写                                                                                  |
| `ftai.capabilities`    | 契约 2.3.0 起：插件用到的敏感能力，字符串列表，见[能力声明与授权](../capabilities.md)。`ftai.contract` 低于 `^2.3.0` 时不读取 |
| `ftai.plugins`         | 契约 2.1.0 起，可选：同一个包里还要加载的其他 Cordis 插件，见[加载多个插件](#加载多个插件)                                            |
| `ftai.client.entry`    | 插件前端的入口，固定为构建产物 `./lib/client.js`。只有后端的插件不写 `ftai.client`                                                    |
| `ftai.client.external` | 前端使用的应用共享模块。用到 React 时写 `@ftai/client-react`，用到 `@ftai/plugin-sdk/app` 时写 `@ftai/client-app`                     |

`ftai.client.external` 只能列出当前 FtAi 提供的模块。列出其他模块时，插件既无法安装，也不会加载。

`ftai.capabilities` 不是字符串列表，或者其中有当前 FtAi 不认识的名称时，插件无法安装。

FtAi 不读取 `dsh` 字段（包括 `dsh.bundle` 和 `dsh.client`）、`engines.dsh` 和 `cordis.patch.yml`，只有这些声明的包不会被识别为插件。见 [DeepSeek Harness 插件的兼容与迁移](../deepseek-harness.md)。

### 加载多个插件

一个包默认只有 `ftai.host` 这一个后端入口。如果同一个包里还有其他 Cordis 插件要一起加载，把它们写进 `ftai.plugins`：

```json
{
  "ftai": {
    "contract": "^2.5.0",
    "host": "./lib/index.js",
    "plugins": [{ "entry": "./lib/alerts.js", "config": { "interval": 60 } }]
  }
}
```

- `entry` 是包内的相对路径，`config` 可选，按那个模块自己导出的 `Config` 校验后传给它。插件自己的配置文档（`ctx.settings`）只对 `ftai.host` 这一行生效。
- 这些入口都属于这个插件：与 `ftai.host` 一起加载、一起停用和卸载，任何一行加载失败，整个插件都加载失败。
- 它们只能加载本包的模块，不能修改其他插件的配置或开关。

## 基本字段

| 字段                   | 说明                                                        |
| ---------------------- | ----------------------------------------------------------- |
| `name`                 | npm 包名，可以带作用域，用户按它安装插件                    |
| `description`          | npm 上显示的说明。FtAi 中显示的说明来自 `locale/`，不是这里 |
| `version`              | 遵循 semver。用户可以填写 `<包名>@<版本>` 安装指定版本      |
| `type`                 | 必须是 `module`，因为插件后端是 ESM                         |
| `main`、`exports["."]` | 插件后端的入口，应与 `ftai.host` 一致                       |

## 导出和发布的文件

`exports` 决定其他代码能引用包里的哪些文件：

| 导出             | 指向            | 何时需要                                                             |
| ---------------- | --------------- | -------------------------------------------------------------------- |
| `.`              | `lib/index.js`  | 有插件后端时                                                         |
| `./types`        | `lib/types.js`  | 前后端共用类型时，前端以 `import type` 引用它                        |
| `./remote`       | `lib/remote.js` | 使用 Remote 服务时，前端引用它的类型，FtAi 从中读取方法的参数 schema |
| `./package.json` | `package.json`  | 始终需要                                                             |

`lib/client.js` 由 `ftai.client.entry` 声明，不需要写进 `exports`。

`files` 决定发布的内容，必须包含 `lib` 和 `locale`。npm 会自动带上包根目录的 `README.md`，FtAi 在插件详情页显示它，模板自带的是一份需要替换的空壳，见[发布前检查](../publish.md#发布前检查)。模板中的 `DEVELOPMENT.md` 是给开发者看的说明，不在 `files` 中，不会发布。

## 插件的说明文字

包中的 `locale/zh-CN.json` 和 `locale/en.json` 提供插件的名称和说明，文件名是语言 id：

```json
{ "meta": { "title": "计数示例", "description": "展示 React 插槽、私有文案、偏好和插件生命周期。" } }
```

FtAi 在侧栏的「插件」页面显示当前语言的 `meta.title` 和 `meta.description`。`locale` 目录只需要写进 `files`，不需要写进 `exports`。

从契约 2.2.0 起，在插件的数据目录（`ctx.localInstall.dataDir`）中保存用户数据的插件，还要写 `meta.data`：用一个名词短语说明这些数据是什么，例如 `"你的设计与项目"`、`"your designs and projects"`。用户卸载插件时，确认框中的「同时删除…」选项按它显示；不写时显示「它保存的数据」。

## 依赖

写在 `dependencies` 中的包会随插件一起安装，`devDependencies` 中的包不会，`peerDependencies` 的情况见本节末尾。请按用途选择写在哪里：

| 用途                     | 写在哪里                                                               | 示例                                                     |
| ------------------------ | ---------------------------------------------------------------------- | -------------------------------------------------------- |
| SDK 和上游框架           | `devDependencies`，不能打包进产物。`cordis` 的版本取 SDK 要求的版本    | `@ftai/plugin-sdk`、`cordis`                             |
| React                    | `devDependencies`，版本固定为 18.3.1，只用于类型检查，运行时由应用提供 | `react`、`react-dom`、`@types/react`、`@types/react-dom` |
| 前端打包进产物的库       | `devDependencies`，只在构建时使用                                      | `@tabler/icons-react`、组件库、状态库                    |
| 构建工具                 | `devDependencies`                                                      | `typescript`、`vite`、`@types/node`                      |
| 后端运行时使用的第三方库 | `dependencies`                                                         | 任何不需要与宿主共享实例的库                             |

> [!WARNING]
> **不要打包 `cordis` 和 SDK**
>
> 插件进程和应用窗口中，`cordis` 和宿主接口都只能有一份。运行时，插件对它们的引用会解析到 FtAi 自带的那一份。如果打包了第二份，调用宿主会失败，注册也会落到错误的上下文中。

写在 `dependencies` 中的包同样要通过[安装时的检查](../publish.md#安装时的检查)，也受 24 小时版本冷却的限制，并且不能带安装脚本。

模板的 `peerDependencies` 声明了 React，安装时可能会把 React 多装一份到插件目录。这不影响运行，运行时使用的仍是应用共享的 React。

前端打包进产物的第三方包会记录在 `lib/client.packages.json` 中，用于生成许可声明。

## 不使用 Remote 服务

如果前后端只通过模型回复通信，请从模板生成的项目中删除以下内容，否则 `ftai-plugin-remote` 会报错：

- `exports` 中的 `./remote`。
- 构建脚本中的 `ftai-plugin-remote`。
- 后端的 `TypertRemoteService` 服务类和 `@Remote` 方法。把入口改写成导出 `apply` 函数的形式，见[入口](../host.md#入口)。
- 前端调用 Remote 服务的代码，即 `ctx.inject(['remote.<命名空间>'], …)` 和 `src/client/remote.ts`，以及 `inject` 中的 `remote`。

## 只有后端

在上一节的基础上，再删除以下内容，构建脚本就只剩下 `tsc -p tsconfig.json`：

- `ftai.client`。
- `src/client/`、`vite.config.ts` 和 `tsconfig.client.json`。
- 构建脚本中的 `tsc -p tsconfig.client.json` 和 `vite build`。
- `devDependencies` 中的 `vite`、`react`、`react-dom`、`@types/react`、`@types/react-dom`、`@tabler/icons-react`，以及整个 `peerDependencies`。

## 只有前端

只有前端的插件不需要后端入口。在[不使用 Remote 服务](#不使用-remote-服务)的基础上，再删除以下内容，构建脚本就变成 `tsc -p tsconfig.client.json && vite build`：

- `ftai.host`、`main` 和 `exports` 中的 `.`。
- `src/index.ts` 和 `tsconfig.json`。
- `src/types.ts` 和 `exports` 中的 `./types`。

`ftai.contract` 和 `ftai.client` 仍然要保留。
