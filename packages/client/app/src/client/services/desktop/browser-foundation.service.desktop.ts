import { callResult } from "@/lib/ipc";
import { browserFoundationIpc } from "@shared/ipc/browser-foundation";
import {
  parseBrowserDiagnosticsSnapshot,
  parseBrowserFoundationStatus,
} from "@shared/browser/browser-foundation";
import {
  BrowserFoundationServiceError,
  type BrowserFoundationService,
} from "../browser-foundation.service";

export const browserFoundationServiceDesktop: BrowserFoundationService = {
  async getStatus() {
    const res = await callResult(browserFoundationIpc.status);
    const parsed = res.ok ? parseBrowserFoundationStatus(res.data) : null;
    if (!parsed) throw new BrowserFoundationServiceError("status");
    return parsed;
  },

  async exportDiagnostics() {
    const res = await callResult(browserFoundationIpc.diagnosticsExport);
    const parsed = res.ok ? parseBrowserDiagnosticsSnapshot(res.data) : null;
    if (!parsed) throw new BrowserFoundationServiceError("diagnostics");
    return parsed;
  },
};
