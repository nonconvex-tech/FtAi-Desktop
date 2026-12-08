import {
  app,
  Menu,
  MenuItemConstructorOptions,
  nativeImage,
  Tray,
  type BrowserWindow,
  type NativeImage,
} from "electron";
import { APP_DISPLAY_NAME } from "@shared/app-name";
import { menuIpc } from "@shared/ipc/menu";
import { trayIpc, type TrayMenuItem, type TrayMenuLabels, type TrayMenuSection, type TraySession } from "@shared/ipc/tray";
import { pickTraySectionIcons } from "@shared/tray-menu";
import { emit } from "./ipc/handle";
import { resolveTrayIconPath } from "./icon-utils";
import { rowOfSquares, withCornerBadgeDot, withIndicatorDot } from "./tray-bitmap";

export { resolveTrayIconPath };

export interface TrayManagerOptions {
  getMainWindow: () => BrowserWindow | null;
  onQuit: () => void;
}

const TOOLTIP = APP_DISPLAY_NAME;
const RECENT_SESSION_COUNT = 3;
const MAX_SESSION_TITLE_CHARS = 40;
const MAX_INLINE_PROJECT_CHARS = 20;

function truncateString(str: string, maxLength: number): string {
  if (!str) return "";
  const chars = Array.from(str);
  if (chars.length <= maxLength) return str;
  return `${chars.slice(0, maxLength - 1).join("")}…`;
}

/**
 * 插件块那一行左侧的应用图标。Electron 的原生菜单每项只有一个图标、只能放在文字左边，
 * 所以几个图标横排合成一张：每个缩到 SECTION_ICON_POINTS 点见方，相邻留 SECTION_ICON_GAP_POINTS 点，
 * 按 2 倍像素画（Retina 屏上不发虚）。个数与大小的上限见 `@shared/tray-menu`。
 * 尺寸取 macOS 菜单项图标常见的 16 点；间隔无依据，只为几个图标时不挤。
 */
const SECTION_ICON_POINTS = 16;
const SECTION_ICON_GAP_POINTS = 2;
const SECTION_ICON_SCALE = 2;

/** 把插件给的图标（已按上限筛过的 data URL）合成一张；一个都解不出来时返回 undefined，这一行不画图标（不画空图）。 */
function composeSectionIcon(icons: readonly string[]): NativeImage | undefined {
  const side = SECTION_ICON_POINTS * SECTION_ICON_SCALE;
  const squares: Buffer[] = [];
  for (const url of icons) {
    const image = nativeImage.createFromDataURL(url);
    if (image.isEmpty()) continue;
    // 缩到 2 倍像素的正方形；位图格式与 createFromBitmap 要的一致（同一平台的原生格式）
    const bitmap = image.resize({ width: side, height: side, quality: "best" }).toBitmap();
    if (bitmap.length === side * side * 4) squares.push(bitmap);
  }
  const row = rowOfSquares(squares, side, SECTION_ICON_GAP_POINTS * SECTION_ICON_SCALE);
  if (!row) return undefined;
  const composed = nativeImage.createFromBitmap(row.data, { width: row.width, height: row.height, scaleFactor: SECTION_ICON_SCALE });
  return composed.isEmpty() ? undefined : composed;
}

/**
 * 菜单栏图标旁「进行中」的圆点（照 Codex：有插件块在进行中，如有对话正在用电脑时，图标右边多一个圆点）：
 * 原图标右边隔 TRAY_DOT_GAP_POINTS 点画一个 TRAY_DOT_POINTS 点的圆点，尺寸与间隔无依据，按 Codex 截图的观感定。
 * 合成的图仍是模板图标，由系统按菜单栏的实际深浅着色，圆点与图标同色。不自己按深浅画：应用的外观设置写在
 * `nativeTheme.themeSource` 上，macOS 上 nativeTheme 读到的是应用外观而不是菜单栏的；菜单栏还会随壁纸变深浅。
 */
const TRAY_DOT_POINTS = 6;
const TRAY_DOT_GAP_POINTS = 3;

/** Windows 托盘角标合成的目标边长（像素）：覆盖 100%~200% DPI 常见托盘尺寸，同时避免对 256px .ico 逐像素循环。 */
const WINDOWS_TRAY_BADGE_SIZE = 32;

