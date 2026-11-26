import {
  firstUnknownBrowserField,
  isBrowserRecord,
  isBrowserSafeInteger,
} from "./browser-schema.ts";

export const BROWSER_DOWNLOAD_STATUSES = [
  "awaiting_destination",
  "downloading",
  "paused",
  "interrupted",
  "completed",
  "cancelled",
  "failed",
] as const;

export const BROWSER_DOWNLOAD_ACTIONS = [
  "pause",
  "resume",
  "cancel",
  "open",
  "reveal",
  "copy_link",
  "copy_filename",
  "dismiss",
] as const;

export const BROWSER_DOWNLOAD_ERROR_CODES = [
  "browser_download_interrupted",
  "browser_download_failed",
] as const;

export type BrowserDownloadStatus = typeof BROWSER_DOWNLOAD_STATUSES[number];
export type BrowserDownloadAction = typeof BROWSER_DOWNLOAD_ACTIONS[number];
export type BrowserDownloadErrorCode = typeof BROWSER_DOWNLOAD_ERROR_CODES[number];

export interface BrowserDownloadSnapshot {
  downloadId: string;
  guestWebContentsId: number;
  filename: string;
  origin: string | null;
  mimeType: string | null;
  receivedBytes: number;
  totalBytes: number | null;
  createdAtMs: number;
  updatedAtMs: number;
  completedAtMs: number | null;
  status: BrowserDownloadStatus;
  canResume: boolean;
  canCopyLink: boolean;
  errorCode: BrowserDownloadErrorCode | null;
}

export interface BrowserDownloadEvent {
  type: "snapshot";
  download: BrowserDownloadSnapshot;
}

export interface BrowserDownloadActionRequest {
  downloadId: string;
  action: BrowserDownloadAction;
}

const DOWNLOAD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUS_SET = new Set<BrowserDownloadStatus>(BROWSER_DOWNLOAD_STATUSES);
const ACTION_SET = new Set<BrowserDownloadAction>(BROWSER_DOWNLOAD_ACTIONS);
const ERROR_CODE_SET = new Set<BrowserDownloadErrorCode>(BROWSER_DOWNLOAD_ERROR_CODES);

function isDownloadId(value: unknown): value is string {
  return typeof value === "string" && DOWNLOAD_ID_PATTERN.test(value);
}

function isGuestWebContentsId(value: unknown): value is number {
  return isBrowserSafeInteger(value, 1);
}

function isSafeText(value: unknown, maximumLength: number): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= maximumLength
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function isSafeFilename(value: unknown): value is string {
  return isSafeText(value, 255) && !/[\\/]/.test(value) && value !== "." && value !== "..";
}

function isSafeOrigin(value: unknown): value is string | null {
  if (value === null) return true;
  if (!isSafeText(value, 2048)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
  } catch {
    return false;
  }
}

export function parseBrowserDownloadSnapshot(value: unknown): BrowserDownloadSnapshot | null {
  if (!isBrowserRecord(value)) return null;
  if (firstUnknownBrowserField(value, [
    "downloadId",
    "guestWebContentsId",
    "filename",
    "origin",
    "mimeType",
    "receivedBytes",
    "totalBytes",
    "createdAtMs",
    "updatedAtMs",
    "completedAtMs",
    "status",
    "canResume",
    "canCopyLink",
    "errorCode",
  ])) return null;
  if (!isDownloadId(value.downloadId) || !isGuestWebContentsId(value.guestWebContentsId)) return null;
  if (!isSafeFilename(value.filename) || !isSafeOrigin(value.origin)) return null;
  if (value.mimeType !== null && !isSafeText(value.mimeType, 255)) return null;
  if (!isBrowserSafeInteger(value.receivedBytes, 0)) return null;
  if (value.totalBytes !== null && !isBrowserSafeInteger(value.totalBytes, 0)) return null;
  if (!isBrowserSafeInteger(value.createdAtMs, 1)) return null;
  if (!isBrowserSafeInteger(value.updatedAtMs, 1) || value.updatedAtMs < value.createdAtMs) return null;
  if (value.completedAtMs !== null && !isBrowserSafeInteger(value.completedAtMs, 1)) return null;
  if (typeof value.status !== "string" || !STATUS_SET.has(value.status as BrowserDownloadStatus)) {
    return null;
  }
  const status = value.status as BrowserDownloadStatus;
  const terminal = status === "completed" || status === "cancelled" || status === "failed";
  if (terminal !== (value.completedAtMs !== null)) return null;
  if (value.completedAtMs !== null && value.completedAtMs < value.createdAtMs) return null;
  if (value.completedAtMs !== null && value.updatedAtMs < value.completedAtMs) return null;
  if (typeof value.canResume !== "boolean") return null;
  if (typeof value.canCopyLink !== "boolean") return null;
  if (
    value.errorCode !== null
    && (typeof value.errorCode !== "string"
      || !ERROR_CODE_SET.has(value.errorCode as BrowserDownloadErrorCode))
  ) return null;

  return {
    downloadId: value.downloadId,
    guestWebContentsId: value.guestWebContentsId,
    filename: value.filename,
    origin: value.origin,
    mimeType: value.mimeType,
    receivedBytes: value.receivedBytes,
    totalBytes: value.totalBytes,
    createdAtMs: value.createdAtMs,
    updatedAtMs: value.updatedAtMs,
    completedAtMs: value.completedAtMs,
    status,
    canResume: value.canResume,
    canCopyLink: value.canCopyLink,
    errorCode: value.errorCode as BrowserDownloadErrorCode | null,
  };
}

export function parseBrowserDownloadEvent(value: unknown): BrowserDownloadEvent | null {
  if (!isBrowserRecord(value) || firstUnknownBrowserField(value, ["type", "download"])) return null;
  if (value.type !== "snapshot") return null;
  const download = parseBrowserDownloadSnapshot(value.download);
  return download ? { type: "snapshot", download } : null;
}

export function parseBrowserDownloadActionRequest(
  value: unknown,
): BrowserDownloadActionRequest | null {
  if (!isBrowserRecord(value) || firstUnknownBrowserField(value, ["downloadId", "action"])) {
    return null;
  }
  if (!isDownloadId(value.downloadId)) return null;
  if (typeof value.action !== "string" || !ACTION_SET.has(value.action as BrowserDownloadAction)) {
    return null;
  }
  return {
    downloadId: value.downloadId,
    action: value.action as BrowserDownloadAction,
  };
}
