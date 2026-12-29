import {
  BrowserWindow,
  Menu,
  MenuItemConstructorOptions,
  type WebContents,
} from "electron";
import { APP_DISPLAY_NAME } from "@shared/app-name";
import type { EventContract } from "@shared/ipc/contract";
import {
  menuIpc,
  type AppMenuCommand,
  type AppMenuCommandPlacement,
  type AppMenuLabels,
} from "@shared/ipc/menu";
import { emit } from "./ipc/handle";
import { preferredLocale } from "./locale";

export interface MenuManagerOptions {
  getMainWindow: () => BrowserWindow | null;
  isDev: boolean;
  /** 「检查更新」与「导出诊断日志」：由主进程决定怎么办，引擎与界面都坏了时也能用。 */
  onCheckForUpdates: () => void;
  onExportDiagnostics: () => void;
}

const DEFAULT_LABELS: Record<string, string> = {
  open_settings: "设置…",
  new_chat: "新聊天",
  open_folder: "打开文件夹…",
  log_out: "注销",
  close_tab_or_window: "关闭标签页",
  edit_delete: "删除",
  zoom_in: "放大",
  zoom_out: "缩小",
  zoom_reset: "实际大小",
};

/** 这两项在界面加载不出来、没有人下发文案时也要用，按语言自带。 */
const LIFELINE_LABELS = {
  "zh-CN": { check_for_updates: "检查更新", export_diagnostics: "导出诊断日志" },
  "en-US": { check_for_updates: "Check for Updates", export_diagnostics: "Export Diagnostic Logs" },
};

/**
 * 原生应用菜单管理器：
 * 负责构建 macOS / Windows / Linux 原生菜单体系、热更新多语言文案与快捷键，并向渲染层广播菜单事件。
 */
export class MenuManager {
  private options: MenuManagerOptions;
  private labels: Record<string, string>;
  /** 功能模块的菜单命令，由渲染进程整份下发；未下发前为空。 */
  private commands: AppMenuCommand[] = [];
  private settingsAccelerator: string | null =
    process.platform === "darwin" ? "Cmd+," : "Ctrl+,";

  constructor(options: MenuManagerOptions) {
    this.options = options;
    this.labels = { ...DEFAULT_LABELS, ...LIFELINE_LABELS[preferredLocale()] };
  }

  checkForUpdates(): void {
    this.options.onCheckForUpdates();
  }

  exportDiagnostics(): void {
    this.options.onExportDiagnostics();
  }

  /**
   * 初始化并设置全局原生应用菜单。
   */
  setupMenu(): void {
    const template = this.buildMenuTemplate();
    const menu = Menu.buildFromTemplate(template);
    Menu.setApplicationMenu(menu);
  }

  /**
   * 整份更新内置菜单项文案与功能菜单命令，并重建应用菜单。
   * 命令列表整体替换：渲染进程每次都下发当前可用的全部命令，不在的即被移除。
   */
  sync(labels: AppMenuLabels, commands: AppMenuCommand[]): boolean {
    if (!labels || typeof labels !== "object" || !Array.isArray(commands)) return false;

    for (const [key, value] of Object.entries(labels)) {
      if (typeof value === "string" && value.trim()) {
        this.labels[key] = value;
      }
    }
    this.commands = commands.filter(isMenuCommand);

    this.setupMenu();
    return true;
  }

  /**
   * 动态设置「设置」菜单项的加速键。
   */
  setSettingsAccelerator(accelerator: string | null): boolean {
    this.settingsAccelerator = accelerator;
    this.setupMenu();
    return true;
  }

  /**
   * 开发菜单的重载/DevTools 必须显式作用于主窗口。
   *
   * Electron 的 reload / toggleDevTools 等 role 作用于 getFocusedWebContents()，
   * 而它会优先返回任意自报聚焦的 <webview> Guest；Guest 作为子 frame 的焦点又只是
   * 转发主窗口的焦点，所以只要内置浏览器有 Guest 存活，role 就永远落到网页上。
   */
  private withMainWebContents(action: (webContents: WebContents) => void): void {
    const win = this.options.getMainWindow();
    if (!win || win.isDestroyed()) return;
    action(win.webContents);
  }

  /**
   * 统一向渲染层分发菜单点击事件。
   */
  private dispatchEvent<P>(
    event: EventContract<P>,
    ...payload: [P] extends [void] ? [] : [payload: P]
  ): void {
    const win = this.options.getMainWindow();
    if (!win || win.isDestroyed()) return;

    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();

    emit(win.webContents, event, ...payload);
  }

  /** 指定位置的功能菜单命令，按给定位置的顺序排列；点击时把命令 key 回传给渲染进程执行。 */
  private commandItems(placements: AppMenuCommandPlacement[]): MenuItemConstructorOptions[] {
    return placements.flatMap((placement) => this.commands
      .filter((command) => command.placement === placement)
      .map((command) => ({
        id: command.key,
        label: command.label,
        click: () => this.dispatchEvent(menuIpc.runCommand, command.key),
      })));
  }

  private checkForUpdatesItem(): MenuItemConstructorOptions {
    return { id: "check_for_updates", label: this.labels.check_for_updates, click: this.options.onCheckForUpdates };
  }

