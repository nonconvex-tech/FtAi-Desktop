import { FitAddon } from "@xterm/addon-fit";
import {
  SearchAddon,
  type ISearchDecorationOptions,
  type ISearchOptions,
} from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
// 终端的配色与宿主样式；放在 xterm.css 之后加载，覆盖它的同权重默认值
import "./terminal.css";
import { resolveTerminalKey } from "./key-policy.ts";
import { installGuardedLinkProviderRegistration } from "./link-provider-guard.ts";
import { isMac } from "./platform.ts";
import {
  formatPathsForShell,
  shellKindOf,
  type TerminalShellKind,
} from "./shell-quote.ts";
import type { TerminalPorts, TerminalTabIdentity } from "./ports.ts";
import type { TerminalView, TerminalViewState } from "../model.ts";
import {
  createWheelRowAccumulator,
  terminalWheelBypassesViewport,
} from "./wheel.ts";

/**
 * 终端会话管理器（每代插件一份资源集）。
 *
 * xterm 实例、DOM 宿主与到宿主终端的连接归这里所有；组件（TerminalView）只是可 attach/detach 的视图。
 * 这样终端标签在底部 dock / 侧栏之间移动、或随 scope 切换隐藏时，只发生 DOM reparent，连接与回滚区不受影响。
 * shell 进程在宿主上（见 terminals.ts）：标签隐藏时连接照常跟随输出，xterm 照常应答 TUI 的查询。
 * 插件撤销时 {@link disposeTerminalSessions} 收回这里的一切：应用随之移除终端标签，却不再调用它们的 dispose。
 */

export interface TerminalSearchOptions {
  caseSensitive: boolean;
  regex: boolean;
}

export interface TerminalSearchResult {
  /** 当前匹配的序号（0 起）；超过高亮上限或无匹配时为 -1 */
  resultIndex: number;
  resultCount: number;
}

interface TerminalSession {
  id: string;
  /** 标签在宿主上的身份：所属会话与内容 id。 */
  tab: TerminalTabIdentity;
  terminal: Terminal;
  fitAddon: FitAddon;
  searchAddon: SearchAddon;
  hostEl: HTMLDivElement;
  /** 宿主上的终端视图；建会话、等客户端服务期间为空。 */
  view?: TerminalView | undefined;
  /** 退订视图状态并结束对输出的跟随（不结束 shell）。 */
  release?: (() => void) | undefined;
  /** 打开视图期间关掉标签时中止，免得关闭之后再起一个 shell。 */
  opening: AbortController;
  /** 已写进 xterm 的最后一帧的序号；视图状态每次变化都会通知，同一帧只写一次。 */
  renderedRevision: number;
  /** 上一次状态是否可写：变为可写时按容器尺寸同步一次大小（宿主上新起的 shell 是 80×24）。 */
  writable: boolean;
  /** shell 家族，拖入路径时决定引号；宿主报告 shell 之前未知。 */
  shell?: TerminalShellKind;
  /**
   * 记着的终端在宿主上已经没了时重起一个；重起之后还没连上就不再重起，免得反复失败时循环。
   * 连上（收到快照）即复位，宿主之后再重启时照样重起。
   */
  restarted: boolean;
  opened: boolean;
  exited: boolean;
  disposed: boolean;
  /** 大缓冲区下列数变化的防抖定时器（见 fitTerminalSession） */
  pendingResizeTimer?: ReturnType<typeof setTimeout> | undefined;
  /** 当前挂载的 WebGL 渲染器；不存在即使用 DOM 渲染器 */
  webglAddon?: WebglAddon | undefined;
  /** WebGL 创建失败或上下文丢失后置位，本会话不再重试 */
  webglDisabled: boolean;
  titleListeners: Set<(title: string) => void>;
  exitListeners: Set<() => void>;
  /** 要在主界面提示的消息（如粘贴过大）：写进终端屏幕会被 shell 随后的输出冲掉。 */
  noticeListeners: Set<(message: string) => void>;
  /** 终端焦点下按 ⌘F / Ctrl+F 时通知视图打开查找条 */
  searchRequestListeners: Set<() => void>;
  searchResultListeners: Set<(result: TerminalSearchResult) => void>;
}

/** 缓冲区行数达到该阈值后，列数变化改为防抖：xterm 的 reflow 是 O(回滚区) 的。 */
const RESIZE_DEBOUNCE_THRESHOLD_ROWS = 200;
const RESIZE_DEBOUNCE_COLS_MS = 100;

