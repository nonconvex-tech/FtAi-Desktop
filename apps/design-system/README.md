# FtAi 视觉升级工作台（Storybook 与展板）

本目录是 **FtAi-开源金融终端**（FtAi Desktop）**独立于主应用的视觉升级沙盒**，用于做「竖切样板页对比」与「动效 / 交互手感调试」。

- **不是全仓规范锁**：这里的 token 与基础件都是工作草稿，不接入主应用、不改动插件 SDK、不触发静态守卫清零。
- **一页一验收**：按页面竖切推进（`01 设置页` → `02 侧栏与主对话` → `03 插件与能力中心` → `04 金融自选`）。每一页先在这里并排对照现状与候选方案，整屏观感确认后再迁移该页面，并在多页验证后自然沉淀设计系统。

## 运行

本目录是独立的 pnpm workspace 根（自带 `pnpm-workspace.yaml` 与 `pnpm-lock.yaml`），不进开源仓与商业仓的 workspace，不影响它们的锁文件与 CI。

```bash
pnpm --dir upstream/apps/design-system install
pnpm --dir upstream/apps/design-system storybook      # http://localhost:6106
pnpm --dir upstream/apps/design-system board          # 展板开发服务 http://localhost:6107
pnpm --dir upstream/apps/design-system build:board    # 展板静态文件 → dist/board
pnpm --dir upstream/apps/design-system typecheck
```

Storybook 运行期间如果新增故事文件，Tailwind 可能未扫描到新类名，重启一次即可。

## 结构

| 路径 | 内容 |
|---|---|
| `src/slices/` | **样板页对比区**：`SliceCompare` 通用对照容器与各竖切样板页（当前从 `01 · 设置页` 起步） |
| `src/foundations/Motion.stories.tsx` | 动效时长与缓动曲线实验室 |
| `src/patterns/` | 交互反馈模式：异步按钮、复制反馈、折叠展开、等待阈值、行情跳动 |
| `src/board/` | 展板页面，汇总样板页对比区与动效实验室，支持独立打包预览 |
| `src/components/` | 供样板页与动效演示使用的最小化草稿原语（随样板页演进，不锁定应用） |
| `src/styles/` | 沙盒草稿 token 与交互工具类（含按压反馈与弹层触发器排除规则） |
| `src/docs/` | 故事页排版辅助与「慢放 ×5」工具栏 |
