import type {
  BrowserDiagnosticsSnapshot,
  BrowserFoundationStatus,
} from "@shared/browser/browser-foundation";

export type BrowserFoundationServiceErrorCode = "browser_foundation_response_invalid";

export class BrowserFoundationServiceError extends Error {
  readonly code: BrowserFoundationServiceErrorCode;
  readonly operation: "status" | "diagnostics";

  constructor(operation: "status" | "diagnostics") {
    super("browser_foundation_response_invalid");
    this.name = "BrowserFoundationServiceError";
    this.code = "browser_foundation_response_invalid";
    this.operation = operation;
  }
}

export interface BrowserFoundationService {
  /** 求值分层开关并验证默认 Browser Storage；disabled/unavailable 作为结构化状态返回。 */
  getStatus(): Promise<BrowserFoundationStatus>;
  /** 导出仅含有界生命周期元数据的本地诊断，不上传或持久化页面内容。 */
  exportDiagnostics(): Promise<BrowserDiagnosticsSnapshot>;
}
