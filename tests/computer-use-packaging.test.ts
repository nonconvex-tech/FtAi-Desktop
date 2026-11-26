import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { devInstall, packagedInstall } from "../scripts/lib/host-install.mjs";
import { pickSignIdentity } from "../scripts/lib/sign-identity.mjs";
import { assembleComputerUseApp } from "../scripts/package/prepare-computer-use.mjs";

/**
 * 小程序的路径由宿主的安装说明给出（scripts/lib/host-install.mjs → ftai-rust-host.json → 宿主 install.rs），
 * 主进程不再拼环境：
 *
 * - 打包版：小程序随安装包放在 Resources/binaries 下，说明里写相对目录名；
 * - 开发版：小程序装在用户主目录的 FtAi Computer Use Dev 目录下，说明里写绝对路径，没装就不写。
 *
 * 这里读真实仓库文件，把「说明里写的名字 / 组装脚本装出的名字 / 打包配置收的名字」钉在一起：
 * 任何一处改名而别处没跟上，宿主要么永远判「没装」（静默退化成电脑操控不可用），要么拉起一个不存在的包。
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

function readScript(relativePath: string): string {
  return readFileSync(join(rootDir, relativePath), "utf8");
}

/**
 * 取 `const <name> = "..."` 的字符串值。
 * 不用 import：这些 .mjs 脚本没有对应的命名导出，import 一个不存在的导出会让整个测试文件加载失败，
 * 把其他用例一起带红。
 */
function constString(source: string, name: string, file: string): string {
  const match = source.match(new RegExp(`const ${name} = "([^"]+)"`));
  expect(match, `${file} 里找不到 const ${name} = "..."，本契约测试的前提已失效`).not.toBeNull();
  return match![1];
}

const prepareSource = readScript("scripts/package/prepare-computer-use.mjs");
const devSource = readScript("scripts/dev/dev-computer-use.mjs");
const builderConfig = readScript("electron-builder.yml");
/** 打包组装脚本给出的程序名，后续几条都以它为准。 */
const preparedExecutable = constString(
  prepareSource,
  "executableName",
  "scripts/package/prepare-computer-use.mjs",
);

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

  // 反方向：只有目录、包内没有可执行文件时不算装。判「装了没有」若改成看目录，
  // 上面两条会因路径恰好一致而通过，这条把「只认可执行文件」本身钉住。
  it("只有 Dev.app 目录、包内没有可执行文件时不算装了", () => {
    const decoy = existingPaths(join(devApp, "Contents", "MacOS", `${preparedExecutable}-renamed`));
    const install = devInstall(rootDir, "/Electron", "darwin", decoy);

    expect(install.paths.computerUse).toBeUndefined();
  });
});

/**
 * 小程序目录名在各处各写一遍：安装说明、组装脚本、打包配置。
 * 任何一处改名而别处没跟上，打包就会漏收或宿主认不出小程序；这里读真实文件把三处钉在一起。
 */
describe("小程序目录名在各处一致", () => {
  it("打包版的目录名同时出现在安装说明、组装脚本与打包配置里", () => {
    const install = packagedInstall({
      platform: "darwin",
      executable: "FtAi Desktop",
      version: "0.0.0",
    });
    const hostAppName = install.paths.computerUse;

    expect(
      builderConfig,
      `electron-builder.yml 的 extraResources filter 里没有 "${hostAppName}"，打包时收不到小程序`,
    ).toContain(hostAppName);
    expect(
      prepareSource,
      `scripts/package/prepare-computer-use.mjs 里没有 "${hostAppName}"，组装出的目录与打包配置对不上`,
    ).toContain(hostAppName);
  });

  it("开发版的目录名与 dev-computer-use.mjs 装出来的一致", () => {
    const installedName = constString(devSource, "appName", "scripts/dev/dev-computer-use.mjs");

    expect(
      installedName,
      `开发版装成 "${installedName}"，安装说明里找的是 "${basename(devApp)}"；开发版会被永远判成没装`,
    ).toBe(basename(devApp));
  });
});

