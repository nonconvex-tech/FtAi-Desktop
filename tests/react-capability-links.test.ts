import { afterEach, expect, it, vi } from "vitest";
import { createApplication } from "@/stores/react/application";
import {
  createCapabilityLinks,
  type CapabilityLinkServices,
} from "@/stores/react/capability-links";
import { capabilitiesFixture } from "./helpers/react-capabilities";
import { channel, deferred } from "./helpers/react-application";
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const clean: (() => void)[] = [];
afterEach(() =>
  clean
    .splice(0)
    .reverse()
    .forEach((stop) => stop()),
);
async function fixture() {
  const f = capabilitiesFixture(),
    app = createApplication(f.services);
  await app.ready;
  const urls = channel<[string[]]>("urls", []),
    cold = deferred<string[] | null>();
  const services: CapabilityLinkServices = {
    onUrls: urls.subscribe,
    takePending: vi.fn(() => cold.promise),
    onboardingRequired: vi.fn(async () => {}),
    origins: vi.fn(async () => []),
    setOrigins: vi.fn(async () => {}),
    probe: vi.fn(async () => ({ verdict: "reachable" }) as never),
  };
  let account = {
    ...app.identity.getState().account!,
    user: { id: "A", name: "A", email: "a", activeCompanyId: "0" },
    internal: true,
  };
  const links = createCapabilityLinks(
    services,
    app.capabilities!,
    () => account,
    app.foundation.notices,
    app.foundation.messages.t,
  );
  clean.push(() => {
    links.dispose();
    app.dispose();
  });
  return {
    ...f,
    app,
    urls,
    services,
    cold,
    links,
    changeUser(id: string) {
      account = { ...account, user: { ...account.user, id } };
      links.accountChanged();
    },
    external() {
      account = {
        ...account,
        user: { ...account.user, activeCompanyId: "external" },
        internal: false,
      };
    },
  };
}
const url = (name = "proof", origin = false) =>
  `ftai://skills/install?name=${name}&url=${encodeURIComponent("https://example.com/SKILL.md")}${origin ? "&origin=" + encodeURIComponent("https://example.com") : ""}`;
it("热启动和冷启动重复链接只显示一次确认，未确认不安装", async () => {
  const f = await fixture(),
    start = f.links.connect();
  f.urls.emit([url()]);
  const pending = f.links.store.getState().pending;
  f.cold.resolve([url()]);
  await start;
  expect(f.links.store.getState().pending).toBe(pending);
  expect(f.capabilities.skills.install).not.toHaveBeenCalled();
  await f.links.confirm();
  expect(f.capabilities.skills.install).toHaveBeenCalledWith(
    { type: "document", name: "proof", url: "https://example.com/SKILL.md" },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(f.links.store.getState().pending).toBeNull();
});
it("带 Origin 的链接先确认授权再安装，取消与外部身份都不写名单", async () => {
  const f = await fixture();
  f.links.route([url("proof", true)]);
  await f.links.confirm();
  expect(f.links.store.getState().pending?.step).toBe("origin");
  expect(f.capabilities.skills.install).not.toHaveBeenCalled();
  f.links.dismiss();
  expect(f.services.setOrigins).not.toHaveBeenCalled();
  f.external();
  f.links.route([url("proof", true)]);
  expect(f.links.store.getState().pending).toBeNull();
  expect(f.services.setOrigins).not.toHaveBeenCalled();
});
it("授权读取期间切账号或新链接到达，旧请求不会写名单或清掉新请求", async () => {
  const f = await fixture(),
    origins = deferred<string[]>();
  vi.mocked(f.services.origins).mockReturnValue(origins.promise);
  f.links.route([url("first", true)]);
  await f.links.confirm();
  const old = f.links.confirm();
  f.changeUser("B");
  f.links.route([url("second")]);
  origins.resolve([]);
  await old;
  expect(f.services.setOrigins).not.toHaveBeenCalled();
  expect(f.capabilities.skills.install).not.toHaveBeenCalled();
  expect(f.links.store.getState().pending?.request.name).toBe("second");
});
it("确认即关闭确认框、后台安装，失败只提示；旧安装晚到不能关闭新链接", async () => {
  const f = await fixture();
  vi.mocked(f.capabilities.skills.install).mockRejectedValueOnce(
    new Error("offline"),
  );
  f.links.route([url()]);
  await f.links.confirm();
  // 确认后请求已消费，安装失败不重新弹出确认。
  expect(f.links.store.getState().pending).toBeNull();
  expect(f.links.store.getState().busy).toBe(false);
  expect(f.app.foundation.notices.store.getState().notices[0]?.type).toBe("error");
  const wait = deferred<string>();
  vi.mocked(f.capabilities.skills.install).mockReturnValueOnce(wait.promise);
  f.links.route([url("proof")]);
  const old = f.links.confirm();
  expect(f.links.store.getState().pending).toBeNull();
  expect(f.links.store.getState().busy).toBe(true);
  f.links.route([url("next")]);
  wait.resolve("/proof");
  await old;
  expect(f.links.store.getState().pending?.request.name).toBe("next");
});

it("手动安装已占用时深链接保留待确认，不虚报安装成功", async () => {
  const f = await fixture(),
    waiting = deferred<string>();
  vi.mocked(f.capabilities.skills.install).mockReturnValueOnce(waiting.promise);
  const manual = f.app.capabilities!.installSkill({
    type: "local",
    path: "/manual",
  });
  f.links.route([url()]);
  await f.links.confirm();
  expect(f.capabilities.skills.install).toHaveBeenCalledTimes(1);
  expect(f.links.store.getState().pending?.request.name).toBe("proof");
  waiting.resolve("/manual/SKILL.md");
  await manual;
});
