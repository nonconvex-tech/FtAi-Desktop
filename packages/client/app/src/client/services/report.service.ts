import { call, hasDesktopBridge } from "@/lib/ipc";
import { dialogIpc } from "@shared/ipc/dialog";
import { ftaiFiles } from "@/services/rust/files.rust";

/** 文件名里避免冒号与斜杠：冒号在 Windows 上是非法字符。 */
function defaultFileName(title: string, extension: "md" | "html"): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = [
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`,
  ].join("_");
  return `${title}_${stamp}.${extension}`;
}

async function saveReportFile(
  title: string,
  extension: "md" | "html",
  contents: string,
): Promise<void> {
  const filterName = extension === "md" ? "Markdown" : "HTML";
  let destination: string | undefined;
  if (hasDesktopBridge()) {
    const res = await call(dialogIpc.showSaveDialog, {
      defaultPath: defaultFileName(title, extension),
      filters: [{ name: filterName, extensions: [extension] }],
    });
    if (res.canceled || !res.filePath) return;
    destination = res.filePath;
  }
  if (!destination) return;
  // 落盘经宿主的 files 插件按 UTF-8 写入
  await ftaiFiles.writeText(destination, contents);
}

/**
 * 报告接口：导出 Markdown/HTML、复制 Markdown。
 * 分享 HTML（上传生成链接）只有 AIQA 用，随它一起移出。
 */
export interface ReportService {
  /** 触发系统保存对话框，落盘 .md 文件 */
  exportMarkdown(title: string, markdown: string): Promise<void>;
  /** 触发系统保存对话框，落盘 .html 文件 */
  exportHtml(title: string, html: string): Promise<void>;
  /** 复制到剪贴板 */
  copyMarkdown(markdown: string): Promise<void>;
}

export const reportService: ReportService = {
  async exportMarkdown(title, markdown) {
    await saveReportFile(title, "md", markdown);
  },
  async exportHtml(title, html) {
    await saveReportFile(title, "html", html);
  },
  async copyMarkdown(markdown) {
    await navigator.clipboard.writeText(markdown);
  },
};