/**
 * 可执行文件名在各处各写一遍：安装说明判定「装了没有」的路径、打包组装脚本、
 * Info.plist 的 CFBundleExecutable、开发版组装脚本。
 *
 * 宿主改成看包内可执行文件后，这个名字成了「装了没有」的唯一依据：任何一处改名而别处没跟上，
 * 宿主都会永远判「没装」，静默退化成「电脑操控不可用」，而目录名测试仍是绿的。
 */
describe("小程序可执行文件名在各处一致", () => {
  const infoPlist = readFileSync(
    join(rootDir, "apps/computer-use/helper/bundle/release/Info.plist"),
    "utf8",
  );

  it("prepare-computer-use.mjs 组装的程序名与 Info.plist 的 CFBundleExecutable 一致", () => {
    const bundleExecutable = infoPlist.match(
      /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/,
    )?.[1];
    expect(
      bundleExecutable,
      "apps/computer-use/helper/bundle/release/Info.plist 里找不到 CFBundleExecutable",
    ).toBeDefined();
    expect(
      bundleExecutable,
      `Info.plist 声明的主程序是 "${bundleExecutable}"，组装脚本拷进去的是 "${preparedExecutable}"；系统会按声明去找，找不到就不启动`,
    ).toBe(preparedExecutable);
  });

  it("dev-computer-use.mjs 组装的开发版程序名与打包版一致", () => {
    const devExecutableName = constString(
      devSource,
      "executableName",
      "scripts/dev/dev-computer-use.mjs",
    );
    expect(
      devExecutableName,
      `开发版装出 "${devExecutableName}"，宿主只认打包版与开发版共用的 "${preparedExecutable}"，开发版会被判成没装`,
    ).toBe(preparedExecutable);
  });

  it("安装说明判「装了没有」拼的就是这个程序名与这个位置", () => {
    const found = devInstall(rootDir, "/Electron", "darwin", existingPaths(devExecutable));

    expect(
      found.paths.computerUse,
      `开发版的判定路径不是 ${devExecutable}；改了位置或名字而组装脚本没跟上时，开发版会被判成没装`,
    ).toBe(devApp);
  });
});

/**
 * electron-builder.yml 的 extraResources 结构契约。
 *
 * 现有测试只在整份 YAML 文本里找名字：名字写进注释、或 from 项的落点从 `to: binaries`
 * 改成别处，都能通过，但打包出来的安装包里宿主按 Resources/binaries 找不到小程序。
 * 仓库里没有 yaml / js-yaml，这里按两空格缩进逐行解析，只取这一项。
 */
