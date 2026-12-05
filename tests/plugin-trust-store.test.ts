import { afterEach, expect, it, vi } from "vitest";
import { createPluginTrust } from "@/stores/react/plugin-trust";
import { createNotices } from "@/stores/react/notices";
import {
  InvalidTrustedHostError,
  type GrantRequest,
  type PluginTrust,
  type PluginTrustService,
} from "@/services/plugin-trust.service";

vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

/**
 * 「插件权限」（docs/plugins/capabilities.md）：页面读宿主的设置，每次修改用宿主答的设置换掉本地的；写法不对就地提示，
 * 其余失败弹提示、设置不变。授权请求（切到完全访问、FTShare 令牌）跟着宿主走，答「总是允许」后重读设置。
 */
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((dispose) => dispose()));

const granted = { plugin: "@acme/agent", capability: "permissions.full-access" } as const;
const initial: PluginTrust = { grants: [granted], trustedHosts: [] };

function model() {
  let push: (requests: GrantRequest[]) => void = () => {};
  const service: PluginTrustService = {
    read: vi.fn(async () => initial),
    grant: vi.fn(async (plugin, capability) => ({ ...initial, grants: [...initial.grants, { plugin, capability }] })),
    revokeGrant: vi.fn(async () => ({ ...initial, grants: [] })),
    addTrustedHost: vi.fn(async (host: string) => ({ ...initial, trustedHosts: [host.trim().toLowerCase()] })),
    removeTrustedHost: vi.fn(async () => initial),
    watchGrantRequests: vi.fn((onRequests) => {
      push = onRequests;
      return () => {};
    }),
    answerGrantRequest: vi.fn(async () => {}),
  };
  const notices = createNotices();
  const t = (key: string, params?: Record<string, unknown>) => `${key}${params ? JSON.stringify(params) : ""}`;
  const trust = createPluginTrust(service, notices, t);
  cleanup.push(trust.dispose, notices.dispose);
  return { service, notices, trust, push: (requests: GrantRequest[]) => push(requests) };
}

it("读到之前不显示；撤销授权、改可信 Host 后换上宿主答的设置并提示", async () => {
  const { service, notices, trust } = model();
  expect(trust.store.getState().trust).toBeNull();
  await trust.refresh();
  expect(trust.store.getState().trust).toEqual(initial);

  expect(await trust.revoke(granted.plugin, granted.capability)).toBe("saved");
  expect(service.revokeGrant).toHaveBeenCalledExactlyOnceWith(granted.plugin, granted.capability, undefined);
  expect(trust.store.getState().trust?.grants).toEqual([]);
  expect(notices.store.getState().notices[0]?.message).toBe(
    `settings.pluginManager.trust.revoked${JSON.stringify({ plugin: granted.plugin })}`,
  );

  expect(await trust.addHost(" Hooks.Example.com ")).toBe("saved");
  expect(trust.store.getState().trust?.trustedHosts).toEqual(["hooks.example.com"]);
  expect(notices.store.getState().notices[0]?.message).toBe(`settings.pluginManager.trust.added${JSON.stringify({ host: "Hooks.Example.com" })}`);
  expect(trust.store.getState().busy).toBe(false);
});

it("写法不对不弹提示、设置不变；其余失败提示没保存", async () => {
  const { service, notices, trust } = model();
  await trust.refresh();
  vi.mocked(service.addTrustedHost).mockRejectedValueOnce(new InvalidTrustedHostError("https://x/a"));
  expect(await trust.addHost("https://x/a")).toBe("invalid");
  expect(notices.store.getState().notices[0]).toBeFalsy();
  expect(trust.store.getState().trust).toEqual(initial);

  vi.mocked(service.revokeGrant).mockRejectedValueOnce(new Error("disk full"));
  expect(await trust.revoke(granted.plugin, granted.capability)).toBe("failed");
  expect(notices.store.getState().notices[0]?.message).toBe("settings.pluginManager.trust.saveFailed");
  expect(trust.store.getState().trust?.grants).toEqual([granted]);
  expect(trust.store.getState().busy).toBe(false);
});

it("改的过程中不接受第二次修改", async () => {
  const { service, trust } = model();
  let finish: (value: PluginTrust) => void = () => {};
  vi.mocked(service.revokeGrant).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const first = trust.revoke(granted.plugin, granted.capability);
  expect(await trust.removeHost("a.example")).toBe("failed");
  expect(service.removeTrustedHost).not.toHaveBeenCalled();
  finish({ ...initial, grants: [] });
  expect(await first).toBe("saved");
});

it("审批卡上的「以后让它代答」只记授权，不弹成功提示", async () => {
  const { service, notices, trust } = model();
  expect(await trust.grant("@acme/answer", "approval.answer")).toBe(true);
  expect(service.grant).toHaveBeenCalledExactlyOnceWith("@acme/answer", "approval.answer");
  expect(trust.store.getState().trust?.grants).toContainEqual({ plugin: "@acme/answer", capability: "approval.answer" });
  expect(notices.store.getState().notices[0]).toBeFalsy();
});

it("按用户记的授权（FTShare 令牌）撤销时带上是哪位用户的", async () => {
  const { service, trust } = model();
  expect(await trust.revoke("@acme/data", "ftshare.token", "u1")).toBe("saved");
  expect(service.revokeGrant).toHaveBeenCalledExactlyOnceWith("@acme/data", "ftshare.token", "u1");
});

it("跟随授权请求；答「总是允许」后重读设置，「只这一次」不重读", async () => {
  const { service, trust, push } = model();
  trust.connect();
  expect(service.watchGrantRequests).toHaveBeenCalledOnce();
  const request: GrantRequest = { id: "grant-1", plugin: "@acme/agent", capability: "permissions.full-access", sessionId: "s1" };
  push([request]);
  expect(trust.store.getState().requests).toEqual([request]);

  await trust.answer(request.id, "once");
  expect(service.answerGrantRequest).toHaveBeenLastCalledWith(request.id, "once");
  expect(service.read).not.toHaveBeenCalled();
  await trust.answer(request.id, "always");
  expect(service.read).toHaveBeenCalledOnce();
  expect(trust.store.getState().answering).toBeNull();
  push([]);
  expect(trust.store.getState().requests).toEqual([]);
});
