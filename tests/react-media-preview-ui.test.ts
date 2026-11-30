// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { FilePanel } from "@/components/react/panels/Files";
import { renderFixture, settleRender } from "./helpers/react-render";
import { hostSession } from "./helpers/react-application";
import { workbenchFixture } from "./helpers/react-workbench";

vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function mountFilePanel(path: string, snapshotOverrides: Record<string, unknown> = {}) {
  const w = workbenchFixture();
  w.mocks.files.read.mockResolvedValue({
    exists: true,
    isDirectory: false,
    isFile: true,
    text: null,
    base64: null,
    mimeType: null,
    tooLarge: false,
    sizeBytes: 8_800_000,
    ...snapshotOverrides,
  });
  const f = await renderFixture({
    ...w,
    services: { ...w.services, workbench: w.workbench },
  });
  cleanups.push(f.dispose);
  f.events.sessions.emit({
    ready: true,
    sessions: [hostSession("s1", { cwd: "/repo" })],
    sideChats: [],
  });
  f.app.workspace.selectSession("s1");
  f.shell.panels.setSize(1200, 800);
  f.shell.panels.openFile(path, "s1", true);
  const tab = f.shell.panels.current().side.find((item) => item.kind === "file")!;
  await f.render(h(FilePanel, { tab, visible: true }));
  await settleRender();
  return { f, tab, t: f.app.foundation.messages.t };
}

it("打开视频文件时默认收起文件树、渲染自定义视频播放器并走流式本地协议", async () => {
  const { f, t } = await mountFilePanel("/repo/demo.mp4", {
    mimeType: "video/mp4",
    sizeBytes: 8_800_000,
  });

  // 默认收起文件树，不挤占预览画幅
  expect(f.shell.panels.current().treeOpen).toBe(false);
  const treeToggle = f.el.querySelector(
    `button[aria-label="${t("sidePanel.fileTree.open")}"]`,
  );
  expect(treeToggle?.getAttribute("aria-pressed")).toBe("false");

  // 渲染自定义视频播放器（无原生 controls 属性），src 走 ftai://local-file
  const video = f.el.querySelector("video") as HTMLVideoElement | null;
  expect(video).not.toBeNull();
  expect(video!.hasAttribute("controls")).toBe(false);
  expect(video!.getAttribute("src")).toBe(
    `ftai://local-file/${encodeURIComponent("/repo/demo.mp4")}`,
  );
  expect(f.el.querySelector("[data-video-controls]")).not.toBeNull();
  expect(f.el.querySelector(`button[aria-label="${t("sidePanel.media.play")}"]`)).not.toBeNull();
  expect(f.el.querySelector(`button[aria-label="${t("sidePanel.file.copyPath")}"]`)).not.toBeNull();
  expect(f.el.querySelector(`button[aria-label="${t("sidePanel.file.options")}"]`)).not.toBeNull();

  // 视频解码错误时优雅降级并同时给出「默认应用打开」和「在 Finder/资源管理器中显示」
  await act(async () => {
    video!.dispatchEvent(new Event("error"));
  });
  expect(f.el.textContent).toContain(t("sidePanel.media.videoPlaybackFailed"));
  expect(f.el.textContent).toContain(t("sidePanel.file.openExternal"));
  const revealButtons = [...f.el.querySelectorAll("button")].filter((btn) =>
    /Finder|资源管理器|文件夹|Explorer|enclosing folder/.test(btn.textContent ?? ""),
  );
  expect(revealButtons.length).toBeGreaterThanOrEqual(1);
});

it("打开音频文件时渲染自定义音频播放器，不支持的格式展示细化文案与双操作按钮", async () => {
  const { f, t } = await mountFilePanel("/repo/clip.mp3", {
    mimeType: "audio/mpeg",
    sizeBytes: 1_200_000,
  });
  const audio = f.el.querySelector("audio");
  expect(audio).not.toBeNull();
  expect(audio!.getAttribute("src")).toBe(
    `ftai://local-file/${encodeURIComponent("/repo/clip.mp3")}`,
  );

  const unsupported = await mountFilePanel("/repo/raw.mov", {
    mimeType: null,
    text: null,
  });
  expect(unsupported.f.el.textContent).toContain(t("sidePanel.file.unsupportedVideo"));
  expect(unsupported.f.el.textContent).toContain(t("sidePanel.file.openExternal"));
  const revealButtons = [...unsupported.f.el.querySelectorAll("button")].filter((btn) =>
    /Finder|资源管理器|文件夹|Explorer|enclosing folder/.test(btn.textContent ?? ""),
  );
  expect(revealButtons.length).toBeGreaterThanOrEqual(1);
});

it("主动打开空文件浏览标签时自动展开文件树；审阅面板树开关与文件树解耦", async () => {
  const { f } = await mountFilePanel("");
  expect(f.shell.panels.current().treeOpen).toBe(true);
  expect(f.shell.panels.current().reviewTreeOpen).toBe(true);

  act(() => f.shell.panels.toggleTree());
  expect(f.shell.panels.current().treeOpen).toBe(false);
  expect(f.shell.panels.current().reviewTreeOpen).toBe(true);
});
