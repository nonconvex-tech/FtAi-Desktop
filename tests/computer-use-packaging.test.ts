import { describe, expect, it } from "vitest";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { devInstall, packagedInstall } from "../scripts/lib/host-install.mjs";
import { pickSignIdentity } from "../scripts/lib/sign-identity.mjs";

/**
 * 小程序的路径由宿主的安装说明给出（scripts/lib/host-install.mjs → ftai-rust-host.json → 宿主 install.rs），
 * 主进程不再拼环境：
 *
 * - 打包版：小程序随安装包放在 Resources/binaries 下，说明里写相对目录名；
 * - 开发版：小程序装在用户主目录的 FtAi Computer Use Dev 目录下，说明里写绝对路径，没装就不写。
 */
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const devApp = join(
  homedir(),
  "Library/Application Support/FtAi Computer Use Dev/FtAi Computer Use Dev.app",
);
/** 两份 .app 里可执行文件的位置相同（scripts/package/prepare-computer-use.mjs 组装出来的结构）。 */
const devExecutable = join(devApp, "Contents", "MacOS", "ftai-computer-use");

/** 把「哪些路径存在」写成集合：各用例只列出自己关心的路径，多写一个都看得出来。 */
function existingPaths(...paths: string[]): (path: string) => boolean {
  const existing = new Set(paths);
  return (path) => existing.has(path);
}

/**
 * 签名身份：`pnpm dev:computer-use` 用本机自签证书签开发版小程序，系统按证书记授权。
 * 钥匙串里常有 `FtAi CU Dev` 与 `FtAi CU Dev 2` 并存，其中名字恰好是 `FtAi CU Dev` 的那条优先，
 * 避免先碰到 `FtAi CU Dev 2` 之类的旧证书。
 */
describe("pickSignIdentity", () => {
  it("标准输出里有 FtAi CU Dev 时返回引号里的名字", () => {
    const output = [
      '  1) 4DC4FC212ED5960C4DF672A95D8CF66392CB9E47 "FtAi CU Dev"',
      "     1 identities found",
    ].join("\n");

    expect(pickSignIdentity(output)).toBe("FtAi CU Dev");
  });

  it("没有该证书时返回 undefined", () => {
    const output = [
      '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Apple Development: Someone (ABCDE12345)"',
      "     1 identities found",
    ].join("\n");

    expect(pickSignIdentity(output)).toBeUndefined();
  });

  it("空输出返回 undefined", () => {
    expect(pickSignIdentity("")).toBeUndefined();
  });

  it("只有 0 identities found 时返回 undefined", () => {
    expect(pickSignIdentity("     0 identities found\n")).toBeUndefined();
  });

  it("多张证书时挑中 FtAi CU Dev 那条", () => {
    const output = [
      '  1) 1111111111111111111111111111111111111111 "Apple Development: Someone (ABCDE12345)"',
      '  2) 2222222222222222222222222222222222222222 "FtAi CU Dev"',
      '  3) 3333333333333333333333333333333333333333 "Developer ID Application: Other Company"',
      "     3 identities found",
    ].join("\n");

    expect(pickSignIdentity(output)).toBe("FtAi CU Dev");
  });

  it("名字里含 FtAi CU Dev 但带后缀时返回引号里的完整名字", () => {
    const output = [
      '  1) 4444444444444444444444444444444444444444 "FtAi CU Dev 2"',
      "     1 identities found",
    ].join("\n");

    expect(pickSignIdentity(output)).toBe("FtAi CU Dev 2");
  });

  // 钥匙串里新旧证书并存时，旧的 `FtAi CU Dev 2` 排在前面的情况很常见；
  // 取第一条子串匹配会挑错身份，系统按证书记授权，签出来的开发版认不回来。
  it("精确名排在后面时优先返回精确名，而不是第一条子串匹配", () => {
    const output = [
      '  1) 5555555555555555555555555555555555555555 "FtAi CU Dev 2"',
      '  2) 6666666666666666666666666666666666666666 "FtAi CU Dev"',
      "     2 identities found",
    ].join("\n");

    expect(pickSignIdentity(output)).toBe("FtAi CU Dev");
  });

  it("只有带后缀的 FtAi CU Dev 2 时仍退回子串匹配返回它", () => {
    const output = [
      '  1) 7777777777777777777777777777777777777777 "FtAi CU Dev 2"',
      '  2) 8888888888888888888888888888888888888888 "Apple Development: Someone (ABCDE12345)"',
      "     2 identities found",
    ].join("\n");

    expect(pickSignIdentity(output)).toBe("FtAi CU Dev 2");
  });
});

describe("安装说明里的小程序路径", () => {
  it("打包版 macOS 给相对 binaries 的目录名", () => {
    const install = packagedInstall({
      platform: "darwin",
      executable: "FtAi Desktop",
      version: "0.0.0",
    });

    expect(install.paths.computerUse).toBe("FtAi Computer Use.app");
  });

  it("打包版非 macOS 不给小程序路径（小程序只存在于 macOS）", () => {
    const install = packagedInstall({
      platform: "win32",
      executable: "FtAi Desktop",
      version: "0.0.0",
    });

    expect(install.paths.computerUse).toBeUndefined();
  });

  it("开发版装了 Dev.app 时给出绝对路径", () => {
    const install = devInstall(
      rootDir,
      "/Electron",
      "darwin",
      existingPaths(devExecutable),
    );

    expect(install.paths.computerUse).toBe(devApp);
  });

  it("开发版没装 Dev.app 时不给路径，宿主退回只连已在运行的进程", () => {
    const install = devInstall(rootDir, "/Electron", "darwin", existingPaths());

    expect(install.paths.computerUse).toBeUndefined();
  });
});
