#!/usr/bin/env node
/**
 * 校验 Linux CLI 安装包（`dist-cli/ftai-<版本>-linux-x64.tar.gz`）：
 * 1. 归档目录层级干净，不含 macOS AppleDouble（`._*`）文件；
 * 2. 包含可执行的 `ftai`、`ftai-rust-host`，安装说明 `ftai-rust-host.json`（channel=cli 且版本一致），以及非空的 `skills/`、`packs/`；
 * 3. 两个可执行文件均为 64 位小端 ELF x86-64，且动态符号版本表（`SHT_GNU_verneed`）要求的 `GLIBC_*` 不高于 2.28；
 * 4. 带 `--smoke` 时（只在 Linux x86_64 上能跑）再用隔离目录实跑烟测，确认宿主能拉起、通信并干净退出。
 *
 * 1～3 只读归档，不运行里面的程序，发布时上传前核对的就是这些；烟测是测试，只在检查阶段跑（`check:cli:linux`）。
 *
 * 用法：node scripts/package/verify-cli-package.mjs <tar.gz 路径> [期望版本号] [--smoke]
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

const ELF_CLASS_64 = 2;
const ELF_DATA_LSB = 1;
const EM_X86_64 = 0x3e;
const SHT_GNU_VERNEED = 0x6ffffffe;
const MAX_GLIBC = [2, 28, 0];

function parseVersionTuple(tag) {
  const match = /^GLIBC_(\d+)\.(\d+)(?:\.(\d+))?$/.exec(tag);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

function compareVersionTuple(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function readCString(buf, tableOffset, strOffset) {
  const start = tableOffset + strOffset;
  if (start < 0 || start >= buf.length) {
    throw new Error(`ELF string offset out of bounds: ${start}`);
  }
  const end = buf.indexOf(0, start);
  if (end === -1) {
    throw new Error(`Unterminated ELF string at offset ${start}`);
  }
  return buf.subarray(start, end).toString("utf8");
}

/**
 * 校验单个二进制是 Linux x86_64 ELF64，且动态链接器要求的 GLIBC 符号版本不高于 `maxGlibc`。
 */
export function verifyLinuxX64Elf(binaryPath, maxGlibc = MAX_GLIBC) {
  const label = basename(binaryPath);
  const buf = readFileSync(binaryPath);
  if (buf.length < 64 || buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) {
    throw new Error(`${label} 不是合法的 ELF 可执行文件`);
  }
  if (buf[4] !== ELF_CLASS_64 || buf[5] !== ELF_DATA_LSB) {
    throw new Error(`${label} 不是 64 位小端 ELF（class=${buf[4]}, data=${buf[5]}）`);
  }
  const machine = buf.readUInt16LE(18);
  if (machine !== EM_X86_64) {
    throw new Error(`${label} 架构不匹配：期望 x86_64 (0x3e)，实际为 0x${machine.toString(16)}`);
  }

  const shoff = Number(buf.readBigUInt64LE(40));
  const shentsize = buf.readUInt16LE(58);
  const shnum = buf.readUInt16LE(60);
  if (shoff === 0 || shnum === 0) return [];

  const readSectionHeader = (index) => {
    const offset = shoff + index * shentsize;
    if (offset + shentsize > buf.length) {
      throw new Error(`${label} 的 ELF section header 越界`);
    }
    return {
      type: buf.readUInt32LE(offset + 4),
      offset: Number(buf.readBigUInt64LE(offset + 24)),
      size: Number(buf.readBigUInt64LE(offset + 32)),
      link: buf.readUInt32LE(offset + 40),
    };
  };

  const glibcVersions = [];
  for (let i = 0; i < shnum; i++) {
    const sh = readSectionHeader(i);
    if (sh.type !== SHT_GNU_VERNEED || sh.size === 0) continue;
    const strtab = readSectionHeader(sh.link);
    let vnOffset = sh.offset;
    const sectionEnd = sh.offset + sh.size;
    while (vnOffset + 16 <= sectionEnd) {
      const vnCnt = buf.readUInt16LE(vnOffset + 2);
      const vnAux = buf.readUInt32LE(vnOffset + 8);
      const vnNext = buf.readUInt32LE(vnOffset + 12);
      let vnaOffset = vnOffset + vnAux;
      for (let j = 0; j < vnCnt; j++) {
        if (vnaOffset + 16 > sectionEnd) {
          throw new Error(`${label} 的 SHT_GNU_verneed 辅助条目越界`);
        }
        const vnaName = readCString(buf, strtab.offset, buf.readUInt32LE(vnaOffset + 8));
        const tuple = parseVersionTuple(vnaName);
        if (tuple) {
          glibcVersions.push(vnaName);
          if (compareVersionTuple(tuple, maxGlibc) > 0) {
            throw new Error(
              `${label} 依赖了高于上限 GLIBC_${maxGlibc[0]}.${maxGlibc[1]} 的符号版本：${vnaName}`,
            );
          }
        }
        const vnaNext = buf.readUInt32LE(vnaOffset + 12);
        if (vnaNext === 0) break;
        vnaOffset += vnaNext;
      }
      if (vnNext === 0) break;
      vnOffset += vnNext;
    }
  }
  return glibcVersions;
}

