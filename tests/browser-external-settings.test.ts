import { expect, it, vi } from "vitest";
import { chromeSettings as createExternalBrowserSettingsState } from "./helpers/chrome-settings";
import type { BrowserExternalService } from "@/services/browser-external.service";
import type { ExternalBrowserStatus } from "@shared/browser/external/protocol";

function fixture() {
  let notify: (status: ExternalBrowserStatus) => void = () => {};
  const connected: ExternalBrowserStatus = { state: "connected", browser: { name: "Chrome", version: "140", extensionVersion: "0.1.0", instanceId: "a" } };
  const unsubscribe = vi.fn();
  const service: BrowserExternalService = {
    status: vi.fn(async () => ({ ok: true, data: connected })),
    groupList: vi.fn(async () => ({ ok: true, data: { tabs: [] } })),
    subscribe: vi.fn(async (listener) => { notify = listener; return unsubscribe; }),
  };
  return { service, connected, notify: (status: ExternalBrowserStatus) => notify(status), unsubscribe };
}
it("更新的聚焦检测优先于旧检测", async () => {
  const f = fixture(); const model = createExternalBrowserSettingsState(f.service);
  await model.start();
  let finish: any;
  vi.mocked(f.service.status).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const old = model.reload();
  vi.mocked(f.service.status).mockResolvedValueOnce({ ok: true, data: { state: "disconnected", nativeHost: { state: "ready" }, extensionInstalled: false } });
  await model.reload();
  finish({ ok: true, data: f.connected }); await old;
  expect(model.store.getState().status.extensionInstalled).toBe(false); model.dispose();
});
