import { callResult } from "@/lib/ipc";
import { browserFoundationIpc } from "@shared/ipc/browser-foundation";
import {
  parseBrowserStorageClearResult,
  parseBrowserStorageDescriptor,
} from "@shared/browser/browser-storage";
import type {
  BrowserStorageClearRequest,
  BrowserStorageDescriptor,
  BrowserStorageService,
} from "../browser-storage.service";

function invalidResponse(): Error {
  return new Error("browser_storage_response_invalid");
}

export const browserStorageServiceDesktop: BrowserStorageService = {
  async getOrCreateDefault(): Promise<BrowserStorageDescriptor> {
    const res = await callResult(browserFoundationIpc.storageGetOrCreateDefault);
    if (!res.ok) {
      throw new Error(res.error.message || res.error.code);
    }
    const parsed = parseBrowserStorageDescriptor(res.data);
    if (!parsed) throw invalidResponse();
    return parsed;
  },

  async clearDefault(request: BrowserStorageClearRequest) {
    const res = await callResult(browserFoundationIpc.storageClearDefault, { request });
    if (!res.ok) {
      throw new Error(res.error.message || res.error.code);
    }
    const parsed = parseBrowserStorageClearResult(res.data);
    if (!parsed) throw invalidResponse();
    return parsed;
  },
};