/**
 * 直接读取 tar.gz 原始块头列出全部条目名（绕开 macOS BSD tar 自动隐藏 `._*` AppleDouble 扩展属性条目的行为）。
 */
function listRawTarEntries(archivePath) {
  const tar = gunzipSync(readFileSync(archivePath));
  const entries = [];
  let offset = 0;
  let pendingLongName = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const typeFlag = String.fromCharCode(header[156]);
    const sizeText = header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim();
    const size = sizeText ? Number.parseInt(sizeText, 8) : 0;
    const dataOffset = offset + 512;
    const nextOffset = dataOffset + Math.ceil(size / 512) * 512;

    if (typeFlag === "L") {
      pendingLongName = tar.subarray(dataOffset, dataOffset + size).toString("utf8").replace(/\0+$/, "");
    } else if (typeFlag !== "x" && typeFlag !== "g") {
      const nameRaw = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
      const prefixRaw = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
      const fullName = pendingLongName ?? (prefixRaw ? `${prefixRaw}/${nameRaw}` : nameRaw);
      pendingLongName = null;
      if (fullName) entries.push(fullName.replace(/\/+$/, ""));
    }
    offset = nextOffset;
  }
  return entries;
}

/**
 * 完整校验 CLI 安装包。
 *
 * @param {string} archivePath tar.gz 路径
 * @param {string} expectedVersion 期望版本号（不含前导 v）
 * @param {{ smoke?: boolean }} [options] smoke 为 true 时实跑烟测；不在 Linux x86_64 上时直接报错，不悄悄跳过
 */
export function verifyCliPackage(archivePath, expectedVersion, options = {}) {
  if (options.smoke && !(process.platform === "linux" && process.arch === "x64")) {
    throw new Error(`烟测只能在 Linux x86_64 上跑，当前是 ${process.platform}-${process.arch}`);
  }
  const resolvedArchive = resolve(archivePath);
  if (!existsSync(resolvedArchive) || statSync(resolvedArchive).size === 0) {
    throw new Error(`CLI 安装包不存在或为空: ${resolvedArchive}`);
  }

  const expectedRoot = `ftai-${expectedVersion}-linux-x64`;
  const entries = listRawTarEntries(resolvedArchive);
  if (entries.length === 0) {
    throw new Error(`CLI 安装包内容为空: ${resolvedArchive}`);
  }
  for (const entry of entries) {
    if (entry !== expectedRoot && !entry.startsWith(`${expectedRoot}/`)) {
      throw new Error(`CLI 安装包含有顶层目录 ${expectedRoot} 之外的条目: ${entry}`);
    }
    const segments = entry.split("/").filter(Boolean);
    if (segments.some((segment) => segment.startsWith("._"))) {
      throw new Error(`CLI 安装包含有 macOS AppleDouble 元数据文件: ${entry}`);
    }
  }

  const workDir = mkdtempSync(join(tmpdir(), "ftai-cli-verify-"));
  let smokeHome = null;
  let unpackedDir = null;
  try {
    execFileSync("tar", ["-xzf", resolvedArchive, "-C", workDir], { stdio: "pipe" });
    unpackedDir = join(workDir, expectedRoot);
    if (!existsSync(unpackedDir) || !statSync(unpackedDir).isDirectory()) {
      throw new Error(`解包后缺少目录: ${expectedRoot}`);
    }

    for (const binName of ["ftai", "ftai-rust-host"]) {
      const binPath = join(unpackedDir, binName);
      if (!existsSync(binPath) || !statSync(binPath).isFile()) {
        throw new Error(`安装包缺少可执行文件: ${binName}`);
      }
      if ((statSync(binPath).mode & 0o111) === 0) {
        throw new Error(`可执行文件缺少执行权限: ${binName}`);
      }
      verifyLinuxX64Elf(binPath);
    }

    const installPath = join(unpackedDir, "ftai-rust-host.json");
    if (!existsSync(installPath)) {
      throw new Error("安装包缺少 ftai-rust-host.json");
    }
    const install = JSON.parse(readFileSync(installPath, "utf8"));
    if (install.channel !== "cli") {
      throw new Error(`ftai-rust-host.json channel 期望为 "cli"，实际为 ${JSON.stringify(install.channel)}`);
    }
    if (install.version !== expectedVersion) {
      throw new Error(`ftai-rust-host.json version ${install.version} 与期望版本 ${expectedVersion} 不一致`);
    }
    if (install.paths?.skills !== "skills" || install.paths?.packs !== "packs") {
      throw new Error(`ftai-rust-host.json paths 配置异常: ${JSON.stringify(install.paths)}`);
    }

    for (const dirName of ["skills", "packs"]) {
      const builtinDir = join(unpackedDir, dirName);
      if (!existsSync(builtinDir) || !statSync(builtinDir).isDirectory() || readdirSync(builtinDir).length === 0) {
        throw new Error(`安装包缺少内置目录或目录为空: ${dirName}`);
      }
    }

    if (options.smoke) {
      smokeHome = join(workDir, "smoke-home");
      mkdirSync(smokeHome, { recursive: true });
      runSmoke(join(unpackedDir, "ftai"), smokeEnvironment(smokeHome), expectedVersion);
    }
  } finally {
    if (smokeHome && unpackedDir && existsSync(join(unpackedDir, "ftai-rust-host"))) {
      try {
        execFileSync(join(unpackedDir, "ftai-rust-host"), ["--stop"], {
          env: smokeEnvironment(smokeHome),
          stdio: "ignore",
        });
      } catch {
        // 清理兜底：若已正常停止则忽略
      }
    }
    rmSync(workDir, { recursive: true, force: true });
  }
}

