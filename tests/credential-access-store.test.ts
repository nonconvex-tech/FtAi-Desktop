import { afterEach, expect, it, vi } from "vitest";
import { createCredentialAccess } from "@/stores/react/credential-access";
import { createNotices } from "@/stores/react/notices";
import type { CredentialAccessService, CredentialAccessSnapshot } from "@/services/credential-access.service";

/** 插件读别人保管的凭据要允许：请求出现时提示一次，提示上能直接允许；允许与撤销失败时提示，不改界面上的列表。 */
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((dispose) => dispose()));

function model() {
  let push: (snapshot: CredentialAccessSnapshot) => void = () => {};
  const service: CredentialAccessService = {
    watch: vi.fn((onSnapshot) => { push = onSnapshot; return () => {}; }),
    allow: vi.fn(async () => {}),
    revoke: vi.fn(async () => {}),
  };
  const notices = createNotices();
  const t = (key: string, params?: Record<string, unknown>) => `${key}${params ? JSON.stringify(params) : ""}`;
  const access = createCredentialAccess(service, notices, t);
  access.connect();
  cleanup.push(access.dispose, notices.dispose);
  return { service, notices, access, push: (snapshot: CredentialAccessSnapshot) => push(snapshot) };
}

const request = { plugin: "@acme/hello", reference: "PROVIDER_KEY" };

it("新请求提示一次，提示上的「允许」交给宿主", async () => {
  const { service, notices, access, push } = model();
  push({ grants: [], requests: [request] });
  const notice = notices.store.getState().notice!;
  expect(notice.message).toBe(`settings.pluginManager.credentials.requestNotice${JSON.stringify(request)}`);
  expect(notice.actions?.map((action) => action.label)).toEqual(["settings.pluginManager.credentials.allow"]);
  expect(access.store.getState().snapshot.requests).toEqual([request]);

  notices.runAction(notice.id, 0);
  await vi.waitFor(() => expect(service.allow).toHaveBeenCalledExactlyOnceWith(request));
  await vi.waitFor(() => expect(notices.store.getState().notice?.message).toBe(`settings.pluginManager.credentials.allowed${JSON.stringify(request)}`));
  // 同一条请求再出现也不再提示
  push({ grants: [], requests: [request] });
  expect(notices.store.getState().notice?.message).not.toContain("requestNotice");
});

it("撤销失败时提示，忙碌状态随之清掉", async () => {
  const { service, notices, access } = model();
  vi.mocked(service.revoke).mockRejectedValueOnce(new Error("disk full"));
  expect(await access.revoke(request)).toBe(false);
  expect(notices.store.getState().notice?.message).toBe("settings.pluginManager.credentials.saveFailed");
  expect(access.store.getState().busy.size).toBe(0);
});