/** 每次插件激活建立独立资源集；组件卸载只摘 DOM，插件撤销才销毁整个集合。 */
export function createTerminalSessions(ports: TerminalPorts) {
  const {
    t,
    logger,
    keyCombo,
    isAppShortcut,
    openExternal,
    openTerminalView,
    closeTerminal,
    retainTerminals,
  } = ports;
  let disposed = false;
  const sessions = new Map<string, TerminalSession>();
  let themeObserver: MutationObserver | undefined;
  /** 窗口聚焦时清 WebGL 字形图集的监听；首个 WebGL 会话挂上时安装一次。 */
  let focusRecovery: (() => void) | undefined;

  function cssValue(name: string): string {
    return getComputedStyle(document.documentElement)
      .getPropertyValue(name)
      .trim();
  }

  function cssNumber(name: string, fallback = 0): number {
    const value = Number.parseFloat(cssValue(name));
    return Number.isFinite(value) ? value : fallback;
  }

  function terminalTheme(): ITheme {
    return {
      background: cssValue("--terminal-bg"),
      foreground: cssValue("--terminal-foreground"),
      cursor: cssValue("--terminal-foreground"),
      cursorAccent: cssValue("--terminal-bg"),
      selectionBackground: cssValue("--terminal-selection-bg"),
      selectionInactiveBackground: cssValue("--terminal-selection-bg"),
      scrollbarSliderBackground: cssValue("--terminal-scrollbar"),
      scrollbarSliderHoverBackground: cssValue("--terminal-scrollbar-hover"),
      scrollbarSliderActiveBackground: cssValue("--terminal-scrollbar-active"),
    };
  }

  /** search addon 的高亮装饰只接受 #RRGGBB，对应 token 必须是不带 alpha 的 hex。 */
  function searchDecorations(): ISearchDecorationOptions {
    const match = cssValue("--terminal-search-match-bg");
    const active = cssValue("--terminal-search-active-bg");
    return {
      matchBackground: match,
      matchOverviewRuler: match,
      activeMatchBackground: active,
      activeMatchBorder: cssValue("--terminal-search-active-border"),
      activeMatchColorOverviewRuler: active,
    };
  }

  /** 跟随应用亮暗主题切换所有会话的 xterm 主题；首个会话创建时注册一次。 */
  function ensureThemeObserver() {
    if (themeObserver) return;
    themeObserver = new MutationObserver(() => {
      const theme = terminalTheme();
      for (const session of sessions.values()) {
        session.terminal.options.theme = theme;
      }
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
  }

  /** 语言切换时同步 xterm 的可访问性文案；由视图层的 locale watcher 调用。 */
  function syncTerminalLocalization() {
    const inputLabel = t("inputLabel");
    Terminal.strings.promptLabel = inputLabel;
    Terminal.strings.tooMuchOutput = t("tooMuchOutput");
    for (const session of sessions.values()) {
      session.hostEl
        .querySelector(".xterm-helper-textarea")
        ?.setAttribute("aria-label", inputLabel);
    }
  }

  /**
   * 首次 open 后挂 WebGL 渲染器。DOM 渲染器用字体字形画块状 / 制表字符，字体的 lineGap 与行高
   * 取整会让 TUI 的像素画（Claude Code、opencode 的 logo）和竖线在行间断开；WebGL 的
   * customGlyphs 按单元格几何绘制，能严丝合缝。
   *
   * 创建失败或上下文丢失（GPU 进程崩溃、Chromium 回收、休眠唤醒）时回落 DOM 渲染器且本会话
   * 不再重试：资源紧张时反复重建会循环丢失并留下空白（Orca 的教训）。
   */
  function attachWebglRenderer(session: TerminalSession): void {
    if (session.webglAddon || session.webglDisabled) return;
    const addon = new WebglAddon();
    addon.onContextLoss(() => {
      logger.warn("WebGL context lost, falling back to DOM renderer", {
        sessionId: session.tab.sessionId,
      });
      session.webglDisabled = true;
      detachWebglRenderer(session);
    });
    try {
      session.terminal.loadAddon(addon);
    } catch (error) {
      logger.warn("WebGL unavailable, using DOM renderer", {
        sessionId: session.tab.sessionId,
        error,
      });
      session.webglDisabled = true;
      addon.dispose();
      return;
    }
    session.webglAddon = addon;
    ensureFocusRecovery();
    // 新画布是空的，先重绘；两种渲染器的单元格尺寸不同，调用方随后会重新 fit
    session.terminal.refresh(0, session.terminal.rows - 1);
  }

  function detachWebglRenderer(session: TerminalSession): void {
    const addon = session.webglAddon;
    if (!addon) return;
    session.webglAddon = undefined;
    addon.dispose();
    if (session.disposed) return;
    // 回到 DOM 渲染器后单元格尺寸变化，重新 fit 并重绘
    fitTerminalSession(session.id);
    session.terminal.refresh(0, session.terminal.rows - 1);
  }

  /**
   * 窗口重新获得焦点（含休眠唤醒）时清掉 WebGL 字形图集：高频 TUI 重绘与 GPU 休眠可能在
   * 没有上下文丢失事件的情况下弄坏图集，表现为花屏；清空后下一帧按需重新栅格化。
   */
  function ensureFocusRecovery() {
    if (focusRecovery) return;
    focusRecovery = () => {
      for (const session of sessions.values()) {
        if (!session.webglAddon || session.disposed) continue;
        session.webglAddon.clearTextureAtlas();
        session.terminal.refresh(0, session.terminal.rows - 1);
      }
    };
    window.addEventListener("focus", focusRecovery);
  }

  /**
   * 与 VS Code / Orca 一致：需按住 ⌘/Ctrl 点击才打开链接，避免选中文本时误触。
   * 公开入口只放行 http(s)：OSC 8 给出的其他协议（如 file:）打不开，记一条日志。
   */
  function openTerminalLink(event: MouseEvent, uri: string) {
    if (!(isMac ? event.metaKey : event.ctrlKey)) return;
    void openExternal(uri).catch((error: unknown) => {
      logger.warn("link not opened", { error });
    });
  }

  /**
   * xterm 未公开 kitty 键盘协议的协商状态，只能读内部 coreService；读不到时按未协商处理，
   * 与 xterm 自身编码器的判断保持一致（flags > 0 时它才会输出 CSI-u）。
   */
  function kittyKeyboardActive(terminal: Terminal): boolean {
    const core = (
      terminal as unknown as {
        _core?: { coreService?: { kittyKeyboard?: { flags?: number } } };
      }
    )._core;
    return (core?.coreService?.kittyKeyboard?.flags ?? 0) > 0;
  }

  /**
   * xterm 的按键前置处理：由 terminal-key-policy 决定归属，这里只执行动作。
   * 返回 true 交给 xterm；返回 false 时若动作已被消费，则与 xterm 自身处理按键时一致
   * 阻止默认行为并停止冒泡，不再到达全局快捷键分发器。
   */
  function handleTerminalKey(
    session: TerminalSession,
    event: KeyboardEvent,
  ): boolean {
    const action = resolveTerminalKey({
      event,
      combo: keyCombo(event),
      hasSelection: session.terminal.hasSelection(),
      altScreen: session.terminal.buffer.active.type === "alternate",
      kittyKeyboardActive: kittyKeyboardActive(session.terminal),
      isRegisteredCombo: isAppShortcut,
    });
    switch (action) {
      case "xterm":
        return true;
      case "bypass":
        return false;
      case "copySelection":
        copySelection(session);
        break;
      case "paste":
        pasteClipboard(session);
        break;
      case "openSearch":
        for (const listener of session.searchRequestListeners) listener();
        break;
      case "escapeEnter":
        // 走 terminal.input 而不是直接 writeTerminal，保持与键盘输入相同的 onData 链路
        session.terminal.input("\x1b\r");
        break;
    }
    event.preventDefault();
    event.stopPropagation();
    return false;
  }

  function copySelection(session: TerminalSession): void {
    if (!session.terminal.hasSelection()) return;
    void navigator.clipboard.writeText(session.terminal.getSelection());
  }

  /** terminal.paste 负责 bracketed paste 与换行归一化，粘贴与键盘输入走同一条 onData 链路 */
  function pasteText(session: TerminalSession, text: string): void {
    if (!text || session.disposed) return;
    session.terminal.paste(text);
  }

  function pasteClipboard(session: TerminalSession): void {
    void navigator.clipboard
      .readText()
      .then((text) => pasteText(session, text));
  }

  /**
   * xterm 对每个 DOM wheel 事件至多上报一次滚轮 / 发一个方向键，还把触控板的小像素 delta
   * 乘 0.3 再折算：TUI 里鼠标滚一格只动一行，触控板则忽快忽慢，与普通缓冲区按像素滚动的
   * 手感不一致。这里在滚轮会绕过 viewport 的模式下按单元格高度把像素折算成行数，每行重放
   * 一个 line 模式的滚轮事件——xterm 对 line 模式不衰减、恰好一事件一报。做法来自 Orca。
   */
  function attachWheelNormalizer(session: TerminalSession): void {
    const { terminal } = session;
    const rowsFromPixels = createWheelRowAccumulator();
    let replaying = false;
    terminal.attachCustomWheelEventHandler((event) => {
      // 重放出的 line 事件、shift+滚轮（xterm 视为横向、不上报）原样交给 xterm
      if (
        replaying ||
        event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL ||
        event.deltaY === 0 ||
        event.shiftKey
      ) {
        return true;
      }
      const altScreen = terminal.buffer.active.type === "alternate";
      if (
        !terminalWheelBypassesViewport(
          terminal.modes.mouseTrackingMode,
          altScreen,
        )
      )
        return true;
      const target = event.currentTarget;
      const screen = terminal.element?.querySelector(".xterm-screen");
      const cellHeight =
        screen && terminal.rows > 0
          ? screen.getBoundingClientRect().height / terminal.rows
          : 0;
      if (!(target instanceof EventTarget) || !(cellHeight > 0)) return true;

      const rows = rowsFromPixels(event.deltaY, cellHeight);
      replaying = true;
      try {
        for (let i = 0; i < Math.abs(rows); i++) {
          target.dispatchEvent(
            new WheelEvent("wheel", {
              bubbles: true,
              cancelable: true,
              clientX: event.clientX,
              clientY: event.clientY,
              deltaY: Math.sign(rows),
              deltaMode: WheelEvent.DOM_DELTA_LINE,
            }),
          );
        }
      } finally {
        replaying = false;
      }
      // 原事件已按整行重放（不足一行的余数已累计），拦下来避免 xterm 再处理一次或让页面滚动
      event.preventDefault();
      event.stopPropagation();
      return false;
    });
  }

  /**
   * 创建终端会话并异步连接宿主上的终端（第一次打开时起 shell，之后重连同一个）。
   * 返回会话句柄；连接失败会把提示写进终端本身。
   */
  function createTerminalSession(tab: TerminalTabIdentity): string {
    if (disposed) throw new Error("terminal_disposed");
    const id = `terminal-session:${crypto.randomUUID()}`;
    const hostEl = document.createElement("div");
    hostEl.className = "terminal-session-host";
    hostEl.style.width = "100%";
    hostEl.style.height = "100%";

    const terminal = new Terminal({
      // unicode11 与 search 的高亮装饰都依赖 proposed API（terminal.unicode / registerDecoration）
      allowProposedApi: true,
      cursorBlink: true,
      fontFamily:
        "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      fontSize: cssNumber("--terminal-font-size"),
      lineHeight: cssNumber("--terminal-line-height"),
      scrollback: 5000,
      theme: terminalTheme(),
      // TUI 开启鼠标上报后点击归 TUI；macOS 按住 ⌥ 拖仍强制选区（其他平台按住 ⇧，xterm 内置），
      // 否则 opencode / htop 这类全程鼠标模式的程序里无法复制文本。与 Orca 默认一致
      macOptionClickForcesSelection: true,
      // 声明支持 kitty 键盘协议：TUI 推送 `CSI > flags u` 后，Shift+Enter 等组合由 xterm 按 CSI-u 编码。
      // 注意 Claude Code 只对白名单 TERM_PROGRAM 推送，不会主动探测，未协商时的 Shift+Enter 见 terminal-key-policy
      vtExtensions: { kittyKeyboard: true },
      // OSC 8 超链接与 web-links 识别出的 URL 共用一个出口
      linkHandler: { activate: openTerminalLink },
    });

    // 必须先于任何 loadAddon：web-links 内部的 provider 在病态换行上会同步抛错，包住才不会打死 renderer
    installGuardedLinkProviderRegistration(terminal, logger);
    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon();
    terminal.loadAddon(fitAddon);
    terminal.loadAddon(new Unicode11Addon());
    terminal.loadAddon(new WebLinksAddon(openTerminalLink));
    terminal.loadAddon(searchAddon);
    // 中文 / emoji 宽度按 Unicode 11 计算，避免 CLI 表格错位
    terminal.unicode.activeVersion = "11";

    const session: TerminalSession = {
      id,
      tab,
      terminal,
      fitAddon,
      searchAddon,
      hostEl,
      opening: new AbortController(),
      renderedRevision: 0,
      writable: false,
      restarted: false,
      opened: false,
      exited: false,
      disposed: false,
      webglDisabled: false,
      titleListeners: new Set(),
      exitListeners: new Set(),
      noticeListeners: new Set(),
      searchRequestListeners: new Set(),
      searchResultListeners: new Set(),
    };
    sessions.set(id, session);
    ensureThemeObserver();
    syncTerminalLocalization();

    terminal.attachCustomKeyEventHandler((event) =>
      handleTerminalKey(session, event),
    );
    attachWheelNormalizer(session);

    terminal.onTitleChange((title) => {
      for (const listener of session.titleListeners) listener(title);
    });

    searchAddon.onDidChangeResults((result) => {
      for (const listener of session.searchResultListeners) listener(result);
    });

    terminal.onData((data) => {
      const view = session.view;
      if (!view || session.exited) return;
      // dsh 的视图在排队的输入超过上限时整个进入失败态；超限的一次粘贴不发出，提示后终端照常可用
      const limit = view.state.getSnapshot().environment?.maxInputBytes;
      if (
        limit !== undefined &&
        new TextEncoder().encode(data).byteLength > limit
      ) {
        for (const listener of session.noticeListeners)
          listener(t("errors.inputTooLarge"));
        return;
      }
      view.write(data);
    });

    void connectTerminal(session);
    syncRetention();
    return id;
  }

  /** 连上宿主上的终端（草稿对话先转正，见 openTerminalView）。 */
  async function connectTerminal(session: TerminalSession): Promise<void> {
    if (session.disposed || disposed) return;
    const signal = session.opening.signal;
    let view: TerminalView;
    try {
      // 已经重启过一次的终端再报 unknown_session，多半是会话归档/删除（见下面的结束态处理），不再重试
      view = await openTerminalViewWhenReady(session.tab, signal, !session.restarted);
    } catch (error) {
      if (signal.aborted) return;
      const code = error instanceof Error ? error.message : "";
      if (
        code === "session_archived" ||
        (session.restarted && code === "unknown_session")
      ) {
        // 会话归档/删除后宿主会回收终端并触发重连，这是预期结束态，不再记为 error 上报。
        if (!session.exited) {
          session.exited = true;
          session.terminal.writeln(`\r\n${t("exited", { code: "-" })}`);
          for (const listener of session.exitListeners) listener();
        }
        return;
      }
      logger.error("open failed", { sessionId: session.tab.sessionId, error });
      session.terminal.writeln(t("errors.startFailed"));
      return;
    }
    // 打开期间组件/插件可能已经撤销，不能给销毁后的 xterm 重新挂上输出。
    if (signal.aborted || session.disposed || disposed) return;
    session.view = view;
    session.renderedRevision = 0;
    session.writable = false;
    const unmount = view.mount();
    const unsubscribe = view.state.subscribe(() => {
      applyViewState(session, view);
    });
    session.release = () => {
      unsubscribe();
      unmount();
    };
    applyViewState(session, view);
    syncRetention();
  }

  /**
   * 打开终端视图，启动早期或组件重挂载期间遇到短暂未就绪时有限次重试。
   *
   * `ensureHostSession` 已等待 `app.ready`，但标签可能在宿主会话同步或重挂载瞬间短暂报
   * `unknown_session` / `session_unavailable`。这里在短窗口内重试，真正不存在的会话仍会尽快失败。
   */
  async function openTerminalViewWhenReady(
    tab: TerminalTabIdentity,
    signal: AbortSignal,
    retryUnknown: boolean,
  ): Promise<TerminalView> {
    const attempts = 6;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await openTerminalView(tab, signal);
      } catch (error) {
        if (
          signal.aborted ||
          attempt >= attempts ||
          !sessionNotReady(error, retryUnknown)
        )
          throw error;
        await waitForRetry(300, signal);
      }
    }
  }

  function sessionNotReady(error: unknown, retryUnknown: boolean): boolean {
    if (!(error instanceof Error)) return false;
    if (error.message === "session_unavailable") return true;
    return retryUnknown && error.message === "unknown_session";
  }

  /** 可被 abort 打断的延时，避免撤销后还挂着重试。 */
  function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  /** 把视图状态落到 xterm 上：待写的屏幕帧、输入开关、shell 家族与结束提示。 */
  function applyViewState(session: TerminalSession, view: TerminalView): void {
    if (session.disposed || session.view !== view) return;
    const state = view.state.getSnapshot();
    const render = state.render;
    if (render !== undefined && render.revision > session.renderedRevision) {
      session.renderedRevision = render.revision;
      const frame = render.frame;
      if (frame.type === "snapshot") {
        // 每次连上（含页面重载后）宿主先给出完整屏幕：清空后按宿主的尺寸写入，写完再按容器尺寸调整
        session.restarted = false;
        session.terminal.reset();
        session.terminal.resize(frame.info.cols, frame.info.rows);
      }
      // 宿主等 xterm 解析完这一帧才发下一帧（流控）
      session.terminal.write(
        frame.type === "snapshot" ? frame.screen : frame.data,
        () => {
          if (session.disposed || session.view !== view) return;
          view.acknowledge(render.revision);
          if (frame.type === "snapshot") fitTerminalSession(session.id);
        },
      );
    }
    session.terminal.options.disableStdin = !state.writable;
    if (state.writable && !session.writable) fitTerminalSession(session.id);
    session.writable = state.writable;
    if (state.info !== undefined)
      session.shell = shellKindOf(state.info.shell.path);
    reportEnd(session, state);
  }

  /** 结束态只提示一次：shell 退出、起不来、终端数达上限或连接断开。 */
  function reportEnd(session: TerminalSession, state: TerminalViewState): void {
    if (session.exited) return;
    const info = state.info;
    let message: string | undefined;
    if (info?.state === "exited" || state.phase === "closed") {
      message = t("exited", { code: info?.exitCode ?? "-" });
    } else if (info?.state === "failed") {
      logger.error("start failed", {
        sessionId: session.tab.sessionId,
        error: new Error(info.error ?? "terminal failed"),
      });
      message = t("errors.startFailed");
    } else if (state.phase === "failed") {
      if (state.issue === "missingTerminal" && !session.restarted) {
        restartTerminal(session);
        return;
      }
      if (state.issue === "terminalLimit") {
        message = t("errors.terminalLimit");
      } else {
        logger.error("connection failed", {
          sessionId: session.tab.sessionId,
          issue: state.issue,
          error: new Error(state.error ?? "terminal failed"),
        });
        message = t("errors.connectionLost");
      }
    }
    if (message === undefined) return;
    session.exited = true;
    session.terminal.writeln(`\r\n${message}`);
    for (const listener of session.exitListeners) listener();
  }

  /**
   * 标签记着的终端在宿主上已经没了（宿主重启过，或空闲太久被回收）：同旧版重启应用后的行为，
   * 在原会话里起一个新的 shell。先关掉旧的对应，同一个内容 id 再打开就是新的。
   */
  function restartTerminal(session: TerminalSession): void {
    session.restarted = true;
    session.release?.();
    session.release = undefined;
    session.view = undefined;
    void closeTerminal(session.tab)
      .then(() => connectTerminal(session))
      .catch((error: unknown) => {
        logger.error("restart failed", {
          sessionId: session.tab.sessionId,
          error,
        });
      });
  }

  /** 把这个窗口里连着的终端告诉宿主，免得被当作无人持有而回收。 */
  function syncRetention(): void {
    if (disposed) return;
    void retainTerminals(
      [...sessions.values()].map((session) => session.tab),
    ).catch((error: unknown) => {
      logger.warn("retain failed", { error });
    });
  }

  function hasTerminalSession(handle: string): boolean {
    return sessions.has(handle);
  }

  function terminalSessionExited(handle: string): boolean {
    return sessions.get(handle)?.exited ?? false;
  }

  /** 把会话的 DOM 宿主挂进容器；xterm 实例只在首次 attach 时 open。 */
  function attachTerminalSession(handle: string, container: HTMLElement): void {
    const session = sessions.get(handle);
    if (!session || session.disposed) return;
    container.appendChild(session.hostEl);
    if (!session.opened) {
      session.opened = true;
      session.terminal.open(session.hostEl);
      attachWebglRenderer(session);
      syncTerminalLocalization();
    }
    fitTerminalSession(handle);
  }

  /**
   * 从容器摘下 DOM 宿主；xterm 与 PTY 保活，等待下一次 attach。
   *
   * 传入 container 时只在宿主仍在该容器内才移除：跨面板移动时新视图的 attach
   * 可能先于旧视图的 unmount 执行，无条件 remove 会把刚 reparent 过去的宿主误删。
   */
  function detachTerminalSession(
    handle: string,
    container?: HTMLElement,
  ): void {
    const session = sessions.get(handle);
    if (!session) return;
    if (container && session.hostEl.parentElement !== container) return;
    session.hostEl.remove();
  }

  /**
   * 视图可见且尺寸非零时按容器尺寸调整终端。
   *
   * 小缓冲区直接 resize；大缓冲区下行数立即生效（纵向便宜），列数 100ms 防抖：
   * 列变化要 reflow 整个回滚区并触发 SIGWINCH，拖拽分栏时逐帧执行会让 TUI 每帧整屏重绘。
   * 策略来自 VS Code 的 TerminalResizeDebouncer。
   */
  function fitTerminalSession(handle: string): void {
    const session = sessions.get(handle);
    if (!session || session.disposed || !session.opened) return;
    const bounds = session.hostEl.getBoundingClientRect();
    if (bounds.width === 0 || bounds.height === 0) return;
    const dims = session.fitAddon.proposeDimensions();
    if (!dims || !(dims.cols > 0) || !(dims.rows > 0)) return;

    const { terminal } = session;
    clearPendingResize(session);
    if (
      dims.cols === terminal.cols ||
      terminal.buffer.normal.length < RESIZE_DEBOUNCE_THRESHOLD_ROWS
    ) {
      applyResize(session, dims.cols, dims.rows);
      return;
    }
    applyResize(session, terminal.cols, dims.rows);
    session.pendingResizeTimer = setTimeout(() => {
      session.pendingResizeTimer = undefined;
      applyResize(session, dims.cols, dims.rows);
    }, RESIZE_DEBOUNCE_COLS_MS);
  }

  function clearPendingResize(session: TerminalSession): void {
    if (session.pendingResizeTimer === undefined) return;
    clearTimeout(session.pendingResizeTimer);
    session.pendingResizeTimer = undefined;
  }

  /** resize xterm 并同步给宿主；视图只在行列相对宿主记录的实际变化、且这一端可写时才发出。 */
  function applyResize(
    session: TerminalSession,
    cols: number,
    rows: number,
  ): void {
    if (session.disposed) return;
    const { terminal } = session;
    if (cols !== terminal.cols || rows !== terminal.rows)
      terminal.resize(cols, rows);
    session.view?.resize(terminal.cols, terminal.rows);
  }

  function focusTerminalSession(handle: string): void {
    sessions.get(handle)?.terminal.focus();
  }

  function terminalHasSelection(handle: string): boolean {
    return sessions.get(handle)?.terminal.hasSelection() ?? false;
  }

  function copyTerminalSelection(handle: string): void {
    const session = sessions.get(handle);
    if (session) copySelection(session);
  }

  function pasteClipboardIntoTerminal(handle: string): void {
    const session = sessions.get(handle);
    if (session) pasteClipboard(session);
  }

  function selectAllInTerminal(handle: string): void {
    sessions.get(handle)?.terminal.selectAll();
  }

  /** 清掉回滚区，当前提示行成为首行；纯 xterm 侧操作，不依赖 shell 配合 */
  function clearTerminalScreen(handle: string): void {
    sessions.get(handle)?.terminal.clear();
  }

  /**
   * 把拖入的文件路径按当前 shell 家族的引号规则粘进终端。shell 未就绪或已退出时忽略：
   * 既不知道 shell 家族，粘进去的内容也没有去处。
   */
  function pasteDroppedPathsIntoTerminal(
    handle: string,
    paths: string[],
  ): void {
    const session = sessions.get(handle);
    if (!session?.shell || session.exited || paths.length === 0) return;
    pasteText(session, formatPathsForShell(paths, session.shell));
    session.terminal.focus();
  }

  /**
   * 在回滚区中查找。query 为空时清掉高亮；正则非法时 addon 会抛错，按无结果处理。
   * incremental：输入过程中若当前选区仍匹配新词则原地扩展，而不是跳到下一处。
   */
  function findInTerminal(
    handle: string,
    query: string,
    options: TerminalSearchOptions,
    direction: "next" | "previous" = "next",
    incremental = false,
  ): void {
    const session = sessions.get(handle);
    if (!session || session.disposed) return;
    if (!query) {
      clearTerminalSearch(handle);
      return;
    }
    const searchOptions: ISearchOptions = {
      ...options,
      incremental,
      decorations: searchDecorations(),
    };
    try {
      if (direction === "next")
        session.searchAddon.findNext(query, searchOptions);
      else session.searchAddon.findPrevious(query, searchOptions);
    } catch {
      session.searchAddon.clearDecorations();
      for (const listener of session.searchResultListeners)
        listener({ resultIndex: -1, resultCount: 0 });
    }
  }

  /** 清掉查找高亮；clearDecorations 不清 xterm 选区，否则当前匹配会残留为选中态。 */
  function clearTerminalSearch(handle: string): void {
    const session = sessions.get(handle);
    if (!session || session.disposed) return;
    session.searchAddon.clearDecorations();
    session.terminal.clearSelection();
  }

  function onTerminalSearchRequest(
    handle: string,
    listener: () => void,
  ): () => void {
    const session = sessions.get(handle);
    if (!session) return () => {};
    session.searchRequestListeners.add(listener);
    return () => session.searchRequestListeners.delete(listener);
  }

  function onTerminalSearchResults(
    handle: string,
    listener: (result: TerminalSearchResult) => void,
  ): () => void {
    const session = sessions.get(handle);
    if (!session) return () => {};
    session.searchResultListeners.add(listener);
    return () => session.searchResultListeners.delete(listener);
  }

  function onTerminalTitleChange(
    handle: string,
    listener: (title: string) => void,
  ): () => void {
    const session = sessions.get(handle);
    if (!session) return () => {};
    session.titleListeners.add(listener);
    return () => session.titleListeners.delete(listener);
  }

  function onTerminalNotice(
    handle: string,
    listener: (message: string) => void,
  ): () => void {
    const session = sessions.get(handle);
    if (!session) return () => {};
    session.noticeListeners.add(listener);
    return () => session.noticeListeners.delete(listener);
  }

  function onTerminalExit(handle: string, listener: () => void): () => void {
    const session = sessions.get(handle);
    if (!session) return () => {};
    if (session.exited) {
      listener();
      return () => {};
    }
    session.exitListeners.add(listener);
    return () => session.exitListeners.delete(listener);
  }

  /**
   * 断开与宿主终端的连接并销毁 xterm 实例；关闭标签或 scope 回收时调用。shell 由调用方另行结束（closeTerminal），
   * 没打开过的恢复标签在这里没有会话，却可能对应着页面重载前起的 shell。
   */
  function disposeTerminalSession(handle: string): void {
    const session = sessions.get(handle);
    if (!session) return;
    destroySession(session);
    syncRetention();
  }

  function destroySession(session: TerminalSession): void {
    session.disposed = true;
    sessions.delete(session.id);
    if (!sessions.size) {
      themeObserver?.disconnect();
      themeObserver = undefined;
      if (focusRecovery) window.removeEventListener("focus", focusRecovery);
      focusRecovery = undefined;
    }
    session.opening.abort();
    session.release?.();
    session.release = undefined;
    session.view = undefined;
    clearPendingResize(session);
    // terminal.dispose 会一并销毁 addon；先清引用，避免 onContextLoss 在销毁途中再走回落逻辑
    session.webglAddon = undefined;
    session.terminal.dispose();
    session.hostEl.remove();
  }

  /**
   * 插件撤销（停用、卸载、热替换）时销毁全部会话并摘掉全局监听。宿主上的 shell 不在这里结束：停用时宿主一半
   * 随之停掉；热替换时应用已移除这些标签，窗口持有随终端模型一起释放，没人持有的 shell 由宿主按空闲回收。
   */
  function disposeTerminalSessions(): void {
    if (disposed) return;
    disposed = true;
    for (const session of [...sessions.values()]) destroySession(session);
    themeObserver?.disconnect();
    themeObserver = undefined;
    if (focusRecovery) window.removeEventListener("focus", focusRecovery);
    focusRecovery = undefined;
  }

  return {
    syncTerminalLocalization,
    createTerminalSession,
    hasTerminalSession,
    terminalSessionExited,
    attachTerminalSession,
    detachTerminalSession,
    fitTerminalSession,
    focusTerminalSession,
    terminalHasSelection,
    copyTerminalSelection,
    pasteClipboardIntoTerminal,
    selectAllInTerminal,
    clearTerminalScreen,
    pasteDroppedPathsIntoTerminal,
    findInTerminal,
    clearTerminalSearch,
    onTerminalSearchRequest,
    onTerminalSearchResults,
    onTerminalTitleChange,
    onTerminalNotice,
    onTerminalExit,
    disposeTerminalSession,
    disposeTerminalSessions,
  };
}
export type TerminalSessions = ReturnType<typeof createTerminalSessions>;
