---
name: ui-craft
description: FtAi Desktop 前端 UI 视觉体系与开发约束技能。当新增或修改任何前端界面、React 组件、CSS 样式、设置页、能力中心、功能页、对话流卡片、右侧工作区面板或金融自选视图时必须启用，确保严格遵守三大视觉域、明暗纯中性表面阶梯、组合原语与浅/深色自检闭环。
---

# FtAi UI Craft（前端视觉开发与自检指南）

在改动 `packages/client/app/src/client/` 或任何插件 `src/client/` 的 UI 代码与样式前，严格按以下 4 步执行。

## Step 1：先定域，再抄对样板

先阅读仓内唯一真源 [docs/ui-system.md](../../../docs/ui-system.md)，把当前任务明确归入三大视觉域之一（**严禁串域**）：

1. **域 A · 壳层与导航域**（侧栏 / 顶栏 / 标签条 / 目录树）：浅 `#f9f9f9` 壳 + `#ffffff` 独立 `12px` 圆角画布；深 `#0a0a0a` 壳 + `#121212` 画布。交互一律用透明轻遮罩（`--sidebar-row-fill*`），**绝不套有框白卡**。
2. **域 B · 配置与内容域**（设置页 / 能力中心 / `FeaturePage` / 对话底部产出卡 / 弹窗）：浅色纯白 `#ffffff` + `9.5%` 外框 / `6%` 内发丝线；深色抬升 `#1f1f1f` + `10%` 白描边。**严禁白卡内套灰盒子**，严禁卡片落 `bg-background` 在深色下融底。
3. **域 C · 密集工作区与终端域**（自选看盘 / 盘口 / 市场热力 / 文档预览台 / Review / 浏览器）：保持高密度与领域语义色（A 股红涨绿跌、Diff 红绿、阅读台托底），分隔线统一 `1px` 极轻发丝线，选中/悬停行用不透明纯中性色（防 sticky 固定列透字）。

动笔前先打开 `docs/ui-system.md` 第四节 **Golden Examples** 中对应的真实源码文件，直接沿用其密度、组件原语与 CSS token。

## Step 2：优先复用组合原语（不重复发明）

- **通用高频原语（应用 `components/react/ui/*` 与 `@ftai/plugin-sdk/app` 双端导出）**：
  - `SegmentedControl`：全胶囊分段切换（`size="xs" | "sm" | "md"`、`role="group" | "tablist"`、`equalWidth`），覆盖面板筛选、行情卡周期与内页 Tab；
  - `SearchInput`：统一搜索框（`variant="pill"` 域 C 全胶囊软凹槽 / `variant="surface"` 域 B 柔和圆角实体面，内置图标与清空按钮、转发 ref）；
  - `SplitButton`：全胶囊一体化拆分按钮容器，自动拼合相邻 `Button` 并折叠共享 1px 缝；
  - `SurfaceCard`：域 B 纯白/深石墨卡片（`variant="section"` 16px 分组卡 / `variant="output"` 14px 对话产出卡）。
- **设置页**：必须由 `SettingsPage` + `SettingsGroup` + `SettingsRow` + `SettingsSegmented` 组合，禁止手写页头、列宽、卡片与逐行横线。
- **插件功能页**：通过 `@ftai/plugin-sdk/app` 复用 `FeaturePage` / `FeatureIntro` / `FeatureStats` / `FeatureTiles` / `FeatureSteps`，说明与未开启卡片采用「左文右操作 + 底部发丝线分节」。
- **按钮与图标**：统一 `Button` 档位与 `@tabler/icons-react`（实心用 `*Filled`，不伪造 `fill`）。

## Step 3：逐条核对硬红线

提交前逐条排查：
- [ ] **无红线违规**：未新增 `text-[Npx]`、Tailwind 调色板色阶（`red-500`/`emerald-700` 等）、硬聚焦环（`focus-visible:ring-2` / `ring-offset-*`）或 `lucide-react`；
- [ ] **明暗成对**：新增颜色 token 同时写了 `:root` 与 `.dark` 分支，未在组件散落 `dark:` 类；深色卡片/浮层明显高于 `#121212` 画布，深色蓝标/主色具备足够对比度（可复用 `--settings-active-accent-fg`）；
- [ ] **弹层与微交互稳定**：带 `aria-haspopup` 的触发器无 `scale`/`translate` 动画；普通 hover 变色不加 `transition-colors`；侧栏底栏（`railFooter`）Tooltip 统一 `side="top"`；
- [ ] **跨平台兼容**：窗口顶栏浮起选中标签仅限 `[data-size="window"]`，`[data-size="page"]` 与底栏保持透明轻遮罩；
- [ ] **国际化**：所有可见文案、`title`、`aria-label` 走中英双份 i18n，普通 `@`/`{`/`}`/`|` 按 Intlify 规则转义为 `{'@'}` 等。

## Step 4：构建、守卫与真实浅/深色自检闭环

1. **必须跑通自动门禁**：
   - `pnpm build`（确保渲染进程与一方插件 CSS 全部重新编译）
   - `pnpm check:deps`（必须在 `pnpm build` 之后跑）
   - `pnpm vitest run tests/ui-style-guard.test.ts tests/i18n-messages.test.ts` 及改到的模块单测
2. **必须做浅/深双色视觉自查**（让改动“眼见为实”再交付）：
   - 对大改动或新页面，优先在 `apps/design-system` 建立前后对照切片并经 Chrome 截浅/深双色图确认，再改真实代码；
   - 对局部 UI 改动，构建后用内置脚本直接提取真实编译 CSS 渲染浅/深双色图并逐张肉眼核验：
     ```bash
     node scripts/dev/preview-ui-css.mjs --html /tmp/ui-check.html --out /tmp/ui-preview [--css packages/plugins/<id>/src/client/<file>.css]
     ```
     （如需实机启动开发版走查，启动前先用 `ps` 确认当前工作树无运行中的 `ftai-rust-host`）；核验对比度、对齐、截断、分隔线粗细与暗黑浮层层次无瑕疵后再交付。
