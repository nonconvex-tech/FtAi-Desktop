/**
 * Tabler Icons SVG geometry (@tabler/icons 3.46.0, outline).
 * MIT License
 *
 * Copyright (c) 2020-2026 Paweł Kuna
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { fileBadgeForName, fileIconMetadata, isVueFile, VUE_LOGO_PATHS, type FileIconName } from "./file-icon-metadata";

// 富文本渲染需要同步 SVG 字符串；这里只保存静态字形，扩展名规则仍由 file-icon-metadata 决定。
// name 沿用 Tabler 图标名（即组件渲染出的 tabler-icon-<name>），作为 data-file-icon 的稳定标识。
const SHAPES = new Map<FileIconName, { name: string; body: string }>([
  ["IconFile", { name: "file", body: '<path d="M14 3v4a1 1 0 0 0 1 1h4" /><path d="M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2" />' }],
  ["IconBook2", { name: "book-2", body: '<path d="M19 4v16h-12a2 2 0 0 1 -2 -2v-12a2 2 0 0 1 2 -2h12" /><path d="M19 16h-12a2 2 0 0 0 -2 2" /><path d="M9 8h6" />' }],
  ["IconBraces", { name: "braces", body: '<path d="M7 4a2 2 0 0 0 -2 2v3a2 3 0 0 1 -2 3a2 3 0 0 1 2 3v3a2 2 0 0 0 2 2" /><path d="M17 4a2 2 0 0 1 2 2v3a2 3 0 0 0 2 3a2 3 0 0 0 -2 3v3a2 2 0 0 1 -2 2" />' }],
  ["IconCode", { name: "code", body: '<path d="M7 8l-4 4l4 4" /><path d="M17 8l4 4l-4 4" /><path d="M14 4l-4 16" />' }],
  ["IconFileCode", { name: "file-code", body: '<path d="M14 3v4a1 1 0 0 0 1 1h4" /><path d="M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2" /><path d="M10 13l-1 2l1 2" /><path d="M14 13l1 2l-1 2" />' }],
  ["IconPhoto", { name: "photo", body: '<path d="M15 8h.01" /><path d="M3 6a3 3 0 0 1 3 -3h12a3 3 0 0 1 3 3v12a3 3 0 0 1 -3 3h-12a3 3 0 0 1 -3 -3v-12" /><path d="M3 16l5 -5c.928 -.893 2.072 -.893 3 0l5 5" /><path d="M14 14l1 -1c.928 -.893 2.072 -.893 3 0l3 3" />' }],
  ["IconLock", { name: "lock", body: '<path d="M5 13a2 2 0 0 1 2 -2h10a2 2 0 0 1 2 2v6a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2v-6" /><path d="M11 16a1 1 0 1 0 2 0a1 1 0 0 0 -2 0" /><path d="M8 11v-4a4 4 0 1 1 8 0v4" />' }],
  ["IconTerminal", { name: "terminal", body: '<path d="M5 7l5 5l-5 5" /><path d="M12 19l7 0" />' }],
  ["IconFileText", { name: "file-text", body: '<path d="M14 3v4a1 1 0 0 0 1 1h4" /><path d="M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2" /><path d="M9 9l1 0" /><path d="M9 13l6 0" /><path d="M9 17l6 0" />' }],
  ["IconPalette", { name: "palette", body: '<path d="M12 21a9 9 0 0 1 0 -18c4.97 0 9 3.582 9 8c0 1.06 -.474 2.078 -1.318 2.828c-.844 .75 -1.989 1.172 -3.182 1.172h-2.5a2 2 0 0 0 -1 3.75a1.3 1.3 0 0 1 -1 2.25" /><path d="M7.5 10.5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" /><path d="M11.5 7.5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" /><path d="M15.5 10.5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" />' }],
  ["IconAdjustments", { name: "adjustments", body: '<path d="M4 10a2 2 0 1 0 4 0a2 2 0 0 0 -4 0" /><path d="M6 4v4" /><path d="M6 12v8" /><path d="M10 16a2 2 0 1 0 4 0a2 2 0 0 0 -4 0" /><path d="M12 4v10" /><path d="M12 18v2" /><path d="M16 7a2 2 0 1 0 4 0a2 2 0 0 0 -4 0" /><path d="M18 4v1" /><path d="M18 9v11" />' }],
  ["IconFileZip", { name: "file-zip", body: '<path d="M6 20.735a2 2 0 0 1 -1 -1.735v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2h-1" /><path d="M11 17a2 2 0 0 1 2 2v2a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1v-2a2 2 0 0 1 2 -2" /><path d="M11 5l-1 0" /><path d="M13 7l-1 0" /><path d="M11 9l-1 0" /><path d="M13 11l-1 0" /><path d="M11 13l-1 0" /><path d="M13 15l-1 0" />' }],
  ["IconMusic", { name: "music", body: '<path d="M3 17a3 3 0 1 0 6 0a3 3 0 0 0 -6 0" /><path d="M13 17a3 3 0 1 0 6 0a3 3 0 0 0 -6 0" /><path d="M9 17v-13h10v13" /><path d="M9 8h10" />' }],
  ["IconVideo", { name: "video", body: '<path d="M15 10l4.553 -2.276a1 1 0 0 1 1.447 .894v6.764a1 1 0 0 1 -1.447 .894l-4.553 -2.276v-4" /><path d="M3 8a2 2 0 0 1 2 -2h8a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-8a2 2 0 0 1 -2 -2l0 -8" />' }],
  ["IconDatabase", { name: "database", body: '<path d="M4 6a8 3 0 1 0 16 0a8 3 0 1 0 -16 0" /><path d="M4 6v6a8 3 0 0 0 16 0v-6" /><path d="M4 12v6a8 3 0 0 0 16 0v-6" />' }],
  ["IconTypography", { name: "typography", body: '<path d="M4 20l3 0" /><path d="M14 20l7 0" /><path d="M6.9 15l6.9 0" /><path d="M10.2 6.3l5.8 13.7" /><path d="M5 20l6 -16l2 0l7 16" />' }],
]);

const BASE_ATTRIBUTES = 'aria-hidden="true" focusable="false"';

/** Tabler 描边图标的统一外壳：粗细、端点样式只在这里写一份。 */
export function strokeIconSvg(className: string, body: string, dataName?: string): string {
  const dataAttribute = dataName ? ` data-file-icon="${dataName}"` : "";
  return `<svg class="${className}"${dataAttribute} ${BASE_ATTRIBUTES} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
}

/** SVG 的字形、文字、颜色均来自内置白名单，文件名只参与类型查找，不插入 HTML。 */
export function fileIconHtml(name: string): string {
  const attributes = `class="markdown-link-icon" ${BASE_ATTRIBUTES}`;
  if (isVueFile(name)) {
    const paths = VUE_LOGO_PATHS.map(({ d, fill }) => `<path d="${d}" fill="${fill}"/>`).join("");
    return `<svg ${attributes} data-file-icon="vue" viewBox="0 0 16 16">${paths}</svg>`;
  }
  const badge = fileBadgeForName(name);
  if (badge) {
    return `<svg ${attributes} data-file-icon="${badge.text}" viewBox="0 0 16 16"><rect x="1" y="1" width="14" height="14" rx="3.5" fill="${badge.bg}"/><text x="8" y="11.4" text-anchor="middle" font-size="${badge.fontSize ?? 7}" font-weight="700" font-family="ui-sans-serif, system-ui, sans-serif" fill="${badge.fg}">${badge.text}</text></svg>`;
  }
  const style = fileIconMetadata(name);
  const shape = SHAPES.get(style.iconName) ?? SHAPES.get("IconFile")!;
  return strokeIconSvg(`markdown-link-icon ${style.colorClass}`, shape.body, shape.name);
}