  private exportDiagnosticsItem(): MenuItemConstructorOptions {
    return { id: "export_diagnostics", label: this.labels.export_diagnostics, click: this.options.onExportDiagnostics };
  }

  /**
   * 根据平台构建标准原生菜单模板。
   */
  private buildMenuTemplate(): MenuItemConstructorOptions[] {
    const isMac = process.platform === "darwin";
    // 菜单文案用显示名；macOS 菜单栏顶部的 App 名由 bundle 的 CFBundleName 决定，
    // 在 electron-builder.yml 的 mac.extendInfo 里写死（注释指向 packages/shared/app-name.ts）。
    const appName = APP_DISPLAY_NAME;
    const labels = this.labels;

    if (isMac) {
      return [
        // 1. macOS App 菜单
        {
          label: appName,
          submenu: [
            { role: "about", label: `关于 ${appName}` },
            this.checkForUpdatesItem(),
            ...this.commandItems(["app"]),
            { type: "separator" },
            {
              id: "open_settings",
              label: labels.open_settings || "设置…",
              accelerator: this.settingsAccelerator || undefined,
              click: () => this.dispatchEvent(menuIpc.openSettings),
            },
            { type: "separator" },
            { role: "services", label: "服务" },
            { type: "separator" },
            { role: "hide", label: `隐藏 ${appName}` },
            { role: "hideOthers", label: "隐藏其他" },
            { role: "unhide", label: "全部显示" },
            { type: "separator" },
            { role: "quit", label: `退出 ${appName}` },
          ],
        },
        // 2. 文件菜单
        {
          label: "文件",
          submenu: [
            {
              id: "new_chat",
              label: labels.new_chat || "新聊天",
              accelerator: "CmdOrCtrl+N",
              click: () => this.dispatchEvent(menuIpc.newChat),
            },
            {
              id: "open_folder",
              label: labels.open_folder || "打开文件夹…",
              accelerator: "CmdOrCtrl+O",
              click: () => this.dispatchEvent(menuIpc.openFolder),
            },
            { type: "separator" },
            // ⌘W 先关面板标签、没有标签才关窗口（对齐 VS Code），决策在渲染进程做；
            // 关闭窗口挪到 ⇧⌘W。webview Guest 聚焦时渲染进程收不到 keydown，必须走菜单加速键。
            {
              id: "close_tab_or_window",
              label: labels.close_tab_or_window || "关闭标签页",
              accelerator: "CmdOrCtrl+W",
              click: () => {
                // 「关于」等原生 NSPanel 作 key window 时 getFocusedWindow() 为 null，
                // 退回系统 performClose: 关掉面板，否则 ⌘W 会被主窗口吃掉
                if (!BrowserWindow.getFocusedWindow()) {
                  Menu.sendActionToFirstResponder("performClose:");
                  return;
                }
                this.dispatchEvent(menuIpc.closeTabOrWindow);
              },
            },
            { role: "close", label: "关闭窗口", accelerator: "Shift+CmdOrCtrl+W" },
            { type: "separator" },
            {
              id: "log_out",
              label: labels.log_out || "注销",
              click: () => this.dispatchEvent(menuIpc.logOut),
            },
          ],
        },
        // 3. 编辑菜单
        {
          label: "编辑",
          submenu: [
            { role: "undo", label: "撤销" },
            { role: "redo", label: "重做" },
            { type: "separator" },
            { role: "cut", label: "剪切" },
            { role: "copy", label: "复制" },
            { role: "paste", label: "粘贴" },
            {
              id: "edit_delete",
              label: labels.edit_delete || "删除",
              role: "delete",
              click: () => this.dispatchEvent(menuIpc.editDelete),
            },
            { role: "selectAll", label: "全选" },
          ],
        },
        // 4. 视图菜单
        {
          label: "视图",
          submenu: [
            {
              id: "zoom_in",
              label: labels.zoom_in || "放大",
              accelerator: "CmdOrCtrl+Plus",
              click: () => this.dispatchEvent(menuIpc.zoomIn),
            },
            {
              id: "zoom_out",
              label: labels.zoom_out || "缩小",
              accelerator: "CmdOrCtrl+-",
              click: () => this.dispatchEvent(menuIpc.zoomOut),
            },
            {
              id: "zoom_reset",
              label: labels.zoom_reset || "实际大小",
              accelerator: "CmdOrCtrl+0",
              click: () => this.dispatchEvent(menuIpc.zoomReset),
            },
            { type: "separator" },
            { role: "togglefullscreen", label: "切换全屏" },
            ...(this.options.isDev
              ? [
                  { type: "separator" as const },
                  { label: "重新加载", accelerator: "CmdOrCtrl+R", click: () => this.withMainWebContents((wc) => wc.reload()) },
                  { label: "强制重新加载", accelerator: "CmdOrCtrl+Shift+R", click: () => this.withMainWebContents((wc) => wc.reloadIgnoringCache()) },
                  { label: "切换开发者工具", accelerator: "Alt+CmdOrCtrl+I", click: () => this.withMainWebContents((wc) => wc.toggleDevTools()) },
                ]
              : []),
          ],
        },
        // 5. 窗口菜单：保留中文子项，用 windowMenu 让 macOS 在展开时补入平铺等原生命令。
        {
          label: "窗口",
          role: "windowMenu",
          submenu: [
            { role: "minimize", label: "最小化" },
            { role: "zoom", label: "缩放" },
            { type: "separator" },
            { role: "front", label: "前置全部窗口" },
          ],
        },
        // 6. 帮助菜单
        {
          label: "帮助",
          role: "help",
          submenu: [...this.commandItems(["help"]), this.exportDiagnosticsItem()],
        },
      ];
    }

    // Windows / Linux 标准菜单
    return [
      // 1. 文件菜单
      {
        label: "文件(&F)",
        submenu: [
          {
            id: "new_chat",
            label: labels.new_chat || "新聊天",
            accelerator: "Ctrl+N",
            click: () => this.dispatchEvent(menuIpc.newChat),
          },
          {
            id: "open_folder",
            label: labels.open_folder || "打开文件夹…",
            accelerator: "Ctrl+O",
            click: () => this.dispatchEvent(menuIpc.openFolder),
          },
          { type: "separator" },
          // 与 macOS 同源：Ctrl+W 先关面板标签，没有标签才关窗口，决策在渲染进程做
          {
            id: "close_tab_or_window",
            label: labels.close_tab_or_window || "关闭标签页",
            accelerator: "Ctrl+W",
            click: () => this.dispatchEvent(menuIpc.closeTabOrWindow),
          },
          { type: "separator" },
          {
            id: "open_settings",
            label: labels.open_settings || "设置…",
            accelerator: this.settingsAccelerator || "Ctrl+,",
            click: () => this.dispatchEvent(menuIpc.openSettings),
          },
          { type: "separator" },
          {
            id: "log_out",
            label: labels.log_out || "注销",
            click: () => this.dispatchEvent(menuIpc.logOut),
          },
          { type: "separator" },
          { role: "quit", label: "退出(&X)" },
        ],
      },
      // 2. 编辑菜单
      {
        label: "编辑(&E)",
        submenu: [
          { role: "undo", label: "撤销(&U)" },
          { role: "redo", label: "重做(&R)" },
          { type: "separator" },
          { role: "cut", label: "剪切(&T)" },
          { role: "copy", label: "复制(&C)" },
          { role: "paste", label: "粘贴(&P)" },
          {
            id: "edit_delete",
            label: labels.edit_delete || "删除(&D)",
            role: "delete",
            click: () => this.dispatchEvent(menuIpc.editDelete),
          },
          { role: "selectAll", label: "全选(&A)" },
        ],
      },
      // 3. 视图菜单
      {
        label: "视图(&V)",
        submenu: [
          {
            id: "zoom_in",
            label: labels.zoom_in || "放大",
            accelerator: "Ctrl+Plus",
            click: () => this.dispatchEvent(menuIpc.zoomIn),
          },
          {
            id: "zoom_out",
            label: labels.zoom_out || "缩小",
            accelerator: "Ctrl+-",
            click: () => this.dispatchEvent(menuIpc.zoomOut),
          },
          {
            id: "zoom_reset",
            label: labels.zoom_reset || "实际大小",
            accelerator: "Ctrl+0",
            click: () => this.dispatchEvent(menuIpc.zoomReset),
          },
          { type: "separator" },
          { role: "togglefullscreen", label: "切换全屏(&F)" },
          ...(this.options.isDev
            ? [
                { type: "separator" as const },
                { label: "重新加载(&R)", accelerator: "Ctrl+R", click: () => this.withMainWebContents((wc) => wc.reload()) },
                { label: "强制重新加载", accelerator: "Ctrl+Shift+R", click: () => this.withMainWebContents((wc) => wc.reloadIgnoringCache()) },
                { label: "开发者工具(&I)", accelerator: "Ctrl+Shift+I", click: () => this.withMainWebContents((wc) => wc.toggleDevTools()) },
              ]
            : []),
        ],
      },
      // 4. 帮助菜单
      {
        label: "帮助(&H)",
        role: "help",
        submenu: [
          // Windows / Linux 没有应用菜单，两种位置的命令都放在帮助菜单里
          this.checkForUpdatesItem(),
          ...this.commandItems(["app", "help"]),
          this.exportDiagnosticsItem(),
          { type: "separator" },
          { role: "about", label: `关于 ${appName}` },
        ],
      },
    ];
  }
}

const COMMAND_PLACEMENTS = new Set<string>(["app", "help"] satisfies AppMenuCommandPlacement[]);

/** IPC 边界上的形状校验：不合法的命令直接丢弃，不影响其余菜单。 */
function isMenuCommand(value: unknown): value is AppMenuCommand {
  if (!value || typeof value !== "object") return false;
  const command = value as Record<string, unknown>;
  return typeof command.key === "string"
    && command.key.length > 0
    && typeof command.label === "string"
    && command.label.trim().length > 0
    && typeof command.placement === "string"
    && COMMAND_PLACEMENTS.has(command.placement);
}
