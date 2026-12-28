import { expect, it, vi } from "vitest";
import { createAccountFlow } from "@/stores/react/account-flow";
import { registerManagedModelExtension } from "@/lib/managed-provider-registry";
import type { AccountSnapshot } from "@/services/auth.service";
import { deferred } from "./helpers/react-application";
import { subscriptionFixture } from "./helpers/subscription-provider";
vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));
function fixture(user: AccountSnapshot["user"] = null, custom = false) {
  let snapshot: AccountSnapshot = {
    user,
    internal: false,
    stale: false,
    signIn: null,
    modelsFailure: null,
  };
  const services = {
    auth: {
      onAccountChanged: vi.fn(),
      startSignIn: vi.fn(async () => ({
        id: "mine",
        loginUrl: "https://login.test",
      })),
      cancelSignIn: vi.fn(async () => {}),
      switchCompany: vi.fn(async () => snapshot.user!),
      logout: vi.fn(async () => {}),
      updateSignature: vi.fn(async () => {}),
    },
    window: {
      getSize: vi.fn(async () => ({ width: 1440, height: 1000 })),
      setSize: vi.fn(async () => {}),
      setMinimumSize: vi.fn(async () => {}),
      show: vi.fn(async () => {}),
    },
    openExternal: vi.fn(async () => {}),
  };
  const model = createAccountFlow(
    services,
    () => snapshot,
    () => custom,
    () => false,
  );
  return {
    model,
    services,
    emit(patch: Partial<AccountSnapshot>) {
      snapshot = { ...snapshot, ...patch };
      model.changed();
    },
  };
}
const user = { id: "a", name: "A", email: "a@test" };
it("仅有订阅时等待首次状态，按访客进入；不重复引导、不绕过显式退出", async () => {
  const sub = subscriptionFixture(null), f = fixture();
  try {
    f.model.initialize();
    expect(f.model.store.getState().view).toBe("loading");
    sub.publish(true);
    expect(f.model.store.getState()).toMatchObject({ view: "app", skipped: true, skipLandingToken: 0 });
    await f.model.startLogin();
    await f.model.cancel();
    expect(f.model.store.getState().view).toBe("app");
    sub.publish(false);
    f.emit({ user: null });
    expect(f.model.store.getState().view).toBe("app");
    f.model.logout();
    sub.publish(true);
    expect(f.model.store.getState().view).toBe("onboarding");
    f.model.skipLogin();
    expect(f.model.store.getState()).toMatchObject({ view: "app", skipLandingToken: 0 });
  } finally {
    f.model.dispose();
    sub.unregister();
  }
});
it("订阅插件晚于账号首帧注册：未取得调用许可不能放行，得到可用状态才进入", () => {
  const f = fixture();
  f.model.initialize();
  const sub = subscriptionFixture(false);
  try {
    f.model.skipLogin();
    expect(f.model.store.getState().view).toBe("onboarding");
    sub.publish(true);
    expect(f.model.store.getState().view).toBe("app");
  } finally {
    f.model.dispose();
    sub.unregister();
  }
});
it("登录回跳早于发起回包时补读，成功进入主体选择且不打开过期地址", async () => {
  const f = fixture(),
    start = deferred<{ id: string; loginUrl: string }>();
  f.model.initialize();
  f.services.auth.startSignIn.mockReturnValueOnce(start.promise);
  const request = f.model.startLogin();
  f.emit({
    user: { ...user, availableCompanies: [{ id: "team", name: "Team" }] },
    signIn: { id: "mine", phase: "succeeded" },
  });
  expect(f.model.store.getState().view).toBe("login");
  start.resolve({ id: "mine", loginUrl: "https://login.test" });
  await request;
  expect(f.model.store.getState().view).toBe("select-subject");
  expect(f.services.openExternal).not.toHaveBeenCalled();
  f.model.dispose();
});
it("只消费本窗口尝试；验证中显示前台，失败给稳定错误键，可重新发起", async () => {
  const f = fixture();
  f.model.initialize();
  await f.model.startLogin();
  expect(f.model.store.getState().waiting).toBe(true);
  f.emit({ signIn: { id: "other", phase: "succeeded" } });
  expect(f.model.store.getState().view).toBe("login");
  f.emit({ signIn: { id: "mine", phase: "verifying" } });
  expect(f.model.store.getState().view).toBe("signing-in");
  expect(f.services.window.show).toHaveBeenCalledOnce();
  f.emit({ signIn: { id: "mine", phase: "unreachable" } });
  expect(f.model.store.getState()).toMatchObject({
    view: "onboarding",
    errorKey: "onboarding.signInTimedOut",
    waiting: false,
  });
  await f.model.startLogin();
  expect(f.services.auth.startSignIn).toHaveBeenCalledTimes(2);
  f.model.dispose();
});
it("发起期间返回，迟到的尝试只取消，不打开浏览器或抢回页面", async () => {
  const f = fixture(),
    start = deferred<{ id: string; loginUrl: string }>();
  f.model.initialize();
  f.services.auth.startSignIn.mockReturnValueOnce(start.promise);
  const request = f.model.startLogin();
  await f.model.cancel();
  start.resolve({ id: "mine", loginUrl: "https://login.test" });
  await request;
  expect(f.model.store.getState().view).toBe("onboarding");
  expect(f.services.auth.cancelSignIn).toHaveBeenCalledWith("mine");
  expect(f.services.openExternal).not.toHaveBeenCalled();
  f.model.dispose();
});
it("主体确认失败留页并可重试，已注册托管模型扩展未授权时进入补充授权门禁", async () => {
  let authorized = false;
  const listeners = new Set<() => void>();
  const unregister = registerManagedModelExtension({
    providerId: "managed-ext",
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    isApplicable: (account) => account.signedIn && account.internal,
    isReady: () => true,
    isAuthorized: () => authorized,
    PostAuthGate: () => null,
  });
  try {
    const f = fixture();
    f.model.initialize();
    await f.model.startLogin();
    f.emit({
      user: { ...user, availableCompanies: [{ id: "team", name: "Team" }] },
      internal: true,
      signIn: { id: "mine", phase: "succeeded" },
    });
    f.services.auth.switchCompany.mockRejectedValueOnce(new Error("offline"));
    await f.model.confirmSubject("team");
    expect(f.model.store.getState()).toMatchObject({
      view: "select-subject",
      errorKey: "selectSubject.switchFailed",
    });
    f.services.auth.switchCompany.mockResolvedValueOnce({
      ...user,
      activeCompanyId: "0",
    });
    await f.model.confirmSubject("0");
    expect(f.model.store.getState().view).toBe("authorize-extension");
    f.model.continue();
    expect(f.model.store.getState().view).toBe("authorize-extension");
    authorized = true;
    for (const listener of listeners) listener();
    f.model.continue();
    expect(f.model.store.getState().view).toBe("app");
    f.model.dispose();
  } finally {
    unregister();
  }
});
it("导入器晚到身份直接续入；显式退出回引导，销毁后旧尺寸请求不再写", async () => {
  const f = fixture();
  f.model.initialize();
  f.emit({ user });
  expect(f.model.store.getState().view).toBe("app");
  f.model.logout();
  expect(f.model.store.getState().view).toBe("onboarding");
  f.emit({ user });
  expect(f.model.store.getState().view).toBe("onboarding");
  f.model.dispose();
  const before = f.model.store.getState();
  f.emit({ user: null });
  await f.model.settled();
  expect(f.model.store.getState()).toBe(before);
});
it("登录写入钥匙串失败时回到引导页并给出钥匙串权限提示", async () => {
  const f = fixture();
  f.model.initialize();
  await f.model.startLogin();
  f.emit({ signIn: { id: "mine", phase: "keyring-failed" } });
  expect(f.model.store.getState()).toMatchObject({
    view: "onboarding",
    errorKey: "onboarding.signInKeyringFailed",
    waiting: false,
  });
  f.model.dispose();
});
it("禁止跳过登录且无自建模型时，skipLogin 不生效；允许时进入主界面并保持访客会话", async () => {
  const blocked = fixture();
  blocked.model.initialize({ allowSkipLogin: false });
  blocked.model.skipLogin();
  expect(blocked.model.store.getState()).toMatchObject({
    view: "onboarding",
    skipped: false,
    skipLandingToken: 0,
  });
  blocked.model.dispose();

  const allowed = fixture();
  allowed.model.initialize({ allowSkipLogin: true });
  allowed.model.skipLogin();
  expect(allowed.model.store.getState()).toMatchObject({
    view: "app",
    skipped: true,
    skipLandingToken: 1,
  });
  // 未配置模型期间再次收到空登录态快照，不能把访客弹回欢迎页。
  allowed.emit({ user: null });
  expect(allowed.model.store.getState().view).toBe("app");

  // 在主界面中途点击登录又返回，应回到主界面而不是退回欢迎页。
  await allowed.model.startLogin();
  expect(allowed.model.store.getState().view).toBe("login");
  await allowed.model.cancel(true);
  expect(allowed.model.store.getState().view).toBe("app");

  // 显式退出时清除跳过标记并回到欢迎页。
  allowed.model.logout();
  expect(allowed.model.store.getState()).toMatchObject({
    view: "onboarding",
    skipped: false,
  });
  allowed.model.dispose();
});
