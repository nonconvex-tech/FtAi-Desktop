/**
 * 生命线页的界面：照主进程给的状态整页重画，按钮把动作交回主进程（apps/electron/main/lifeline/lifeline.ts）。不依赖引擎、
 * 应用的界面与任何框架，它们都坏了时这一页还要能用。
 */
import type { LifelineAction, LifelineScene, LifelineState, LifelineUpdate } from "@shared/ipc/lifeline";
import { COPY, type LifelineCopy } from "./copy";
import { button, el, lifeline, logo, type Child } from "./dom";
import { createFeedbackPage } from "./feedback";

interface Button {
  label: string;
  action: LifelineAction;
  primary?: boolean;
}

interface View {
  title: string;
  body?: string;
  /** 正在进行，用户等着就行。 */
  busy?: boolean;
  items?: readonly string[];
  detail?: string;
  buttons: readonly Button[];
}

/** 各种状态各自显示什么。更新、反馈、诊断与安全模式几行只在「更新与反馈」里，不在这里写。反馈那一页见 feedback.ts。 */
function viewOf(scene: Exclude<LifelineScene, { kind: "feedback" }>, copy: LifelineCopy, { locale, safeMode }: LifelineState): View {
  // 界面起不来时的退路：插件弄坏了界面，用户进不了设置去停用它。已经是安全模式就没有这一步了
  const reload: Button[] = [{ label: copy.reload, action: "reloadPage", primary: true }, ...(safeMode ? [] : [{ label: copy.startSafely, action: "startSafely" as const }])];
  switch (scene.kind) {
    case "starting":
      return { ...copy.starting, busy: true, buttons: [] };
    case "waiting":
      return { ...copy.waiting, busy: true, buttons: [] };
    case "busy":
      return { ...copy.busy, detail: scene.detail, buttons: [{ label: copy.retry, action: "retry", primary: true }] };
    case "occupied":
      return {
        title: copy.occupied.title,
        body: copy.occupied.body(scene.installation),
        buttons: [{ label: copy.takeOver, action: "takeOver", primary: true }, { label: copy.quit, action: "quit" }],
      };
    case "restarting":
      return { ...copy.restarting, busy: true, detail: scene.detail, buttons: [] };
    case "engineFailed":
      return { ...copy.engineFailed, detail: scene.detail, buttons: [{ label: copy.retry, action: "retry", primary: true }] };
    case "outdated":
      return { ...copy.outdated, buttons: [{ label: copy.reopen, action: "restartApp", primary: true }] };
    case "safeMode":
      return {
        title: copy.safeMode.title,
        body: scene.chosen ? copy.safeMode.chosen : copy.safeMode.body,
        items: scene.disabled.map((feature) => (locale === "zh-CN" ? feature.zhCN : feature.enUS)),
        buttons: [{ label: copy.enter, action: "enterSafeMode", primary: true }, { label: copy.startNormally, action: "startNormally" }],
      };
    case "pageFailed":
      return { ...copy.pageFailed, detail: scene.detail, buttons: reload };
    case "pageCrashed":
      return { title: copy.pageCrashed.title, body: scene.engineRunning ? copy.pageCrashed.body : copy.pageCrashed.engineStarting, buttons: reload };
    case "unresponsive":
      return {
        ...copy.unresponsive,
        buttons: [
          { label: copy.keepWaiting, action: "keepWaiting", primary: true },
          { label: copy.reload, action: "reloadPage" },
          { label: copy.openTools, action: "openTools" },
        ],
      };
    case "tools":
      return { ...copy.tools, buttons: [{ label: copy.back, action: "closeTools" }] };
  }
}

function updateRow(update: LifelineUpdate, version: string, { update: copy }: LifelineCopy): { text: string; button?: Button; failed?: boolean; detail?: string } {
  switch (update.state) {
    case "idle":
      return { text: copy.current(version), button: { label: copy.check, action: "checkUpdate" } };
    case "checking":
      return { text: copy.checking };
    case "latest":
      return { text: copy.latest(version), button: { label: copy.check, action: "checkUpdate" } };
    case "available":
      return { text: copy.available(update.version), button: { label: copy.download, action: "downloadUpdate", primary: true } };
    case "downloading":
      return { text: copy.downloading(update.percent) };
    case "ready":
      return { text: copy.ready(update.version), button: { label: copy.install, action: "installUpdate", primary: true } };
    case "installing":
      return { text: copy.installing };
    case "failed":
      return { text: copy.failures[update.reason], failed: true, detail: update.detail, button: { label: copy.check, action: "checkUpdate" } };
  }
}

function actionButton({ label, action, primary }: Button): HTMLButtonElement {
  return button(label, action, () => { lifeline.act(action); }, primary ? "primary" : "");
}

function row(label: string, text: string, action: Child, { failed = false, details }: { failed?: boolean; details?: Child } = {}): HTMLElement {
  const status = el("p", failed ? "failed" : "", text);
  status.setAttribute("role", "status");
  return el("div", "row", el("div", "", el("h2", "", label), status, details), action);
}

/** 可以展开看的技术细节，重画时保持展开。 */
function detailsOf(detail: string | undefined, copy: LifelineCopy): HTMLElement | undefined {
  if (!detail) return undefined;
  const node = el("details", "", el("summary", "", copy.detail), el("pre", "", detail));
  if (document.querySelector("details")?.open) node.open = true;
  return node;
}