describe("electron-builder.yml 中 from: binaries 项的结构", () => {
  /**
   * 取顶层 `extraResources:` 段里 `from: <from>` 的那一项（含首行的连续若干行）。
   * 段落结束于下一个顶格的非空行；项之间以两空格缩进的 `- ` 行分隔。
   */
  function findExtraResourcesEntry(
    config: string,
    from: string,
  ): { lines: string[]; lineNo: number } | undefined {
    const lines = config.split(/\r?\n/);
    const sectionStart = lines.findIndex((line) => /^extraResources:\s*$/.test(line));
    if (sectionStart < 0) return undefined;

    let sectionEnd = lines.length;
    for (let i = sectionStart + 1; i < lines.length; i += 1) {
      if (lines[i].trim() !== "" && !lines[i].startsWith(" ")) {
        sectionEnd = i;
        break;
      }
    }

    const itemStarts: number[] = [];
    for (let i = sectionStart + 1; i < sectionEnd; i += 1) {
      if (/^ {2}- \S/.test(lines[i])) itemStarts.push(i);
    }

    for (let k = 0; k < itemStarts.length; k += 1) {
      const start = itemStarts[k];
      const end = k + 1 < itemStarts.length ? itemStarts[k + 1] : sectionEnd;
      const itemLines = lines.slice(start, end);
      if (itemLines[0].replace(/^ {2}- /, "").trim() === `from: ${from}`) {
        return { lines: itemLines, lineNo: start + 1 };
      }
    }
    return undefined;
  }

  /** 取一项里某个键下缩进更深的块序列值，注释与空行跳过（挪进注释不算数）。 */
  function blockSequence(itemLines: string[], key: string): string[] | undefined {
    const keyIndex = itemLines.findIndex((line) =>
      new RegExp(`^\\s+${key}:\\s*$`).test(line),
    );
    if (keyIndex < 0) return undefined;
    const keyIndent = itemLines[keyIndex].search(/\S/);
    const values: string[] = [];
    for (let i = keyIndex + 1; i < itemLines.length; i += 1) {
      const line = itemLines[i];
      if (line.trim() === "" || line.trim().startsWith("#")) continue;
      if (line.search(/\S/) <= keyIndent) break;
      const value = line.match(/^\s*-\s*(.+?)\s*$/)?.[1];
      if (value !== undefined) values.push(value.replace(/^"(.*)"$/, "$1"));
    }
    return values;
  }

  it("from: binaries 这一项的落点是 to: binaries", () => {
    const entry = findExtraResourcesEntry(builderConfig, "binaries");
    expect(
      entry,
      "electron-builder.yml 顶层 extraResources 里找不到 from: binaries 这一项",
    ).toBeDefined();

    const toValues = entry!.lines
      .map((line) => line.match(/^ {4}to:\s*(\S+)\s*$/)?.[1])
      .filter((value): value is string => value !== undefined);
    expect(
      toValues,
      `从第 ${entry!.lineNo} 行开始的 from: binaries 项落点不是 to: binaries；打包后宿主按 Resources/binaries 找不到小程序：\n${entry!.lines.join("\n")}`,
    ).toContain("binaries");
  });

  it("from: binaries 这一项的 filter 收进小程序包内文件", () => {
    const entry = findExtraResourcesEntry(builderConfig, "binaries");
    expect(
      entry,
      "electron-builder.yml 顶层 extraResources 里找不到 from: binaries 这一项",
    ).toBeDefined();

    const filters = blockSequence(entry!.lines, "filter");
    expect(
      filters,
      `从第 ${entry!.lineNo} 行开始的 from: binaries 项里找不到 filter 列表`,
    ).toBeDefined();
    expect(
      filters,
      `from: binaries 项的 filter 里没有 "FtAi Computer Use.app/**/*"；filter 只匹配文件，写目录名匹配不到任何东西，打包会漏掉小程序：\n${entry!.lines.join("\n")}`,
    ).toContain("FtAi Computer Use.app/**/*");
  });
});

/**
 * 正式版小程序的显示名与图标。
 *
 * 系统设置「隐私与安全性」的三项权限列表里，看到的名字取自应用包的 InfoPlist.strings，图标取自
 * Info.plist 的 CFBundleIconFile。中文系统原来显示「FtAi 电脑操控」、图标空白；改成中英文都是
 * 「FtAi Computer Use」，图标用小程序自己的（与 FtAi Desktop 的内容不同，下面的用例锁住）。开发版（bundle/dev）不在这里改。
 */
