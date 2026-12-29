/** 生命线页什么时候出来、显示哪一种。 */
import { describe, expect, it } from "vitest";
import { installationOf, sceneOf, workspaceTakesUpdates, type LifelineSituation } from "../apps/electron/main/lifeline/scene";

const running: LifelineSituation = {
  host: { kind: "ready", safeMode: null },
  page: { kind: "running" },
  slow: false,
  unresponsive: false,
  hung: false,
  takesUpdates: false,
  tools: false,
  feedback: false,
  safeModeSeen: false,
};
const kind = (change: Partial<LifelineSituation>) => sceneOf({ ...running, ...change })?.kind ?? null;

describe("生命线页", () => {
  it("一切正常时不出来，启动得快也不闪", () => {
    expect(kind({})).toBeNull();
    expect(kind({ host: { kind: "starting" }, page: { kind: "loading" } })).toBeNull();
    expect(kind({ host: { kind: "restarting", detail: "" } })).toBeNull();
  });

  it("等得久了说明在等什么", () => {
    expect(kind({ host: { kind: "starting" }, page: { kind: "loading" }, slow: true })).toBe("starting");
    expect(kind({ page: { kind: "loading" }, slow: true })).toBe("starting");
    expect(kind({ host: { kind: "restarting", detail: "" }, slow: true })).toBe("restarting");
    expect(kind({ host: { kind: "restarting", detail: "" }, page: { kind: "loading" }, slow: true })).toBe("starting");
    expect(kind({ host: { kind: "waiting" }, page: { kind: "loading" } })).toBe("waiting");
  });

  it("引擎起不来时立即出来", () => {
    expect(kind({ host: { kind: "failed", detail: "" } })).toBe("engineFailed");
    expect(kind({ host: { kind: "occupied", executable: "/a", version: null } })).toBe("occupied");
    expect(kind({ host: { kind: "busy", detail: "" } })).toBe("busy");
    expect(kind({ host: { kind: "outdated" } })).toBe("outdated");
  });

  it("用户打开的「更新与反馈」不被顶掉，返回后回到当时的状况", () => {
    const failed = { host: { kind: "failed", detail: "" } } as const;
    expect(kind({ tools: true, ...failed })).toBe("tools");
    expect(kind({ tools: true, host: { kind: "ready", safeMode: [] } })).toBe("tools");
    expect(kind({ tools: true, page: { kind: "crashed" } })).toBe("tools");
    expect(kind({ tools: true })).toBe("tools");
    expect(kind({ tools: false, ...failed })).toBe("engineFailed");
  });

  it("写到一半的反馈不被顶掉，应用恢复了也不收起", () => {
    expect(kind({ feedback: true })).toBe("feedback");
    expect(kind({ feedback: true, tools: true })).toBe("feedback");
    expect(kind({ feedback: true, host: { kind: "failed", detail: "" } })).toBe("feedback");
    expect(kind({ feedback: true, page: { kind: "crashed" } })).toBe("feedback");
  });

  it("界面崩溃时切过来；没有响应时只问，恢复了就收起", () => {
    expect(kind({ page: { kind: "crashed" } })).toBe("pageCrashed");
    expect(kind({ page: { kind: "failed", detail: "" } })).toBe("pageFailed");
    expect(kind({ unresponsive: true })).toBe("unresponsive");
    expect(kind({ unresponsive: true, tools: true })).toBe("tools");
  });

  it("界面崩溃时照后台服务此刻的状况说", () => {
    const crashed = (host: LifelineSituation["host"]) => sceneOf({ ...running, host, page: { kind: "crashed" } });
    expect(crashed({ kind: "ready", safeMode: null })).toEqual({ kind: "pageCrashed", engineRunning: true });
    expect(crashed({ kind: "starting" })).toEqual({ kind: "pageCrashed", engineRunning: false });
    expect(crashed({ kind: "restarting", detail: "" })).toEqual({ kind: "pageCrashed", engineRunning: false });
  });

  it("另一份安装说到应用为止", () => {
    expect(installationOf("/Applications/FtAi Desktop.app/Contents/Resources/binaries/ftai-rust-host", "1.2.3")).toBe("/Applications/FtAi Desktop.app (1.2.3)");
    expect(installationOf("C:\\Programs\\FtAi Desktop\\resources\\binaries\\ftai-rust-host.exe", null)).toBe("C:\\Programs\\FtAi Desktop");
    expect(installationOf("/opt/ftai/bin/ftai-rust-host", null)).toBe("/opt/ftai/bin/ftai-rust-host");
    // Windows 上登记的是扩展写法，显示时换回平常的
    expect(installationOf("\\\\?\\C:\\Programs\\FtAi Desktop\\resources\\binaries\\ftai-rust-host.exe", "1.2.3")).toBe("C:\\Programs\\FtAi Desktop (1.2.3)");
    expect(installationOf("\\\\?\\UNC\\server\\share\\FtAi Desktop\\resources\\binaries\\ftai-rust-host.exe", null)).toBe("\\\\server\\share\\FtAi Desktop");
  });

  it("安全模式的说明看过就不再出来", () => {
    const host = { kind: "ready", safeMode: [] } as const;
    expect(kind({ host })).toBe("safeMode");
    expect(kind({ host, safeModeSeen: true })).toBeNull();
    expect(sceneOf({ ...running, host })).toMatchObject({ chosen: false });
    expect(sceneOf({ ...running, host: { ...host, safeModeChosen: true } })).toMatchObject({ chosen: true });
  });

  it("「检查更新」只在工作区照常在用时交给应用内的弹窗", () => {
    const takes = (change: Partial<LifelineSituation>) => workspaceTakesUpdates({ ...running, takesUpdates: true, ...change });
    expect(takes({})).toBe(true);
    // 停在登录页，或更新插件没加载上
    expect(takes({ takesUpdates: false })).toBe(false);
    expect(takes({ host: { kind: "starting" } })).toBe(false);
    expect(takes({ host: { kind: "restarting", detail: "" } })).toBe(false);
    expect(takes({ host: { kind: "failed", detail: "" } })).toBe(false);
    expect(takes({ host: { kind: "ready", safeMode: [] }, safeModeSeen: true })).toBe(false);
    expect(takes({ page: { kind: "loading" } })).toBe(false);
    expect(takes({ page: { kind: "crashed" } })).toBe(false);
    // 选了继续等，页面还是没有响应
    expect(takes({ hung: true })).toBe(false);
    // 已经在生命线页上
    expect(takes({ tools: true })).toBe(false);
  });
});
