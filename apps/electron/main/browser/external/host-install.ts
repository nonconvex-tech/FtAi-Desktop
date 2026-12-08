import { createHash } from "node:crypto";
import { access, chmod, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import channels from "../../../../browser-extension/channels.json";
import type { ExternalNativeHostStatus } from "@shared/browser/external/protocol";
import type { BrowserChannel } from "./channel";
import { windowsRegistry, type WindowsRegistry } from "./win-registry";

const CHROME_MANIFEST_DIRECTORY = ["Library", "Application Support", "Google", "Chrome", "NativeMessagingHosts"] as const;
const WINDOWS_NATIVE_HOST_REG_ROOT = "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts";

export class NativeHostInstallError extends Error {
  constructor(public readonly code: "host_binary_missing" | "host_install_failed" | "unsupported_platform", message?: string) {
    super(code);
    this.cause = message;
  }
}

export interface NativeHostPaths {
  channel: BrowserChannel;
  hostPath: string;
  manifestPath: string;
  hostName: string;
  displayName: string;
  extensionId: string;
}

export interface NativeHostOperationOptions {
  channel: BrowserChannel;
  sourceBinary?: string;
  homeDirectory?: string;
  chromeDirectory?: string;
  platform?: NodeJS.Platform;
  /** Windows 注册表读写适配器；测试可注入内存桩避免修改真实 HKCU。 */
  registry?: WindowsRegistry;
}

/** 确保就绪的结果；一切正常时两项都是 false（什么都没写）。 */
export interface NativeHostEnsureResult extends NativeHostPaths {
  manifestWritten: boolean;
  binaryCopied: boolean;
}

/** NativeHostManager 的选项；onStatus 接到外部浏览器服务的状态推送。 */
export interface NativeHostManagerOptions extends NativeHostOperationOptions {
  onStatus?: (status: ExternalNativeHostStatus) => void;
}

/** 开发版缺宿主程序时给开发者看的构建命令：只写进日志，界面上不提（用户手里没有仓库）。 */
const HOST_BUILD_COMMAND = "pnpm build:browser-host";

/** 早期开发版留下的探针宿主名；启动时只按这一个名字的固定路径清理。 */
export const LEGACY_PROBE_HOST_NAME = "tech.ft.ftai.browser.probe4a";

function displayName(channel: BrowserChannel): string {
  return channel === "dev" ? "FtAi for Chrome Dev" : "FtAi for Chrome";
}

/** FtAi 各宿主程序的父目录；正式宿主与旧探针的程序目录都在它下面。 */
function ftaiHostsDirectory(homeDirectory: string | undefined, platform: NodeJS.Platform = "darwin"): string {
  if (platform === "win32") {
    if (homeDirectory) {
      return join(homeDirectory, "AppData", "Local", "FtAi", "NativeMessagingHosts");
    }
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    return join(localAppData, "FtAi", "NativeMessagingHosts");
  }
  return join(homeDirectory ?? homedir(), "Library", "Application Support", "FtAi", "NativeMessagingHosts");
}

/** Windows 注册表里本档位 Native Messaging Host 的键路径。 */
export function windowsNativeHostRegistryKey(hostName: string): string {
  return `${WINDOWS_NATIVE_HOST_REG_ROOT}\\${hostName}`;
}

export function resolveNativeHostPaths(options: {
  channel: BrowserChannel;
  homeDirectory?: string;
  chromeDirectory?: string;
  platform?: NodeJS.Platform;
}): NativeHostPaths {
  // 省略 platform 时保持 macOS 默认以兼容既有单测；运行时调用方（ensureNativeHost）总是显式传入当前平台。
  const platform = options.platform ?? "darwin";
  const homeDirectory = options.homeDirectory ?? homedir();
  // 档位数据随主进程一起打包；不能在运行时按 import.meta.url 查找源码旁的 JSON。
  const config = channels[options.channel];
  const name = displayName(options.channel);
  const hostsRoot = ftaiHostsDirectory(options.homeDirectory, platform);
  const hostDir = join(hostsRoot, config.nativeHostName);
  const hostPath = join(hostDir, platform === "win32" ? `${name}.exe` : name);
  const chromeDirectory = options.chromeDirectory
    ?? (platform === "win32" ? hostDir : join(homeDirectory, ...CHROME_MANIFEST_DIRECTORY));
  return {
    channel: options.channel,
    hostPath,
    manifestPath: join(chromeDirectory, `${config.nativeHostName}.json`),
    hostName: config.nativeHostName,
    displayName: name,
    extensionId: config.extensionId,
  };
}

async function sha256(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function atomicCopy(source: string, target: string, platform: NodeJS.Platform): Promise<void> {
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await copyFile(source, temporary);
    if (platform !== "win32") {
      await chmod(temporary, 0o755);
    }
    try {
      await rename(temporary, target);
    } catch (error) {
      // Windows 无法直接覆盖正在运行的可执行文件：先把旧文件挪到 .old，再将新文件原子重命名到位。
      const code = (error as NodeJS.ErrnoException)?.code;
      if (platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
        const displaced = `${target}.old`;
        await rm(displaced, { force: true }).catch(() => {});
        await rename(target, displaced).catch(() => {});
        await rename(temporary, target);
      } else {
        throw error;
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

async function atomicWrite(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temporary, value, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function sourceOrThrow(sourceBinary: string, platform: NodeJS.Platform): Promise<string> {
  try {
    await access(sourceBinary, platform === "win32" ? constants.F_OK : constants.X_OK);
    const metadata = await stat(sourceBinary);
    if (!metadata.isFile()) throw new Error("not_a_file");
    return resolve(sourceBinary);
  } catch (error) {
    throw new NativeHostInstallError("host_binary_missing", error instanceof Error ? error.message : undefined);
  }
}

function manifestFor(paths: NativeHostPaths): Record<string, unknown> {
  return {
    name: paths.hostName,
    description: "FtAi browser native messaging host",
    path: paths.hostPath,
    type: "stdio",
    allowed_origins: [`chrome-extension://${paths.extensionId}/`],
  };
}

/**
 * 清单与应写入的内容整份深比较：五项里任何一项不同、多出别的字段、不是合法 JSON、文件不在，都算不一致。
 * 键的顺序不影响结果；比较的是解析后的内容，不是原始文本。
 */
async function isManifestCurrent(path: string, expected: Record<string, unknown>): Promise<boolean> {
  try {
    return isDeepStrictEqual(JSON.parse(await readFile(path, "utf8")), expected);
  } catch {
    return false;
  }
}

/**
 * 副本要同时满足：是普通文件、内容与源程序一致、当前用户能执行。
 * 只比内容不够：被外部改成不可执行的副本哈希照样一致，Chrome 却拉不起它。
 */
async function isBinaryCurrent(sourceBinary: string, hostPath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    if (!(await stat(hostPath)).isFile()) return false;
    const executable = platform === "win32" ? true : await isExecutable(hostPath);
    return await sha256(sourceBinary) === await sha256(hostPath) && executable;
  } catch {
    return false;
  }
}

/** 按当前用户实际能否执行来判断，而不是只看权限位，这样 ACL 等额外限制也算在内。 */
async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 确保本档位宿主就绪——缺了装上，坏了修好，一切正常什么都不写（文件修改时间不变）。
 * 清单与程序分开判断、分开修：只有清单坏了就只重写清单，只有程序坏了就只重新复制程序；
 * Windows 端额外核对 HKCU 注册表项是否指向当前清单路径。
 * 每个档位只碰自己的清单和程序，两档各装各的。
 */
export async function ensureNativeHost(options: NativeHostOperationOptions): Promise<NativeHostEnsureResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "win32") throw new NativeHostInstallError("unsupported_platform");
  const paths = resolveNativeHostPaths({ ...options, platform });
  const defaultBinaryName = platform === "win32" ? "ftai-browser-host.exe" : "ftai-browser-host";
  // 源程序是判断副本对不对的基准：缺了就报 host_binary_missing（开发版界面给出构建命令），
  // 已装的副本即使还能用也不删，补上构建后「重试」即可。
  const sourceBinary = await sourceOrThrow(
    options.sourceBinary ?? join(process.cwd(), "binaries", defaultBinaryName),
    platform,
  );
  const expected = manifestFor(paths);
  const registry = options.registry ?? windowsRegistry;
  const regKey = windowsNativeHostRegistryKey(paths.hostName);
  const [binaryCurrent, manifestCurrent, registryCurrent] = await Promise.all([
    isBinaryCurrent(sourceBinary, paths.hostPath, platform),
    isManifestCurrent(paths.manifestPath, expected),
    platform === "win32"
      ? registry.getValue(regKey).then((value) => value === paths.manifestPath).catch(() => false)
      : Promise.resolve(true),
  ]);
  if (binaryCurrent && manifestCurrent && registryCurrent) {
    return { ...paths, manifestWritten: false, binaryCopied: false };
  }
  try {
    // 先程序后清单再注册表：清单一注册 Chrome 就可能按它拉起程序。两者都是临时文件 + rename 的原子替换，
    // 失败时不会留下半份清单或半截程序。
    if (!binaryCurrent) await atomicCopy(sourceBinary, paths.hostPath, platform);
    if (!manifestCurrent) await atomicWrite(paths.manifestPath, `${JSON.stringify(expected, null, 2)}\n`);
    if (platform === "win32" && !registryCurrent) {
      await registry.setValue(regKey, paths.manifestPath);
    }
  } catch (error) {
    throw new NativeHostInstallError("host_install_failed", error instanceof Error ? error.message : undefined);
  }
  // 顺带清理早期开发脚本留下的旧副本，避免用户继续看到旧名称；只在本来就要写入时做，保证「正常时什么都不写」。
  // 它删不掉不影响宿主能否使用，所以不算安装失败。
  const legacyPath = join(dirname(paths.hostPath), defaultBinaryName);
  if (legacyPath !== paths.hostPath) await rm(legacyPath, { force: true }).catch(() => {});
  return { ...paths, manifestWritten: !manifestCurrent || !registryCurrent, binaryCopied: !binaryCurrent };
}

/**
 * 删掉早期开发版留下的探针——Chrome 宿主目录下的 `tech.ft.ftai.browser.probe4a.json`（Windows 为对应 HKCU 注册表键），
 * 以及 FtAi 宿主程序目录下的同名目录。只认这一个名字、按这两条固定路径删，不用通配：
 * 同一个目录里还有 FtAi 另一档位、Codex、Claude 的清单，通配容易误删。
 * 也不按探针清单里的 path 字段去删：那是可被改写的数据，可能指向任何地方（包括正式宿主程序）。
 * 探针不在时什么都不做。
 */
export async function removeLegacyProbeHost(options: {
  homeDirectory?: string;
  chromeDirectory?: string;
  platform?: NodeJS.Platform;
  registry?: WindowsRegistry;
}): Promise<void> {
  const platform = options.platform ?? "darwin";
  const homeDirectory = options.homeDirectory ?? homedir();
  const hostsRoot = ftaiHostsDirectory(options.homeDirectory, platform);
  if (platform === "win32") {
    const registry = options.registry ?? windowsRegistry;
    await registry.deleteKey(windowsNativeHostRegistryKey(LEGACY_PROBE_HOST_NAME));
    if (options.chromeDirectory) {
      await rm(join(options.chromeDirectory, `${LEGACY_PROBE_HOST_NAME}.json`), { force: true });
    }
    await rm(join(hostsRoot, LEGACY_PROBE_HOST_NAME), { recursive: true, force: true });
    return;
  }
  const chromeDirectory = options.chromeDirectory ?? join(homeDirectory, ...CHROME_MANIFEST_DIRECTORY);
  await rm(join(chromeDirectory, `${LEGACY_PROBE_HOST_NAME}.json`), { force: true });
  await rm(join(hostsRoot, LEGACY_PROBE_HOST_NAME), { recursive: true, force: true });
}

/**
 * 主进程持有的宿主安装器。Chrome 扩展开放时的准备与设置页「重试」都只走 ensure 这一个入口。
 * 只在 macOS、由 ExternalBrowserFeature 第一次开放时创建，之后一直是这一个（见 ./feature.ts）。
 */
export class NativeHostManager {
  /** 进行中的那一次；跑完清空，下一次调用重新检查。 */
  private running?: Promise<ExternalNativeHostStatus>;

  constructor(private readonly options: NativeHostManagerOptions) {}

  /**
   * 确保就绪，不抛错：结果以宿主状态交回，并经 onStatus 推给设置页（先「正在装」，再「已就绪」或「失败 + 错误码」）。
   * 同一时间只跑一次：启动时的检查还没结束、用户又点了「重试」或连点时，复用进行中的那次——
   * 两次并发写同一份清单和副本，临时文件与 rename 会互相踩，状态推送也会乱序。
   */
  ensure(): Promise<ExternalNativeHostStatus> {
    return this.running ??= this.run().finally(() => { this.running = undefined; });
  }

  /** 清理旧探针，与 ensure 用同一组目录。 */
  removeLegacyProbe(): Promise<void> {
    return removeLegacyProbeHost(this.options);
  }

  private async run(): Promise<ExternalNativeHostStatus> {
    this.options.onStatus?.({ state: "installing" });
    let status: ExternalNativeHostStatus;
    try {
      const result = await ensureNativeHost(this.options);
      if (result.manifestWritten || result.binaryCopied) {
        console.info("[ExternalBrowser] host_ensured", { manifestWritten: result.manifestWritten, binaryCopied: result.binaryCopied });
      }
      status = { state: "ready" };
    } catch (error) {
      // 界面只区分「缺宿主程序」与「写入失败」。unsupported_platform 走不到这里：非 macOS 不创建安装器。
      const code = error instanceof NativeHostInstallError && error.code === "host_binary_missing" ? "host_binary_missing" : "host_install_failed";
      // 失败只写日志、不弹窗：设置页那一行会显示原因与「重试」。缺程序时日志里带上构建命令，给开发者看
      console.warn("[ExternalBrowser] host_ensure_failed", {
        code,
        cause: error instanceof Error ? error.cause ?? error.message : String(error),
        ...(code === "host_binary_missing" ? { buildCommand: HOST_BUILD_COMMAND } : {}),
      });
      status = { state: "failed", code };
    }
    this.options.onStatus?.(status);
    return status;
  }
}