/** 烟测用的环境：数据目录全部落在临时目录里，不碰这台机器上真实的 ~/.ftai。 */
function smokeEnvironment(smokeHome) {
  return {
    ...process.env,
    HOME: smokeHome,
    FTAI_HOME: join(smokeHome, ".ftai"),
    FTAI_HOST_HOME: join(smokeHome, ".ftai", "harness"),
    FTAI_SENTRY_ENABLED: "0",
    LANG: "en_US.UTF-8",
  };
}

/**
 * 在全新的数据目录上走一遍：版本 → 查状态（只查不拉起）→ 用只读命令拉起后台服务 → 再查状态 → 停掉。
 * `ftai status` 不拉起后台服务，没在跑时以 1 退出（docs/rust-host/cli.md），所以要靠别的命令拉起；
 * `remote-control devices` 在没有终端时只读出已配对的设备，不改任何状态。
 */
function runSmoke(ftaiBin, env, expectedVersion) {
  const ftai = (args) => execFileSync(ftaiBin, args, { encoding: "utf8", env, stdio: "pipe" });

  const versionOut = ftai(["version"]).trim();
  if (versionOut !== `ftai ${expectedVersion}`) {
    throw new Error(`ftai version 输出异常：期望 "ftai ${expectedVersion}"，实际为 "${versionOut}"`);
  }

  // 退出码；被信号结束时 status 为 null，记下信号名
  let idleExit = 0;
  try {
    ftai(["status"]);
  } catch (error) {
    idleExit = error.status ?? error.signal;
  }
  if (idleExit !== 1) {
    throw new Error(`后台服务没在跑时 ftai status 应以 1 退出，实际为 ${idleExit}（为 0 时说明它把服务拉起来了）`);
  }

  ftai(["remote-control", "devices"]);
  ftai(["status"]);
  ftai(["stop"]);
}

const isDirectRun = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isDirectRun) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const args = process.argv.slice(2);
  const smoke = args.includes("--smoke");
  const [archiveArg, versionArg] = args.filter((arg) => arg !== "--smoke");
  const expectedVersion = (versionArg || JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version)
    .trim()
    .replace(/^v/, "");
  const archivePath = archiveArg
    ? resolve(archiveArg)
    : join(root, "dist-cli", `ftai-${expectedVersion}-linux-x64.tar.gz`);
  verifyCliPackage(archivePath, expectedVersion, { smoke });
  console.log(`Verified Linux CLI package${smoke ? " (with smoke test)" : ""}: ${archivePath}`);
}
