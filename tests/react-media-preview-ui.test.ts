// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { FilePanel } from "@/components/react/panels/FilePanel";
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
  return { f, tab };
}

it("主动打开空文件浏览标签时自动展开文件树；更改面板文件列表默认收起并与文件树解耦", async () => {
  const { f } = await mountFilePanel("");
  expect(f.shell.panels.current().treeOpen).toBe(true);
  expect(f.shell.panels.current().reviewTreeOpen).toBe(false);

  act(() => f.shell.panels.toggleTree());
  expect(f.shell.panels.current().treeOpen).toBe(false);
  expect(f.shell.panels.current().reviewTreeOpen).toBe(false);

  act(() => f.shell.panels.toggleReviewTree());
  expect(f.shell.panels.current().treeOpen).toBe(false);
  expect(f.shell.panels.current().reviewTreeOpen).toBe(true);
});
