/**
 * 诊断包：最近三天的应用日志加一份基本信息，去掉个人信息后存成 zip，由用户自己决定发给谁。全部在主进程里做，引擎不在也能导出。
 */
import { readFile, writeFile } from "node:fs/promises";
import { arch, release, totalmem, type } from "node:os";
import { join } from "node:path";
import { setImmediate as breathe } from "node:timers/promises";
import { app, dialog, shell, type BrowserWindow } from "electron";
import { redact } from "@shared/errors";
import type { HostStatus } from "../host/host-manager";
import { getAppLogDir, getDailyLogFilename } from "../ipc/logger.ipc";
import { preferredLocale } from "../locale";
import { zip, type ZipEntry } from "./zip";

const LOG_DAYS = 3;
/** 一次处理这么多行就让一让，几十 MB 的日志也不卡住窗口。 */
const LINES_AT_ONCE = 2_000;

const COPY = {
  "zh-CN": { name: "FtAi-诊断日志", title: "导出诊断日志", failed: "诊断日志没有导出", failedDetail: "没能写入所选的位置，请换一个位置再试。" },
  "en-US": { name: "FtAi-diagnostics", title: "Export Diagnostic Logs", failed: "The diagnostic logs were not exported", failedDetail: "The chosen location could not be written to. Try another one." },
} as const;

async function redactLog(text: string): Promise<string> {
  const lines = text.split("\n");
  const clean: string[] = [];
  for (let start = 0; start < lines.length; start += LINES_AT_ONCE) {
    clean.push(redact(lines.slice(start, start + LINES_AT_ONCE).join("\n")));
    await breathe();
  }
  return clean.join("\n");
}

async function build(host: HostStatus, now: Date): Promise<Buffer> {
  const entries: ZipEntry[] = [];
  const missing: string[] = [];
  for (let back = 0; back < LOG_DAYS; back += 1) {
    const name = getDailyLogFilename(new Date(now.getFullYear(), now.getMonth(), now.getDate() - back));
    try {
      const text = await readFile(join(getAppLogDir(), name), "utf8");
      entries.push({ name: `logs/${name}`, data: Buffer.from(await redactLog(text), "utf8") });
    } catch (error) {
      missing.push(`${name}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
    }
  }
  const facts = {
    createdAt: now.toISOString(),
    appVersion: app.getVersion(),
    electron: process.versions.electron,
    system: `${type()} ${release()} ${arch()}`,
    memoryGB: Math.round(totalmem() / 2 ** 30),
    locale: app.getLocale(),
    uptimeSeconds: Math.round(process.uptime()),
    engine: "detail" in host ? { ...host, detail: redact(host.detail) } : { kind: host.kind },
    missingLogs: missing,
  };
  return zip([{ name: "info.json", data: Buffer.from(`${JSON.stringify(facts, null, 2)}\n`, "utf8") }, ...entries], now);
}

/** 问用户存到哪里，写好后在文件管理器里指给他看。 */
export async function exportDiagnostics(window: BrowserWindow | null, host: HostStatus): Promise<void> {
  const copy = COPY[preferredLocale()];
  const now = new Date();
  const stamp = [now.getFullYear(), now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes()].map((part) => String(part).padStart(2, "0"));
  const options = {
    title: copy.title,
    defaultPath: join(app.getPath("downloads"), `${copy.name}-${stamp.slice(0, 3).join("")}-${stamp.slice(3).join("")}.zip`),
    filters: [{ name: "ZIP", extensions: ["zip"] }],
  };
  const { canceled, filePath } = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options));
  if (canceled || !filePath) return;
  try {
    await writeFile(filePath, await build(host, now), { mode: 0o600 });
    shell.showItemInFolder(filePath);
  } catch (error) {
    console.error("[Diagnostics] could not write the bundle:", error);
    const failure = { type: "error" as const, message: copy.failed, detail: copy.failedDetail };
    await (window ? dialog.showMessageBox(window, failure) : dialog.showMessageBox(failure));
  }
}
