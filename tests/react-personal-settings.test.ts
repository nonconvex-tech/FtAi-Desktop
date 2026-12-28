import Decimal from "decimal.js";
import { expect, it, vi } from "vitest";
import {
  createPersonalSettings,
  type PersonalSettingsServices,
} from "@/stores/react/personal-settings";
import type { AccountSnapshot } from "@/services/auth.service";
import { createNotices } from "@/stores/react/notices";
import { deferred } from "./helpers/react-application";
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
function fixture({ version }: { version?: Promise<string> } = {}) {
  let account: AccountSnapshot = {
    user: { id: "A", name: "A", email: "a@test" },
    internal: true,
    stale: false,
    signIn: null,
    modelsFailure: null,
  };
  const services: PersonalSettingsServices = {
    auth: {
      onAccountChanged: vi.fn(),
      startSignIn: vi.fn(async () => ({
        id: "login",
        loginUrl: "https://example.test/login",
      })),
      cancelSignIn: vi.fn(async () => {}),
      switchCompany: vi.fn(async () => account.user!),
      logout: vi.fn(async () => {}),
      updateSignature: vi.fn(async () => {}),
    },
    memory: {
      isEnabled: vi.fn(async () => true),
      setEnabled: vi.fn(async () => {}),
    },
    quota: vi.fn(async () => {
      throw new Error("offline");
    }),
    creditRecords: {
      page: vi.fn(async () => ({ records: [], total: 0 })),
      overview: vi.fn(async () => ({ credits: new Decimal(0), requests: 0 })),
    },
    plans: vi.fn(async () => ({ companies: {} })),
    sso: {
      status: vi.fn(async () => ({ connected: true })),
      origins: vi.fn(async () => ["https://old.test"]),
      setOrigins: vi.fn(async (origins) => origins),
      connect: vi.fn(async () => ({ connected: true })),
      disconnect: vi.fn(async () => ({ connected: false })),
      cancel: vi.fn(async () => {}),
    },
    probe: vi.fn(async () => ({ verdict: "reachable" }) as never),
    openExternal: vi.fn(async () => {}),
    version: vi.fn(() => version ?? Promise.resolve("1.0")),
  };
  const notices = createNotices(),
    model = createPersonalSettings(
      services,
      () => account,
      notices,
      (key) => key,
      undefined,
    );
  return {
    model,
    services,
    notices,
    replace() {
      account = {
        ...account,
        user: { id: "B", name: "B", email: "b@test" },
        internal: false,
      };
      model.accountChanged();
    },
    dispose() {
      model.dispose();
      notices.dispose();
    },
  };
}
it("换主体即清空额度、授权与套餐，旧响应和旧动作不能写入新身份", async () => {
  const f = fixture(),
    sso = deferred<{ connected: boolean }>(),
    quota = deferred<never>(),
    plans = deferred<never>();
  vi.mocked(f.services.sso.status).mockReturnValueOnce(sso.promise);
  vi.mocked(f.services.quota).mockReturnValueOnce(quota.promise);
  vi.mocked(f.services.plans).mockReturnValueOnce(plans.promise);
  const reading = f.model.loadAccount(),
    readingQuota = f.model.loadQuota(),
    readingPlans = f.model.loadPlans();
  f.replace();
  sso.resolve({ connected: true });
  quota.resolve({ accountKind: "individual" } as never);
  plans.resolve({ companies: { old: {} } } as never);
  await Promise.all([reading, readingQuota, readingPlans]);
  expect(f.model.store.getState()).toMatchObject({
    sso: null,
    origins: null,
    quota: null,
    plans: { companies: {} },
    quotaLoading: false,
  });
  f.dispose();
});
it("配额重复读取取消前次，离页不发布迟到错误", async () => {
  const f = fixture(),
    first = deferred<never>(),
    second = deferred<never>();
  vi.mocked(f.services.quota)
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const a = f.model.loadQuota(),
    signal = vi.mocked(f.services.quota).mock.calls[0][0]!,
    b = f.model.loadQuota();
  expect(signal.aborted).toBe(true);
  first.resolve({ old: true } as never);
  await a;
  expect(f.model.store.getState().quota).toBeNull();
  f.model.cancelQuota();
  second.reject(new Error("late"));
  await b;
  expect(f.model.store.getState()).toMatchObject({
    quota: null,
    quotaError: null,
    quotaLoading: false,
  });
  f.dispose();
});
it("自动记忆加载合并、失败可重试，设置只在宿主读回后更新", async () => {
  const f = fixture(),
    pending = deferred<boolean>();
  vi.mocked(f.services.memory.isEnabled).mockReturnValueOnce(pending.promise);
  const read = f.model.loadMemory();
  await f.model.loadMemory();
  expect(f.services.memory.isEnabled).toHaveBeenCalledOnce();
  pending.resolve(true);
  await read;
  vi.mocked(f.services.memory.setEnabled).mockRejectedValueOnce(
    new Error("disk"),
  );
  await f.model.setMemory(false);
  expect(f.model.store.getState().memoryEnabled).toBe(true);
  vi.mocked(f.services.memory.isEnabled).mockResolvedValueOnce(false);
  await f.model.setMemory(false);
  expect(f.model.store.getState().memoryEnabled).toBe(false);
  f.dispose();
});
it("已开始的授权不被旧状态读取覆盖，重复点击不重发", async () => {
  const f = fixture(),
    read = deferred<{ connected: boolean }>(),
    connecting = deferred<{ connected: boolean }>();
  vi.mocked(f.services.sso.status).mockReturnValueOnce(read.promise);
  vi.mocked(f.services.sso.connect).mockReturnValueOnce(connecting.promise);
  const loading = f.model.loadAccount(),
    action = f.model.ssoAction("connect");
  await f.model.ssoAction("connect");
  expect(f.services.sso.connect).toHaveBeenCalledOnce();
  connecting.resolve({ connected: true });
  await action;
  read.resolve({ connected: false });
  await loading;
  expect(f.model.store.getState().sso?.connected).toBe(true);
  f.dispose();
});
it("名单写入失败保留事实；删除并重加同名域名不沿用旧探测", async () => {
  const f = fixture();
  await f.model.loadAccount();
  await f.model.probe("https://old.test");
  expect(f.model.store.getState().probes["https://old.test"]).toBeTruthy();
  vi.mocked(f.services.sso.setOrigins).mockRejectedValueOnce(new Error("disk"));
  expect(await f.model.setOrigins([])).toBe(false);
  expect(f.model.store.getState().origins).toEqual(["https://old.test"]);
  await f.model.setOrigins([]);
  await f.model.setOrigins(["https://old.test"]);
  expect(f.model.store.getState().probes).toEqual({});
  f.dispose();
});
it("退出应用撤销授权等待；版本、记忆和探测迟到不再发布", async () => {
  const version = deferred<string>(),
    f = fixture({ version: version.promise }),
    connecting = deferred<{ connected: boolean }>();
  vi.mocked(f.services.sso.connect).mockReturnValueOnce(connecting.promise);
  const action = f.model.ssoAction("connect");
  f.model.dispose();
  const before = f.model.store.getState();
  connecting.resolve({ connected: true });
  version.resolve("late");
  await action;
  await version.promise;
  expect(f.services.sso.cancel).toHaveBeenCalledOnce();
  expect(f.model.store.getState()).toBe(before);
  f.dispose();
});
it("SSO 状态与名单读不到时为未知；外部用户也读取，授权仍只对内部用户开放", async () => {
  const f = fixture();
  vi.mocked(f.services.sso.status).mockRejectedValueOnce(new Error("offline"));
  await f.model.loadAccount();
  expect(f.model.store.getState()).toMatchObject({
    sso: null,
    origins: ["https://old.test"],
  });
  f.replace();
  vi.mocked(f.services.sso.origins).mockRejectedValueOnce(new Error("disk"));
  await f.model.loadAccount();
  expect(f.model.store.getState()).toMatchObject({
    sso: { connected: true },
    origins: null,
  });
  await f.model.ssoAction("connect");
  expect(f.services.sso.connect).not.toHaveBeenCalled();
  f.dispose();
});
it("授权页连接 SSO 成功只更新状态，不弹已连接提示；设置页照常提示", async () => {
  const f = fixture();
  await f.model.ssoAction("connect", { notify: false });
  expect(f.model.store.getState().sso?.connected).toBe(true);
  expect(f.notices.store.getState().notice).toBeNull();
  await f.model.ssoAction("disconnect");
  expect(f.notices.store.getState().notice).toMatchObject({ type: "success" });
  f.dispose();
});
it("额度刷新保留已有数据，读取失败才清空", async () => {
  const f = fixture(),
    usage = { accountKind: "individual" } as never,
    refreshing = deferred<never>();
  vi.mocked(f.services.quota).mockResolvedValueOnce(usage);
  await f.model.loadQuota();
  vi.mocked(f.services.quota).mockReturnValueOnce(refreshing.promise);
  const reading = f.model.loadQuota();
  expect(f.model.store.getState()).toMatchObject({
    quota: usage,
    quotaLoading: true,
  });
  refreshing.reject(new Error("offline"));
  await reading;
  expect(f.model.store.getState()).toMatchObject({
    quota: null,
    quotaError: "unavailable",
    quotaLoading: false,
  });
  f.dispose();
});
it("自动记忆读取失败后仍可切换，以宿主读回为准", async () => {
  const f = fixture();
  vi.mocked(f.services.memory.isEnabled).mockRejectedValueOnce(
    new Error("disk"),
  );
  await f.model.loadMemory();
  expect(f.model.store.getState().memoryLoaded).toBe(false);
  vi.mocked(f.services.memory.isEnabled).mockResolvedValueOnce(false);
  await f.model.setMemory(false);
  expect(f.services.memory.setEnabled).toHaveBeenCalledWith(false);
  expect(f.model.store.getState()).toMatchObject({
    memoryEnabled: false,
    memoryLoaded: true,
  });
  f.dispose();
});
it("版本号在创建时预读，打开关于弹窗不再读取", async () => {
  const f = fixture();
  await vi.waitFor(() =>
    expect(f.model.store.getState().version).toBe("1.0"),
  );
  f.model.openAbout();
  expect(f.model.store.getState().aboutOpen).toBe(true);
  expect(f.services.version).toHaveBeenCalledOnce();
  f.dispose();
});
