import { beforeEach, expect, it, vi } from "vitest";
import channels from "../apps/browser-extension/channels.json";
const mocks = vi.hoisted(() => ({ resolve: vi.fn(), exec: vi.fn() }));
vi.mock("../apps/electron/main/ipc/launcher.ipc", () => ({ resolveMacAppPath: mocks.resolve }));
vi.mock("node:child_process", () => ({ execFile: mocks.exec }));
import { openChromeExtensionsPage, openChromeWebStore } from "../apps/electron/main/browser/external/chrome-pages";
beforeEach(() => {
  vi.clearAllMocks(); mocks.resolve.mockReturnValue("/Applications/Google Chrome.app");
  mocks.exec.mockImplementation((_bin, _args, callback) => { callback(null); });
});
it.each(["dev", "production"] as const)("指定 Chrome 打开 %s 管理首页与对应 ID 详情", async channel => {
  await openChromeExtensionsPage(channel);
  await openChromeExtensionsPage(channel, true);
  expect(mocks.resolve).toHaveBeenCalledWith({ macAppNames: ["Google Chrome.app"], macBundleIds: ["com.google.Chrome"] });
  expect(mocks.exec.mock.calls.map(call => call.slice(0, 2))).toEqual([
    ["/usr/bin/open", ["-a", "/Applications/Google Chrome.app", "chrome://extensions"]],
    ["/usr/bin/open", ["-a", "/Applications/Google Chrome.app", `chrome://extensions/?id=${channels[channel].extensionId}`]],
  ]);
});
it("openChromeWebStore 指定 Chrome 打开正式档商店详情页", async () => {
  await expect(openChromeWebStore()).resolves.toEqual({ ok: true });
  expect(mocks.exec.mock.calls.map(call => call.slice(0, 2))).toEqual([
    ["/usr/bin/open", ["-a", "/Applications/Google Chrome.app", `https://chromewebstore.google.com/detail/${channels.production.extensionId}`]],
  ]);
});
it("找不到 Chrome 时返回稳定错误码", async () => {
  mocks.resolve.mockReturnValue(null);
  await expect(openChromeExtensionsPage("dev")).rejects.toMatchObject({ code: "chrome_open_failed" });
  await expect(openChromeWebStore()).rejects.toMatchObject({ code: "chrome_open_failed" });
  expect(mocks.exec).not.toHaveBeenCalled();
});
it("启动命令失败映射为 chrome_open_failed", async () => {
  mocks.exec.mockImplementation((_bin, _args, cb) => cb(new Error("failure")));
  await expect(openChromeExtensionsPage("dev")).rejects.toMatchObject({ code: "chrome_open_failed" });
  await expect(openChromeWebStore()).rejects.toMatchObject({ code: "chrome_open_failed" });
});
