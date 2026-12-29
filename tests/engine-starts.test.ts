/** 连续两次没能正常启动才用安全模式：计数跨进程保留，换版本与正常启动成功清零。 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: {} }));

const { EngineStarts } = await import("../apps/electron/main/host/engine-starts");

describe("引擎启动失败的计数", () => {
  let directory: string;
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "engine-starts-")); });
  afterEach(() => { rmSync(directory, { recursive: true, force: true }); });
  const open = (version = "1.0.0") => new EngineStarts(directory, version);

  it("第二次失败之后用安全模式，重开应用仍然如此", () => {
    const starts = open();
    starts.failed();
    expect(starts.safeMode).toBe(false);
    expect(open().safeMode).toBe(false);
    starts.failed();
    expect(starts.safeMode).toBe(true);
    expect(open().safeMode).toBe(true);
  });

  it("正常启动成功后从头数", () => {
    const starts = open();
    starts.failed();
    starts.reset();
    starts.failed();
    expect(open().safeMode).toBe(false);
  });

  it("换了版本从头数", () => {
    const starts = open();
    starts.failed();
    starts.failed();
    expect(open("1.0.1").safeMode).toBe(false);
  });

  it("用户自己选的安全模式一直用到他恢复正常启动，并与启动失败换过来的分得开", () => {
    const starts = open();
    starts.chooseSafeMode();
    expect(open()).toMatchObject({ safeMode: true, safeModeChosen: true });
    // 安全模式也起不来：不再是他选的了，照启动失败说
    starts.failed();
    expect(open()).toMatchObject({ safeMode: true, safeModeChosen: false });
    starts.reset();
    expect(open()).toMatchObject({ safeMode: false, safeModeChosen: false });
  });

  it("文件坏了当作没有失败过", () => {
    writeFileSync(join(directory, "engine-starts.json"), "{");
    expect(open().safeMode).toBe(false);
  });
});
