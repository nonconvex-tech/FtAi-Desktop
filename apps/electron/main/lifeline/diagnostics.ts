/**
 * 诊断包：最近三天的应用日志加一份基本信息，去掉个人信息后存成 zip，由用户自己决定发给谁，或随反馈发给我们（feedback.ts）。
 * 全部在主进程里做，引擎不在也能导出。
 */
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { arch, release, tmpdir, totalmem, type } from "node:os";
import { join } from "node:path";
import { setImmediate as breathe } from "node:timers/promises";
import { app, dialog, shell, type BrowserWindow } from "electron";
import { redact } from "@shared/errors";
import type { HostStatus } from "../host/host-manager";
import { getAppLogDir, getDailyLogFilename } from "../ipc/logger.ipc";
import { preferredLocale } from "../locale";
import { mainLog } from "../main-log";
import { newestWithin, zip, type ZipEntry } from "./zip";

const LOG_DAYS = 3;
/** 一次处理这么多行就让一让，几十 MB 的日志也不卡住窗口。 */
const LINES_AT_ONCE = 2_000;

const COPY = {
  "zh-CN": { name: "FtAi-诊断日志", feedbackName: "FtAi-问题反馈", title: "导出诊断日志", feedbackTitle: "把反馈存成文件", failed: "文件没有存下来", failedDetail: "没能写入所选的位置，请换一个位置再试。" },
  "en-US": { name: "FtAi-diagnostics", feedbackName: "FtAi-feedback", title: "Export Diagnostic Logs", feedbackTitle: "Save Feedback to a File", failed: "The file was not saved", failedDetail: "The chosen location could not be written to. Try another one." },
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

export interface BundleOptions {
  /** 用户写的反馈，发不出去、存成文件时一起放进去。 */
  note?: string;
  /** 不放日志：用户不想附上时。 */
  withoutLogs?: boolean;
}

async function readLogs(now: Date): Promise<{ logs: ZipEntry[]; missing: string[] }> {
  const logs: ZipEntry[] = [];
  const missing: string[] = [];
  for (let back = 0; back < LOG_DAYS; back += 1) {
    const name = getDailyLogFilename(new Date(now.getFullYear(), now.getMonth(), now.getDate() - back));
    try {
      const text = await readFile(join(getAppLogDir(), name), "utf8");
      logs.push({ name: `logs/${name}`, data: Buffer.from(await redactLog(text), "utf8") });
    } catch (error) {
      missing.push(`${name}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
    }
  }
  return { logs, missing };
}

/** `limit` 是压缩后的上限：超了就只留更新的日志，直到放得下。 */
export async function buildDiagnostics(host: HostStatus, now: Date, { note, withoutLogs }: BundleOptions = {}, limit = Infinity): Promise<Buffer> {
  const { logs, missing } = withoutLogs ? { logs: [], missing: [] } : await readLogs(now);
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
  const total = logs.reduce((sum, { data }) => sum + data.length, 0);
  for (let budget = total; ; budget = Math.floor(budget / 2)) {
    const entries = [
      { name: "info.json", data: Buffer.from(`${JSON.stringify({ ...facts, logsTruncated: budget < total }, null, 2)}\n`, "utf8") },
      ...(note === undefined ? [] : [{ name: "feedback.txt", data: Buffer.from(note, "utf8") }]),
      ...newestWithin(logs, budget),
    ];
    const bundle = await zip(entries, now);
    if (bundle.length <= limit || budget === 0) return bundle;
  }
}

/** 写到临时目录，在文件管理器里指给用户看。 */
export async function revealDiagnostics(bundle: Buffer): Promise<void> {
  const file = join(await mkdtemp(join(tmpdir(), "ftai-diagnostics-")), `${COPY[preferredLocale()].name}.zip`);
  await writeFile(file, bundle, { mode: 0o600 });
  shell.showItemInFolder(file);
}

/** 问用户存到哪里，写好后在文件管理器里指给他看。 */
export async function exportDiagnostics(window: BrowserWindow | null, host: HostStatus, bundle: BundleOptions = {}): Promise<void> {
  const copy = COPY[preferredLocale()];
  const [title, name] = bundle.note === undefined ? [copy.title, copy.name] : [copy.feedbackTitle, copy.feedbackName];
  const now = new Date();
  const stamp = [now.getFullYear(), now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes()].map((part) => String(part).padStart(2, "0"));
  const options = {
    title,
    defaultPath: join(app.getPath("downloads"), `${name}-${stamp.slice(0, 3).join("")}-${stamp.slice(3).join("")}.zip`),
    filters: [{ name: "ZIP", extensions: ["zip"] }],
  };
  const { canceled, filePath } = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options));
  if (canceled || !filePath) return;
  try {
    await writeFile(filePath, await buildDiagnostics(host, now, bundle), { mode: 0o600 });
    shell.showItemInFolder(filePath);
  } catch (error) {
    mainLog("error", "[Diagnostics] could not write the bundle:", error);
    const failure = { type: "error" as const, message: copy.failed, detail: copy.failedDetail };
    await (window ? dialog.showMessageBox(window, failure) : dialog.showMessageBox(failure));
  }
}