describe("正式版小程序的显示名与图标", () => {
  const releaseDir = "apps/computer-use/helper/bundle/release";
  const expectedName = "FtAi Computer Use";

  /** 取 InfoPlist.strings 里 `<key> = "<值>";` 的值。 */
  function stringsValue(source: string, key: string): string | undefined {
    return source.match(new RegExp(`^${key} = "([^"]*)";`, "m"))?.[1];
  }

  function iconFileOf(infoPlist: string): string | undefined {
    return infoPlist.match(/<key>CFBundleIconFile<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
  }

  /** electron-builder.yml 里 `mac:` 段的 `icon:`，即 FtAi Desktop 自己的图标。 */
  function desktopMacIcon(config: string): string | undefined {
    const lines = config.split(/\r?\n/);
    const start = lines.findIndex((line) => /^mac:\s*$/.test(line));
    if (start < 0) return undefined;
    for (let i = start + 1; i < lines.length; i += 1) {
      if (lines[i].trim() !== "" && !lines[i].startsWith(" ")) break;
      const icon = lines[i].match(/^ {2}icon:\s*(\S+)\s*$/)?.[1];
      if (icon !== undefined) return icon;
    }
    return undefined;
  }

  for (const locale of ["en.lproj", "zh-Hans.lproj"]) {
    it(`${locale} 的显示名是 FtAi Computer Use`, () => {
      const strings = readScript(`${releaseDir}/${locale}/InfoPlist.strings`);

      expect(stringsValue(strings, "CFBundleName")).toBe(expectedName);
      expect(stringsValue(strings, "CFBundleDisplayName")).toBe(expectedName);
    });
  }

  it("Info.plist 声明的图标就是组装脚本拷进去的那个，且是小程序自己的图标，不复用 FtAi Desktop 的", () => {
    const iconFile = iconFileOf(readScript(`${releaseDir}/Info.plist`));
    expect(iconFile, `${releaseDir}/Info.plist 里没有 CFBundleIconFile，系统设置里图标是空白`).toBeDefined();

    expect(
      iconFile,
      "Info.plist 声明的图标文件名与组装脚本拷进 Contents/Resources 的不一致，系统找不到图标",
    ).toBe(constString(prepareSource, "iconFile", "scripts/package/prepare-computer-use.mjs"));
    const iconSource = constString(prepareSource, "iconSource", "scripts/package/prepare-computer-use.mjs");
    const desktopIcon = desktopMacIcon(builderConfig);
    expect(desktopIcon, "electron-builder.yml 里找不到 mac 段的 icon").toBeDefined();
    // 两个程序在系统设置的授权列表里挨着出现，图标一样就分不出谁是谁：内容必须不同，换个文件名不算。
    expect(
      readFileSync(join(rootDir, iconSource)).equals(readFileSync(join(rootDir, desktopIcon!))),
      "小程序的图标与 FtAi Desktop 的 mac 图标内容相同",
    ).toBe(false);
  });

  // 组装要用 plutil 改版本号，只有 macOS 上有。
  it.skipIf(process.platform !== "darwin")("组装出的应用包带着图标与中英文显示名", () => {
    const workDir = mkdtempSync(join(tmpdir(), "ftai-cu-assemble-"));
    try {
      const executable = join(workDir, "ftai-computer-use");
      writeFileSync(executable, "binary");
      const targetApp = join(workDir, "FtAi Computer Use.app");

      assembleComputerUseApp({ targetApp, executable, version: "9.8.7" });

      const infoPlist = readFileSync(join(targetApp, "Contents/Info.plist"), "utf8");
      const iconFile = iconFileOf(infoPlist);
      expect(iconFile).toBeDefined();
      const packagedIcon = readFileSync(join(targetApp, "Contents/Resources", iconFile!));
      expect(
        packagedIcon.equals(
          readFileSync(join(rootDir, constString(prepareSource, "iconSource", "scripts/package/prepare-computer-use.mjs"))),
        ),
        "包里的图标不是组装脚本指定的小程序图标",
      ).toBe(true);
      expect(
        packagedIcon.equals(readFileSync(join(rootDir, "resources/icons/icon.icns"))),
        "包里的图标还是 FtAi Desktop 的 icon.icns",
      ).toBe(false);
      for (const locale of ["en.lproj", "zh-Hans.lproj"]) {
        const strings = readFileSync(
          join(targetApp, "Contents/Resources", locale, "InfoPlist.strings"),
          "utf8",
        );
        expect(stringsValue(strings, "CFBundleDisplayName"), locale).toBe(expectedName);
      }
      expect(infoPlist).toMatch(/<key>CFBundleVersion<\/key>\s*<string>9\.8\.7<\/string>/);
      expect(infoPlist).toMatch(/<key>CFBundleShortVersionString<\/key>\s*<string>9\.8\.7<\/string>/);
      const mode = statSync(join(targetApp, "Contents/MacOS", preparedExecutable)).mode & 0o777;
      expect(mode).toBe(0o755);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