let feedbackPage: ReturnType<typeof createFeedbackPage> | undefined;

function renderFeedback(state: LifelineState, copy: LifelineCopy): void {
  feedbackPage ??= createFeedbackPage(copy, state.locale);
  feedbackPage.update(state.feedback);
  if (feedbackPage.node.isConnected) return;
  document.documentElement.lang = state.locale;
  document.title = copy.feedback.title;
  document.body.className = "";
  document.body.replaceChildren(feedbackPage.node, corner(state, copy));
  feedbackPage.focus();
}

function render(state: LifelineState): void {
  const copy = COPY[state.locale];
  if (state.scene.kind === "feedback") {
    renderFeedback(state, copy);
    return;
  }
  const view = viewOf(state.scene, copy, state);
  const dialog = state.scene.kind === "unresponsive";
  const tools = state.scene.kind === "tools";
  const update = updateRow(state.update, state.version, copy);
  document.documentElement.lang = state.locale;
  document.title = view.title;

  const heading = el("h1", "", view.title);
  heading.id = "title";
  const content = el(
    "main",
    dialog ? "dialog" : "page",
    !dialog && logo(),
    heading,
    view.body && el("p", "body", view.body),
    view.items && view.items.length > 0 && el("p", "items", new Intl.ListFormat(state.locale).format(view.items)),
    view.busy && el("div", "spinner"),
    view.buttons.length > 0 && el("div", "buttons", ...view.buttons.map(actionButton)),
    detailsOf(view.detail, copy),
    tools && el(
      "section",
      "card",
      row(copy.update.label, update.text, update.button && actionButton(update.button), { failed: update.failed, details: detailsOf(update.detail, copy) }),
      row(copy.feedback.title, copy.feedback.body, actionButton({ label: copy.feedback.open, action: "openFeedback" })),
      row(
        copy.diagnostics.label,
        state.exporting ? copy.diagnostics.exporting : copy.diagnostics.body,
        !state.exporting && actionButton({ label: copy.diagnostics.export, action: "exportDiagnostics" }),
      ),
      row(
        copy.safeModeRow.label,
        state.safeMode ? copy.safeModeRow.active : copy.safeModeRow.body,
        actionButton(state.safeMode ? { label: copy.startNormally, action: "startNormally" } : { label: copy.startSafely, action: "startSafely" }),
      ),
    ),
  );
  if (dialog) {
    content.setAttribute("role", "alertdialog");
    content.setAttribute("aria-labelledby", "title");
  }
  const active = document.activeElement as HTMLElement | null;
  const focused = active?.dataset.action;
  const focusVisible = active?.matches(":focus-visible") ?? false;
  document.body.className = dialog ? "over" : "";
  document.body.replaceChildren(content);
  if (!dialog) document.body.append(corner(state, copy, !tools));
  // 重画不丢键盘焦点；第一次、或换了一页原来的按钮不在了，给主操作，回车就能用，不画聚焦环
  const same = focused ? document.querySelector<HTMLElement>(`[data-action="${focused}"]`) : null;
  if (same) same.focus({ preventScroll: true, focusVisible } as FocusOptions);
  else document.querySelector<HTMLElement>("button.primary")?.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
}

/** 右上角：各种状态的那一页有「更新与反馈」的入口，位置与样子同登录页（client-app 的 AccountGate）；Windows、Linux 上还有窗口按钮。 */
function corner(state: LifelineState, copy: LifelineCopy, entry = false): HTMLElement {
  return el(
    "div",
    "corner",
    entry && actionButton({ label: copy.openTools, action: "openTools" }),
    state.platform !== "darwin" && windowControls(state.maximized, copy),
  );
}

/** 图标的线条同应用里用的 Tabler：减号、方框、叠起的方框与叉。 */
const CONTROL_ICONS = {
  minimize: "M5 12l14 0",
  maximize: "M3 5a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v14a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-14",
  restore: "M8 10a2 2 0 0 1 2 -2h9a2 2 0 0 1 2 2v9a2 2 0 0 1 -2 2h-9a2 2 0 0 1 -2 -2l0 -9 M16 8v-3a2 2 0 0 0 -2 -2h-9a2 2 0 0 0 -2 2v9a2 2 0 0 0 2 2h3",
  close: "M18 6l-12 12M6 6l12 12",
} as const;

/** Windows、Linux 上窗口没有系统标题栏，平时由应用的界面画这一排按钮。 */
function windowControls(maximized: boolean, copy: LifelineCopy): HTMLElement {
  const control = (icon: keyof typeof CONTROL_ICONS, action: LifelineAction, size: number): HTMLElement => {
    const node = actionButton({ label: "", action });
    node.classList.add(icon);
    node.setAttribute("aria-label", copy[icon]);
    node.title = copy[icon];
    node.innerHTML = `<svg width="${String(size)}" height="${String(size)}" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="${CONTROL_ICONS[icon]}"/></svg>`;
    return node;
  };
  return el(
    "div",
    "window-controls",
    control("minimize", "minimizeWindow", 16),
    control(maximized ? "restore" : "maximize", "toggleMaximizeWindow", 14),
    control("close", "closeWindow", 16),
  );
}

lifeline.onChange(render);
void lifeline.state().then(render);
