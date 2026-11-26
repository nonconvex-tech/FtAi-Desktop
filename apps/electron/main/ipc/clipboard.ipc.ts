import { clipboard } from "electron";
import { clipboardIpc } from "@shared/ipc/clipboard";
import { handle } from "./handle";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 将剪贴板中的原生图片（截图、复制的图像对象）持久化至系统临时目录，
 * 返回临时 PNG 文件绝对路径以适配聊天附件管道。
 * Electron 44 起主进程剪贴板改为异步的 W3C 形态（`clipboard.read()` 返回 ClipboardItem），
 * 原来的 `readImage` 已删除；图像以 `image/png` 提供。
 */
async function saveClipboardImageToTempFile(): Promise<string | null> {
  const item = (await clipboard.read()).find((entry) => entry.types.includes("image/png"));
  if (item === undefined) return null;

  const pngBuffer = Buffer.from(await (await item.getType("image/png")).arrayBuffer());
  if (pngBuffer.length === 0) return null;

  const timestamp = Date.now();
  const randomSuffix = Math.random().toString(36).slice(2, 8);
  const tempPath = join(tmpdir(), `ftai-clipboard-${timestamp}-${randomSuffix}.png`);

  try {
    writeFileSync(tempPath, pngBuffer);
    return tempPath;
  } catch {
    return null;
  }
}

/**
 * 注册剪贴板中只能由主进程读取的部分（截图落盘）。
 */
export function registerClipboardIpc(): void {
  // 复制自 Finder / 资源管理器的文件引用不在这里解析：Electron 的 clipboard.read 对
  // public.file-url / FileNameW 等平台格式读取不稳定（Windows 只能拿到 UTF-16 乱码），
  // 渲染进程直接用 paste 事件的 clipboardData.files + getPathForFile 解析，与拖拽同一条链路。
  handle(clipboardIpc.readFiles, async () => {
    const tempImagePath = await saveClipboardImageToTempFile();
    return tempImagePath ? [tempImagePath] : [];
  });
}