/** 合成带圆点的托盘图标；读不出位图时返回 undefined，调用方保留原图标。 */
function composeTrayIconWithDot(base: NativeImage, platform: NodeJS.Platform = process.platform): NativeImage | undefined {
  if (platform === "win32") {
    const size = base.getSize();
    const target = size.width > WINDOWS_TRAY_BADGE_SIZE || size.height > WINDOWS_TRAY_BADGE_SIZE
      ? base.resize({ width: WINDOWS_TRAY_BADGE_SIZE, height: WINDOWS_TRAY_BADGE_SIZE, quality: "best" })
      : base;
    const dotted = withCornerBadgeDot(target.toBitmap(), target.getSize());
    if (!dotted) return undefined;
    const composed = nativeImage.createFromBitmap(dotted.data, {
      width: dotted.width,
      height: dotted.height,
      scaleFactor: dotted.scale,
    });
    return composed.isEmpty() ? undefined : composed;
  }
  const dotted = withIndicatorDot(base.toBitmap({ scaleFactor: 2 }), base.getSize(), { gap: TRAY_DOT_GAP_POINTS, diameter: TRAY_DOT_POINTS });
  if (!dotted) return undefined;
  const composed = nativeImage.createFromBitmap(dotted.data, { width: dotted.width, height: dotted.height, scaleFactor: dotted.scale });
  if (composed.isEmpty()) return undefined;
  composed.setTemplateImage(true);
  return composed;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** 插件一块子菜单里的一项按契约的形状收下；形状不对的跳过。 */
function readSectionItem(item: unknown): TrayMenuItem[] {
  if (!isRecord(item) || typeof item.label !== "string") return [];
  if (item.kind === "action" && typeof item.id === "string" && typeof item.enabled === "boolean") {
    return [{ kind: "action", id: item.id, label: item.label, enabled: item.enabled }];
  }
  if (item.kind === "session" && typeof item.sessionId === "string") {
    return [{ kind: "session", sessionId: item.sessionId, label: item.label }];
  }
  return [];
}

/**
 * 渲染进程同步来的插件块按契约的形状收下：形状不对的块整块跳过、项逐个跳过，图标按 `pickTraySectionIcons` 截断，
 * 一份坏载荷不弄坏整个菜单，也不为它解码不限张数的图。不是数组时返回 undefined（沿用上一次的块）。
 */
function readSections(value: unknown): TrayMenuSection[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((section): TrayMenuSection[] => {
    if (!isRecord(section) || typeof section.id !== "string" || typeof section.label !== "string") return [];
    if (typeof section.emptyLabel !== "string" || !Array.isArray(section.items)) return [];
    return [{
      id: section.id,
      label: section.label,
      icons: pickTraySectionIcons(section.icons),
      items: section.items.flatMap(readSectionItem),
      emptyLabel: section.emptyLabel,
      ...(section.active === true ? { active: true } : {}),
    }];
  });
}

/**
 * 系统托盘管理器：
 * 负责托盘图标创建、点击唤起主窗口（Windows、Linux；macOS 只弹菜单）、进行中的圆点、多语言及菜单内容动态构建。
 */
export class TrayManager {
  private tray: Tray | null = null;
  private options: TrayManagerOptions;
  private currentLabels: TrayMenuLabels = {
    recent: "最近",
    more: "更多",
    newChat: "新建对话",
    openApp: "打开 FtAi",
    quit: "退出 FtAi",
    running: "运行中",
  };
  private currentSessions: TraySession[] = [];
  private currentRunning: TraySession[] = [];
  private currentSections: TrayMenuSection[] = [];
  /** 建托盘时用的原图标（macOS 上是模板图标），圆点去掉时换回它。 */
  private baseIcon: NativeImage | null = null;
  /** 菜单栏图标此刻是否带着进行中的圆点。 */
  private indicatorOn = false;

  constructor(options: TrayManagerOptions) {
    this.options = options;
  }

  /**
   * 初始化并创建系统托盘实例。
   */
  createTray(): Tray | null {
    if (this.tray) return this.tray;

    const iconPath = resolveTrayIconPath();
    let trayIcon = iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();

    // macOS 菜单栏图标设置为 Template Image 自动适配系统深浅模式，并约束标准尺寸
    if (process.platform === "darwin" && !trayIcon.isEmpty()) {
      trayIcon.setTemplateImage(true);

      // macOS 菜单栏图标标准逻辑尺寸为 16x16 ~ 18x18 pt。
      // 若因未匹配 @2x 或使用了高分辨率位图导致尺寸过大，主动等比缩放到 18x18 pt，
      // 避免托盘图标在 macOS 菜单栏中撑满高度或异常拉宽。
      if (typeof trayIcon.getSize === "function") {
        const size = trayIcon.getSize();
        if (size.width > 18 || size.height > 18) {
          const maxDim = Math.max(size.width, size.height);
          const scale = 18 / maxDim;
          if (typeof trayIcon.resize === "function") {
            trayIcon = trayIcon.resize({
              width: Math.max(1, Math.round(size.width * scale)),
              height: Math.max(1, Math.round(size.height * scale)),
              quality: "best",
            });
            trayIcon.setTemplateImage(true);
          }
        }
      }
    }

    try {
      this.tray = new Tray(trayIcon);
      this.baseIcon = trayIcon;
      this.tray.setToolTip(TOOLTIP);

      // 绑定鼠标交互。macOS 上单击、双击菜单栏图标只弹菜单（菜单挂在图标上，由系统弹出），不唤起、不恢复主窗口，
      // 照 Codex：用户只是想看一眼在跑什么、点「停止使用」，不该把窗口拽到前台；「打开 FtAi」在菜单里。
      // Windows 与 Linux 照旧：点击与双击统一唤起并置顶主窗口，不执行切换隐藏。
      const raisesWindow = process.platform !== "darwin";
      this.tray.on("click", () => {
        if (raisesWindow) this.showMainWindow();
      });

      this.tray.on("double-click", () => {
        if (raisesWindow) this.showMainWindow();
      });

      this.tray.on("right-click", () => {
        if (this.tray) {
          this.tray.popUpContextMenu();
        }
      });

      // 初始化托盘菜单
      this.rebuildMenu();
      return this.tray;
    } catch {
      return null;
    }
  }

  getTray(): Tray | null {
    return this.tray;
  }

  /**
   * 唤起并置顶主窗口。
   */
  showMainWindow(): void {
    const win = this.options.getMainWindow();
    if (!win || win.isDestroyed()) return;

    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    // macOS 上从菜单栏托盘点菜单项时 FtAi 不是活跃应用，`win.focus()` 只把窗口排到本应用的最前面，
    // 不一定把应用激活到别的应用之上，窗口仍被盖住。所以先抢一次激活，再聚焦窗口。
    // 只在 macOS 上这样做：Windows 与 Linux 的 `app.focus` 语义不同，那里照旧只聚焦窗口。
    if (process.platform === "darwin") app.focus({ steal: true });
    win.focus();
  }

  private mainWebContents() {
    const win = this.options.getMainWindow();
    return win && !win.isDestroyed() ? win.webContents : null;
  }

  /**
   * 接收前端多语言文案、会话列表与插件的块，动态重建托盘菜单。没给的部分保留上一次的。
   */
  syncMenu(labels: TrayMenuLabels, sessions: TraySession[], running?: TraySession[], sections?: TrayMenuSection[]): boolean {
    if (labels) {
      this.currentLabels = { ...this.currentLabels, ...labels };
    }
    if (Array.isArray(sessions)) {
      this.currentSessions = sessions;
    }
    if (Array.isArray(running)) {
      this.currentRunning = running;
    }
    // 插件块经渲染进程转来，按契约的形状校验后才用
    const nextSections = readSections(sections);
    if (nextSections) {
      this.currentSections = nextSections;
    }

    if (!this.tray) {
      this.createTray();
    }

    if (!this.tray) return false;
    this.rebuildMenu();
    this.updateIndicator();
    return true;
  }

  /**
   * 有插件块在进行中时托盘图标带圆点，否则换回原图标；状态没变不重复换。
   * macOS 在模板图标右侧加圆点，Windows 在正方形图标右下角叠加状态角标。
   */
  private updateIndicator(): void {
    const supported = process.platform === "darwin" || process.platform === "win32";
    const on = supported && this.currentSections.some((section) => section.active === true);
    if (on === this.indicatorOn || !this.tray) return;
    this.indicatorOn = on;
    if (!this.baseIcon || this.baseIcon.isEmpty()) return;
    // 合成不了时保留原图标
    const image = on ? composeTrayIconWithDot(this.baseIcon) : this.baseIcon;
    if (image) this.tray.setImage(image);
  }

  /**
   * 构建多层级托盘上下文菜单。
   */
  private rebuildMenu(): void {
    if (!this.tray) return;

    const labels = this.currentLabels;
    // 已在「运行中」的对话不在「最近」里重复列出（运行中排在上面，点了效果相同）
    const runningIds = new Set(this.currentRunning.map((session) => session.id));
    const sessions = this.currentSessions.filter((session) => !runningIds.has(session.id));
    const template: MenuItemConstructorOptions[] = [];

    // 「最近」「运行中」与插件的会话项点了是同一种反应：唤起主窗口，再让渲染进程打开那个对话
    const openSession = (sessionId: string) => {
      this.showMainWindow();
      emit(this.mainWebContents(), trayIpc.openSession, sessionId);
    };

    const createSessionMenuItem = (session: TraySession): MenuItemConstructorOptions => {
      const title = truncateString(session.title, MAX_SESSION_TITLE_CHARS);
      const project = session.project ? truncateString(session.project, MAX_INLINE_PROJECT_CHARS) : "";

      return {
        label: title,
        sublabel: project || undefined,
        click: () => openSession(session.id),
      };
    };

    // 插件子菜单里的一项。普通项点了只回传点击、不唤起主窗口（如「停止使用」不该把窗口弹出来）；灰的不挂 click
    const createSectionMenuItem = (sectionId: string, item: TrayMenuItem): MenuItemConstructorOptions => {
      const label = truncateString(item.label, MAX_SESSION_TITLE_CHARS);
      if (item.kind === "session") return { label, click: () => openSession(item.sessionId) };
      if (item.enabled === false) return { label, enabled: false };
      return {
        label,
        click: () => emit(this.mainWebContents(), trayIpc.sectionItem, { sectionId, itemId: item.id }),
      };
    };

    // 0. 插件的块：每块一行、带子菜单，排在最上面（照 Codex 菜单栏菜单的「Computer Use」）
    if (this.currentSections.length > 0) {
      for (const section of this.currentSections) {
        const icon = composeSectionIcon(section.icons);
        const items = section.items;
        template.push({
          label: truncateString(section.label, MAX_SESSION_TITLE_CHARS),
          ...(icon ? { icon } : {}),
          submenu: items.length > 0
            ? items.map((item) => createSectionMenuItem(section.id, item))
            // 没有项时子菜单只有一项灰色的空状态，不挂 click
            : [{ label: truncateString(section.emptyLabel, MAX_SESSION_TITLE_CHARS), enabled: false }],
        });
      }
      template.push({ type: "separator" });
    }

    // 1. 运行中：正在跑一轮或队列在跑的对话，最近开始的在前；没有时不出这一组
    if (this.currentRunning.length > 0) {
      template.push({ label: labels.running, enabled: false });
      for (const session of this.currentRunning) {
        template.push(createSessionMenuItem(session));
      }
      template.push({ type: "separator" });
    }

    // 2. 最近会话置顶列表 (前 3 条)
    if (sessions.length > 0) {
      template.push({
        label: labels.recent,
        enabled: false,
      });

      const topSessions = sessions.slice(0, RECENT_SESSION_COUNT);
      for (const session of topSessions) {
        template.push(createSessionMenuItem(session));
      }

      // 超过 3 条时收进「更多」子菜单
      if (sessions.length > RECENT_SESSION_COUNT) {
        const moreSessions = sessions.slice(RECENT_SESSION_COUNT);
        template.push({
          label: labels.more,
          submenu: moreSessions.map(createSessionMenuItem),
        });
      }

      template.push({ type: "separator" });
    }

    // 3. 核心操作项
    template.push({
      label: labels.newChat,
      click: () => {
        this.showMainWindow();
        // 与应用菜单「新聊天」同一事件，渲染进程只维护一份新建对话动作
        emit(this.mainWebContents(), menuIpc.newChat);
      },
    });

    template.push({
      label: labels.openApp,
      click: () => {
        this.showMainWindow();
      },
    });

    template.push({ type: "separator" });

    // 4. 退出应用
    template.push({
      label: labels.quit,
      click: () => {
        this.options.onQuit();
      },
    });

    const menu = Menu.buildFromTemplate(template);
    this.tray.setContextMenu(menu);
  }

  /**
   * 销毁托盘。
   */
  destroy(): void {
    this.indicatorOn = false;
    if (this.tray && !this.tray.isDestroyed()) {
      this.tray.destroy();
      this.tray = null;
    }
  }
}
