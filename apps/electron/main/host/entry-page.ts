/**
 * 网页应用的入口页：页面标题、图标与启动画面，加上启动壳（packages/client/shell，加载界面插件、把 #root 交给渲染器）的脚本。
 * 启动画面在 #root 里：应用挂载时清空 #root，启动画面随之消失，不需要另外通知。
 * 启动失败由启动壳经 preload 告诉主进程，显示生命线页（见 lifeline/lifeline.ts）。界面样式全部由应用与插件自己提供。
 */

import { APP_DISPLAY_NAME } from "@shared/app-name";

/** FtAi 标识，与渲染进程的 packages/client/app/src/client/assets/ftai-mark.svg 相同；主进程不引用渲染进程的资源，所以内联一份。 */
const FTAI_MARK = `<svg width="24" height="24" viewBox="0 0 24.0702 24" fill="none" xmlns="http://www.w3.org/2000/svg">`
  + `<defs><clipPath id="ftai-mark-clip"><path d="M19.1579 0H4.91228C2.1993 0 0 2.19289 0 4.89796V19.102C0 21.8071 2.1993 24 4.91228 24H19.1579C21.8709 24 24.0702 21.8071 24.0702 19.102V4.89796C24.0702 2.19289 21.8709 0 19.1579 0Z"/></clipPath></defs>`
  + `<g clip-path="url(#ftai-mark-clip)">`
  + `<path d="M23.5789 0H0.491228C0.21993 0 0 0.219289 0 0.489796V4.40816C0 4.67868 0.21993 4.89796 0.491228 4.89796H23.5789C23.8503 4.89796 24.0702 4.67868 24.0702 4.40816V0.489796C24.0702 0.219289 23.8503 0 23.5789 0Z" fill="#0000FF"/>`
  + `<path d="M24.0702 9.3338C24.0702 8.88801 23.5215 8.67399 23.2182 9.00147L15.5094 17.3232C15.417 17.423 15.2871 17.48 15.1509 17.4806L10.3653 17.5029C10.2291 17.5035 10.0992 17.5606 10.0068 17.6604L4.89504 23.1779C4.6044 23.4916 4.82754 24 5.25587 24H23.579C23.8503 24 24.0702 23.7807 24.0702 23.5102V9.3338Z" fill="#95B6F5"/>`
  + `<path d="M18.8157 8.08163C19.2438 8.08163 19.4671 8.58965 19.1769 8.90346L14.4398 14.0256C14.3468 14.1261 14.2158 14.1833 14.0786 14.1833H9.29548C9.15831 14.1833 9.02737 14.2405 8.93438 14.3411L0.852325 23.0785C0.54909 23.4064 0 23.1925 0 22.7465V8.57143C0 8.30092 0.21993 8.08163 0.491228 8.08163H18.8157Z" fill="#0000FF"/>`
  + `</g></svg>`;

/**
 * 启动画面的样式。底色取应用主内容区的背景（packages/client/app/src/client/styles/index.css 的 --background），明暗跟随系统：
 * 此时应用还没读到用户的主题偏好，窗口的原生材质也跟随系统。只有顶部一条能拖窗，右上角除外：启动不起来时生命线页盖在它上面，入口与窗口按钮在那里（见 lifeline/lifeline.ts）。
 */
const STYLE = `
#ftai-splash { position: fixed; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 24px; background: oklch(1 0 0); }
#ftai-splash::before { content: ""; position: absolute; inset: 0 0 auto; height: 32px; -webkit-app-region: drag; }
#ftai-splash::after { content: ""; position: absolute; top: 0; right: 0; width: ${process.platform === "darwin" ? 160 : 298}px; height: 32px; -webkit-app-region: no-drag; }
#ftai-splash svg { width: 48px; height: 48px; }
#ftai-splash .spinner { width: 16px; height: 16px; border-radius: 50%; border: 2px solid rgb(0 0 0 / 10%); border-top-color: rgb(0 0 0 / 45%); animation: ftai-splash-spin 0.8s linear infinite; }
@media (prefers-color-scheme: dark) {
  #ftai-splash { background: oklch(0.185 0 0); }
  #ftai-splash .spinner { border-color: rgb(255 255 255 / 12%); border-top-color: rgb(255 255 255 / 55%); }
}
@keyframes ftai-splash-spin { to { transform: rotate(360deg); } }`;

/** 启动壳的脚本，相对入口页；主进程从启动壳的 dist 提供（见 web-app.ts）。 */
export const SHELL_SCRIPT = "./assets/shell.js";

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * 生成入口页。启动壳的脚本用 defer：它一执行就取 #root，要等文档解析完。
 * @returns 入口页 HTML。
 */
export function renderEntryPage(): string {
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(APP_DISPLAY_NAME)}</title>
    <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(FTAI_MARK)}" />
    <style>${STYLE}
    </style>
    <script defer src="${SHELL_SCRIPT}"></script>
  </head>
  <body>
    <div id="root"><div id="ftai-splash">${FTAI_MARK}<div class="spinner"></div></div></div>
  </body>
</html>
`;
}
