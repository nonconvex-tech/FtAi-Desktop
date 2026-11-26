/**
 * 宿主故障或界面加载失败时窗口里显示的页面，以及另一份安装占着数据目录时的对话框文案。这时没有可用的网页应用，只能由
 * 主进程直接给出。
 */

import { APP_URL } from "./web-app";

interface FailurePageCopy {
  hostStopped: string;
  hostSpawnBlocked: string;
  hostSpawnBlockedHint: string;
  restarting: (seconds: number) => string;
  retry: string;
  bootFailed: string;
  reload: string;
  occupied: string;
  occupiedDetail: (installation: string) => string;
  takeOver: string;
  quit: string;
}

const COPY: Record<"zh-CN" | "en-US", FailurePageCopy> = {
  "zh-CN": {
    hostStopped: "后台服务意外退出",
    hostSpawnBlocked: "后台服务无法启动",
    hostSpawnBlockedHint: "系统安全策略或安全软件（如 Windows 智能应用控制 / Defender）可能拦截了后台服务组件，请检查拦截记录并将应用目录加入信任后重试。",
    restarting: seconds => `将在 ${String(seconds)} 秒后自动重启。`,
    retry: "重试启动",
    bootFailed: "界面加载失败",
    reload: "重新加载",
    occupied: "另一份 FtAi 正在使用这台电脑上的数据",
    occupiedDetail: installation => `${installation} 的后台服务正在运行。要改用现在打开的这一份吗？那一份的后台服务会在进行中的对话结束后退出。`,
    takeOver: "改用这一份",
    quit: "退出",
  },
  "en-US": {
    hostStopped: "The background service stopped unexpectedly",
    hostSpawnBlocked: "The background service could not start",
    hostSpawnBlockedHint: "System security policies or antivirus software (such as Windows Smart App Control or Defender) may be blocking the background service binary. Check security alerts, allow the app folder, and retry.",
    restarting: seconds => `Restarting automatically in ${String(seconds)} s.`,
    retry: "Retry",
    bootFailed: "The interface failed to load",
    reload: "Reload",
    occupied: "Another copy of FtAi is using the data on this computer",
    occupiedDetail: installation => `The background service of ${installation} is running. Switch to the copy you just opened? The other background service exits once its running conversations finish.`,
    takeOver: "Switch to this copy",
    quit: "Quit",
  },
};

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** 按 Electron 报告的界面语言（`app.getLocale()`）选文案。 */
function pickLocale(locale: string): "zh-CN" | "en-US" {
  return locale.toLowerCase().startsWith("zh") ? "zh-CN" : "en-US";
}

/**
 * @param lang - 文案语言。
 * @param title - 标题（纯文本）。
 * @param body - 标题下的正文（已转义的 HTML）。
 * @param diagnostic - 完整诊断，原样放进可展开区域。
 */
function pageUrl(lang: string, title: string, body: string, diagnostic: string): string {
  const html = `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>`
    // 这时窗口只有这一页，整页都能拖窗；文字要能选中，链接与诊断要能点，各自退出拖窗。
    + "<style>html{color-scheme:light dark}body{margin:0;padding:48px;box-sizing:border-box;min-height:100vh;-webkit-app-region:drag;font:14px -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif}"
    + "h1{font-size:20px;margin:0 0 12px}p,details{-webkit-app-region:no-drag}pre{white-space:pre-wrap;font-size:12px;opacity:.75;max-height:60vh;overflow:auto}</style></head>"
    + `<body><h1>${escapeHtml(title)}</h1>${body}`
    + `<details><summary>diagnostic</summary><pre>${escapeHtml(diagnostic)}</pre></details></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/**
 * 宿主故障页：宿主随后自动重启，就绪后窗口换回网页应用。
 * @param locale - Electron 报告的界面语言（`app.getLocale()`）。
 * @param message - 故障摘要。
 * @param diagnostic - 完整诊断。
 * @param retryInSeconds - 距离自动重启的秒数。
 * @returns 可直接 `loadURL` 的 data URL。
 */
export function failurePageUrl(locale: string, message: string, diagnostic: string, retryInSeconds: number): string {
  const lang = pickLocale(locale);
  const copy = COPY[lang];
  return pageUrl(lang, copy.hostStopped, `<p>${escapeHtml(message)}</p><p>${escapeHtml(copy.restarting(retryInSeconds))}</p>`, diagnostic);
}

/**
 * 宿主进程多次拉起失败（如 Windows Smart App Control / 安全软件拦截返回 spawn UNKNOWN）：
 * 停止自动重试避免反复阻塞主线程，给出排查引导与手动重试链接（回到固定来源触发重新拉起）。
 */
export function spawnBlockedFailurePageUrl(locale: string, message: string, diagnostic: string): string {
  const lang = pickLocale(locale);
  const copy = COPY[lang];
  return pageUrl(
    lang,
    copy.hostSpawnBlocked,
    `<p>${escapeHtml(message)}</p><p>${escapeHtml(copy.hostSpawnBlockedHint)}</p><p><a href="${APP_URL}">${escapeHtml(copy.retry)}</a></p>`,
    diagnostic,
  );
}

/**
 * 界面加载失败页：宿主在运行，但页面的启动壳没能启动全部界面插件。重启宿主通常无济于事，
 * 不自动重试，由用户重新加载网页应用（链接回到固定来源，窗口的导航限制放行它）。
 * @param locale - Electron 报告的界面语言（`app.getLocale()`）。
 * @param diagnostic - 启动壳报告的失败说明。
 * @returns 可直接 `loadURL` 的 data URL。
 */
export function bootFailurePageUrl(locale: string, diagnostic: string): string {
  const lang = pickLocale(locale);
  const copy = COPY[lang];
  return pageUrl(lang, copy.bootFailed, `<p><a href="${APP_URL}">${escapeHtml(copy.reload)}</a></p>`, diagnostic);
}

/** 另一份安装的宿主占着数据目录时问用户的对话框：按钮依次是改用这一份、退出。 */
export interface OccupiedDialogCopy {
  message: string;
  detail: string;
  buttons: [takeOver: string, quit: string];
}

/**
 * @param locale - Electron 报告的界面语言（`app.getLocale()`）。
 * @param executable - 占着数据目录的那个宿主的可执行文件。
 * @param version - 它的版本；没有时为 null。
 */
export function occupiedDialogCopy(locale: string, executable: string, version: string | null): OccupiedDialogCopy {
  const copy = COPY[pickLocale(locale)];
  const installation = version === null ? executable : `${executable} (${version})`;
  return { message: copy.occupied, detail: copy.occupiedDetail(installation), buttons: [copy.takeOver, copy.quit] };
}
