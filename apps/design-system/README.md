# FtAi 设计系统 · Storybook 与展板

设计系统的基础规范页、参考组件与交互模式，用 Storybook 展示，另附一页展板。token 与 Tailwind 预设在 `packages/design-system`（UI 规范的唯一真源，跨组件的通用规则也写在它的 README），这里经 `link:` 引用它。

这里的组件是参考实现，不是应用代码。应用（`packages/client/app`）已直接引入同一份 token，组件按 Storybook「介绍 / 总览」里的四个阶段逐步靠拢：先换 token，再让基础组件带上交互，最后替换手写实现。

## 运行

本目录是独立的 pnpm workspace 根（自带 `pnpm-workspace.yaml` 与 lockfile），不进开源仓与商业仓的 workspace，Storybook 依赖不影响它们的锁文件与 CI。只装本目录就能跑下面的命令。

```bash
pnpm --dir upstream/apps/design-system install
pnpm --dir upstream/apps/design-system storybook      # http://localhost:6106
pnpm --dir upstream/apps/design-system board          # 展板开发服务 http://localhost:6107
pnpm --dir upstream/apps/design-system build:board    # 展板静态文件 → dist/board
pnpm --dir upstream/apps/design-system typecheck
```

Storybook 开着时新建的故事文件，Tailwind 不会扫描到里面的新类名，重启一次即可。

## 结构

| 路径 | 内容 |
|---|---|
| `packages/design-system/src/tokens.css` | 全部 token：原子层、语义层（每个主题作用域上重新声明）、字体、圆角、层级、动效 |
| `packages/design-system/src/theme.css` | Tailwind v4 预设（清空了默认调色板、字号、圆角、阴影、缓动）、焦点与按压工具类、动画 |
| `src/styles/index.css` | 本工程的样式入口：Tailwind、扫描范围与上面的预设 |
| `src/components/` | 参考组件与各自的故事 |
| `src/patterns/` | 跨组件的反馈流程：异步按钮、复制、折叠、行情跳动 |
| `src/foundations/` | 基础规范页：颜色、文字、尺寸圆角层级、动效、交互状态 |
| `src/board/` | 展板与主窗口示意，Storybook 的「展板」与 `board/` 独立页面共用 |
| `src/docs/` | 故事页排版原语与「慢放」工具栏 |

## 约定

- 组件只用语义 token；写出 `red-500`、`text-lg`、`rounded-3xl` 之类的类不会生成样式。
- hover 与键盘高亮的颜色变化不加过渡；按压、弹层、切换的时长与曲线只取 token。
- 位移与缩放幅度都是 token（`--press-scale`、`--enter-offset` …），系统「减少动态效果」时归零。
