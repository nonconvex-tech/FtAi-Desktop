---
description: 用官方模板生成一个插件，发布到本机的 npm 源并安装到 FtAi-开源金融终端（FtAi Desktop）中试用，再修改代码并重新安装。
---

# 快速开始

本页引导你生成一个示例插件，把它安装到 **FtAi-开源金融终端**（FtAi Desktop）中试用，然后修改一处代码并重新安装。整个过程不需要向公共 npm 发布任何内容。

开始之前，请确认：

- 已安装 Node.js 22 和 pnpm（本页的命令在 Node.js 22 和 pnpm 11 上验证过）。
- 已安装 FtAi Desktop 0.14.12 或更高版本，它实现插件契约 2.5.0。模板生成的插件声明 `"contract": "^2.5.0"`，在更早的版本上无法安装，各版本的对应关系见[版本兼容性](./reference/compatibility.md)。

## 生成项目

运行以下命令，生成一个包名为 `@acme/hello` 的插件，然后安装依赖并构建：

```bash
npx --package=@ftai/plugin-sdk@2 ftai-create-plugin acme-hello --name @acme/hello
```

```bash
cd acme-hello
```

```bash
pnpm install
```

```bash
pnpm build
```

> [!TIP]
> **请保留 `@2`**
>
> `@2` 指定契约 2.x 的 SDK。按契约 1.x 生成的插件不能在当前版本的 FtAi 上加载。

构建成功后，`lib/` 目录中会出现 `index.js`（插件后端）、`remote.js`（Remote 调用描述）和 `client.js`（插件前端）等文件。`lib/` 和 `locale/` 就是最终发布的内容。

插件 id 是插件各类标识共用的短名称，`package.json` 中没有对应的字段。它默认取包名去掉作用域的部分，所以这个插件的 id 是 `hello`。工具名、卡片的语言标识和 Remote 命名空间都由 id 生成，分别是 `hello_greet`、`hello-card` 和 `hello`。这些标识在所有插件之间必须唯一。正式开发时，建议用 `--id` 指定一个带前缀的 id，例如 `--id acme-hello`。

## 认识项目结构

模板同时包含插件后端和插件前端：

```text
acme-hello
├── src
│   ├── index.ts           # 插件后端：注册工具，提供 Remote 服务
│   ├── types.ts           # 前后端共用的类型
│   └── client             # 插件前端
│       ├── index.ts       # 前端入口：注册功能、创建状态和文案
│       ├── Views.tsx      # 设置页和卡片组件
│       ├── card.ts        # 解析卡片代码块
│       ├── remote.ts      # 调用 Remote 方法的状态管理
│       ├── counter.ts     # 计数状态和本机偏好
│       ├── style.css      # 样式
│       └── i18n           # 中文和英文文案
├── locale                 # 「插件」页面显示的名称和说明
├── README.md              # 插件详情页显示的说明，发布前要换成自己的
├── DEVELOPMENT.md         # 给开发者看的说明，不会发布
├── package.json           # ftai 字段声明插件的入口、版本要求和能力
├── tsconfig.json          # 后端的编译选项
├── tsconfig.client.json   # 前端的类型检查选项
└── vite.config.ts         # 前端的构建配置
```

这个插件演示了前后端的两种通信方式。模型调用工具 `hello_greet` 后，结果中带有一个 `hello-card` 代码块，模型把它写进回复，前端再把它显示成卡片。卡片上的「再问候一次」按钮则通过 Remote 服务直接调用后端，不经过模型。

## 在本机安装试用

