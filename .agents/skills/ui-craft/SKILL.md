---
name: ui-craft
description: FtAi Desktop 前端视觉开发指南。新增界面、修改 CSS 或改变组件布局、外观和视觉状态时使用，涵盖三大视觉域、组合原语与浅色和深色自检。
---

# FtAi UI Craft（前端视觉开发与自检指南）

应用和插件新增界面或改变视觉表现时，按以下 4 步执行。仅改文字或逻辑且不影响布局和视觉状态时，按改动范围做相关检查，保留国际化和模块测试。

## Step 1：先定域，再抄对样板

先阅读仓内唯一真源 [docs/ui-system.md](../../../docs/ui-system.md)，把当前任务明确归入三大视觉域之一（**严禁串域**）：

1. **域 A · 壳层与导航域**（侧栏 / 顶栏 / 标签条 / 目录树）：浅 `#f9f9f9` 侧栏 + `#ffffff` 画布；深 `#0a0a0a` 侧栏 + `#121212` 画布。画布铺满侧栏以右的窗口（含标题栏右段），不留边距、不做圆角卡片，与侧栏之间只有一条细线。交互一律用透明轻遮罩（`--sidebar-row-fill*`），**绝不套有框白卡**。
2. **域 B · 配置与内容域**（设置页 / 能力中心 / `FeaturePage` / 对话底部产出卡 / 弹窗）：浅色纯白 `#ffffff`，深色抬升 `#1f1f1f`；外框用 `--border`，内分隔线用 `--border-subtle`。**严禁白卡内套灰盒子**，严禁卡片落 `bg-background` 在深色下融底。
3. **域 C · 密集工作区与终端域**（自选看盘 / 盘口 / 市场热力 / 文档预览台 / Review / 浏览器）：保持高密度与领域语义色（A 股红涨绿跌、Diff 红绿、阅读台托底），分隔线统一 `1px` 极轻发丝线，选中/悬停行用不透明纯中性色（防 sticky 固定列透字）。

新增界面或缺少现成样板时，查阅 `docs/ui-system.md` 第四节 **Golden Examples** 对应的源码。局部调整沿用所在视觉域的密度、组件原语与 CSS token。

## Step 2：优先复用组合原语（不重复发明）

- **通用高频原语（应用 `components/react/ui/*` 与 `@ftai/plugin-sdk/app` 双端导出）**：
  - `SegmentedControl`：全胶囊分段切换（`size="xs" | "sm" | "md"`、`role="group" | "radiogroup" | "tablist"`、`equalWidth`），覆盖面板筛选、行情卡周期与内页 Tab；
  - `SearchInput`：统一搜索框（`variant="pill"` 域 C 全胶囊软凹槽 / `variant="surface"` 域 B 柔和圆角实体面，内置图标与清空按钮、转发 ref）；
  - `SplitButton`：全胶囊一体化拆分按钮容器，自动拼合相邻 `Button` 并折叠共享 1px 缝；
  - `SurfaceCard`：域 B 纯白/深石墨卡片（`variant="section"` 16px 分组卡 / `"form"` 表单卡 / `"inset"` 12px 弹窗列表 / `"output"` 14px 对话产出卡）。
- **设置页**：必须由 `SettingsPage` + `SettingsGroup` + `SettingsRow` 组合，行内单选用 `SegmentedControl role="radiogroup"`，禁止手写页头、列宽、卡片与逐行横线。
- **插件功能页**：通过 `@ftai/plugin-sdk/app` 复用 `FeaturePage` / `FeatureIntro` / `FeatureStats` / `FeatureTiles` / `FeatureSteps`，说明与未开启卡片采用「左文右操作 + 底部发丝线分节」。
- **按钮与图标**：统一 `Button` 档位与 `@tabler/icons-react`（实心用 `*Filled`，不伪造 `fill`）。

## Step 3：逐条核对硬红线

提交前逐条排查：
- [ ] **无红线违规**：未新增 `text-[Npx]`、Tailwind 调色板色阶（`red-500`/`emerald-700` 等）、硬聚焦环（`focus-visible:ring-2` / `ring-offset-*`）或 `lucide-react`；
- [ ] **明暗成对**：先用已有变量；多处共用才新增 token 并同时写 `:root` 与 `.dark` 分支，只有一处用的取值写进样式规则并配一条 `.dark .foo`；未在组件散落 `dark:` 类；深色卡片/浮层明显高于 `#121212` 画布，深色蓝标/主色具备足够对比度（可复用 `--settings-active-accent-fg`）；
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
