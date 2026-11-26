# scripts

根目录 `package.json` 与 electron-builder 调用的脚本，按用途分目录。日常经 `pnpm <命令>` 使用，一般不必直接运行这里的文件。

| 目录 | 用途 | 入口 |
|---|---|---|
| `dev/` | 本地开发与检查：启动开发版、编译并安装电脑操控小程序的开发版、类型检查与依赖边界检查 | `pnpm dev:electron`、`pnpm dev:computer-use`、`pnpm typecheck`、`pnpm check:deps` |
| `build/` | 构建与生成：选出要构建、测试的 workspace 包，构建主进程与 preload，生成可视化组件页、插件契约文档里的表与第三方许可声明 | `pnpm build`、`pnpm test`、`pnpm build:electron`、`pnpm generate:licenses` |
| `package/` | 打包：编译并放好随包的二进制（Rust 宿主、浏览器原生宿主、电脑操控小程序、officecli），生成宿主运行时，electron-builder 的钩子，命令行安装包与浏览器扩展上架包 | `pnpm package`、`pnpm package:dir`、`pnpm prepare:*`、`pnpm package:cli`、`pnpm package:browser-extension` |
| `lib/` | 以上脚本共用的模块，不直接运行 | — |
| `licenses/` | 随包分发的第三方组件的许可文本，生成许可声明时读取 | — |

要手动运行的两个生成脚本：

- 改了插件 SDK 的插槽、服务或设计 token：`node scripts/build/plugin-contract-doc.mjs`，更新插件契约文档里的表。
- 改了 visualize 组件页的源文件：`node scripts/build/build-visualize-widget.mjs`，重新生成 `widget.html`。

脚本按自己所在的位置求仓库根（`../..`），新增脚本放进对应的目录。