从「插件」页面安装时，FtAi 只从 npm 源安装插件，不支持加载本地目录。为了避免发布到公共 npm，我们在本机启动一个 npm 源，让 FtAi 从这里安装。下面使用 [Verdaccio](https://verdaccio.org/)。

> [!TIP]
> **让 FtAi 的 Agent 安装**
>
> FtAi 的 Agent 也可以直接把打包好的插件装进当前应用，不需要本机 npm 源，也不需要重启应用，见[在 FtAi 中开发插件](./develop.md)。

**第一步：启动本机 npm 源。** 另开一个终端运行以下命令并保持运行，它默认监听 `http://localhost:4873/`：

```bash
npx verdaccio
```

**第二步：把插件发布到本机源。** 回到项目目录。第一次发布前需要在本机源上创建一个账号，用户名和密码可以任意填写：

```bash
npm adduser --registry http://localhost:4873/
```

```bash
pnpm publish --registry http://localhost:4873/ --no-git-checks
```

**第三步：让 FtAi 使用本机源。** 先完全退出 FtAi，然后在终端中设置环境变量 `FTAI_PLUGIN_REGISTRY` 并启动应用。macOS 上的写法如下：

```bash
FTAI_PLUGIN_REGISTRY=http://localhost:4873/ "/Applications/FtAi Desktop.app/Contents/MacOS/FtAi Desktop"
```

在 Windows 上，先在 PowerShell 中运行 `$env:FTAI_PLUGIN_REGISTRY = 'http://localhost:4873/'`，再从这个窗口启动应用。无论在哪个平台，这个变量都要在启动应用时给出，写进 `.zshrc` 这类登录 shell 的启动文件不起作用。

**第四步：安装插件。** 打开侧栏的「插件」页面，点击右上角的「添加」，选择「按包名安装」，填写 `@acme/hello@0.1.0` 并安装。这个版本不在插件市场上，应用会显示「安装未上架的插件」的警告，说明插件与 FtAi 拥有相同的权限，并列出插件申请的敏感权限；示例插件没有声明能力，这里显示「该插件未申请敏感权限。」勾选「我已了解上述风险」后点击「继续安装」，等待约十秒，插件就会出现在已安装的列表中。

> [!TIP]
> **为什么要写版本号**
>
> FtAi 默认不选择发布不足 24 小时的版本。写明版本号可以直接安装刚发布的版本，详见[发布与安装](./publish.md#版本冷却)。

**第五步：试用。** 安装后不需要重启应用：

1. 在「插件」页面打开「计数示例」的详情，点击「设置」进入它的设置页。点击「增加一次」，计数会增加，并保存在本机的偏好中。
2. 在同一页的「宿主问候」中点击「问候」，页面会显示问候语和累计次数。这次调用通过 Remote 服务到达后端，没有经过模型。
3. 回到聊天，发送「用 `hello_greet` 工具问候小明」。模型调用工具后，回复中会出现一张问候卡片，卡片上有「再问候一次」按钮。

如果卡片显示为普通代码块，通常是模型改动了代码块的内容，可以重新发送试试。其他问题请查阅[故障排查](./troubleshooting.md)。

## 修改并重新安装

现在修改一处文案，体验完整的修改流程。打开 `src/client/i18n/zh-CN.ts`，修改问候语：

```ts
export default {
  greet: {
    // …
    value: '{name}，你好呀！',
  },
  // …
}
```

提高版本号，重新构建，再发布到本机源：

```bash
npm version patch
```

```bash
pnpm build
```

```bash
pnpm publish --registry http://localhost:4873/ --no-git-checks
```

回到「插件」页面，再次通过「按包名安装」填写 `@acme/hello@0.1.1`。已安装的插件会直接切换到这个版本，不需要再次确认，也不需要刷新窗口。打开设置页点击「问候」，就能看到新的问候语。

## 结束试用

试用结束后，先在「插件」页面卸载 `@acme/hello`，再退出应用，按平常的方式启动，FtAi 就会恢复使用设置中选择的下载源。

> [!WARNING]
> **不要跳过卸载**
>
> 已安装的插件在当前的 npm 源中查不到时，之后的所有安装都可能失败。

## 下一步

- 想让 Agent 做更多事：阅读[插件后端](./host.md)。用到拦截、代答审批等敏感接口时，还要阅读[能力声明与授权](./capabilities.md)。
- 想增加页面、设置项或卡片：阅读[插件前端](./ui.md)。
- 想了解前端如何调用后端：阅读[前后端通信](./remote.md)。
- 准备好公开发布：阅读[发布与安装](./publish.md)。
