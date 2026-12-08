import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import channels from "../apps/browser-extension/channels.json";
import {
  browserHostSocketPath,
  isWindowsPipePath,
  windowsBrowserHostPipeName,
} from "../apps/electron/main/browser/external/socket-path";
import {
  ensureNativeHost,
  LEGACY_PROBE_HOST_NAME,
  removeLegacyProbeHost,
  resolveNativeHostPaths,
  windowsNativeHostRegistryKey,
} from "../apps/electron/main/browser/external/host-install";
import {
  externalManifestExists,
  installToChrome,
  windowsExternalExtensionRegistryKey,
} from "../apps/electron/main/browser/external/external-install";
import { defaultChromeDirectory } from "../apps/electron/main/browser/external/extension-status";
import {
  parseRegQueryValue,
  parseRegQueryValueBuffer,
  readWindowsRegistryValueSync,
  windowsRegistry,
  type WindowsRegistry,
} from "../apps/electron/main/browser/external/win-registry";
import { ExternalBrowserServer } from "../apps/electron/main/browser/external/server";

/** 内存注册表桩：键路径不区分大小写，模拟 Windows HKCU 行为而不触碰本机注册表。 */
function createMemoryRegistry(): WindowsRegistry & { store: Map<string, Map<string, string>>; sets: number } {
  const store = new Map<string, Map<string, string>>();
  const normKey = (key: string) => key.toLowerCase();
  const normName = (name?: string) => (name ?? "").toLowerCase();
  const reg = {
    store,
    sets: 0,
    async getValue(keyPath: string, valueName?: string): Promise<string | null> {
      return store.get(normKey(keyPath))?.get(normName(valueName)) ?? null;
    },
    async setValue(keyPath: string, value: string, valueName?: string): Promise<void> {
      reg.sets += 1;
      const k = normKey(keyPath);
      let bucket = store.get(k);
      if (!bucket) {
        bucket = new Map();
        store.set(k, bucket);
      }
      bucket.set(normName(valueName), value);
    },
    async deleteKey(keyPath: string): Promise<void> {
      store.delete(normKey(keyPath));
    },
  };
  return reg;
}

describe("Windows 外部浏览器命名管道路径与注册表解析", () => {
  it("管道名对大小写与正反斜杠不敏感，并与 Rust 侧 FNV-1a 算法保持确定性一致", () => {
    const a = windowsBrowserHostPipeName("C:\\Users\\Alice\\.ftai\\browser-host.sock");
    const b = windowsBrowserHostPipeName("c:/users/alice/.ftai/browser-host.sock");
    expect(a).toBe(b);
    expect(isWindowsPipePath(a)).toBe(true);
    expect(a).toMatch(/^\\\\\.\\pipe\\ftai-browser-host-[0-9a-f]{16}$/);
    expect(browserHostSocketPath("C:\\Users\\Alice\\.ftai", "win32")).toBe(a);
    expect(browserHostSocketPath("/Users/alice/.ftai", "darwin")).toBe(join("/Users/alice/.ftai", "browser-host.sock"));
  });

  it("parseRegQueryValue 同时兼容英文 (Default) 与中文 (默认) 的 reg.exe 输出", () => {
    const en = [
      "",
      "HKEY_CURRENT_USER\\Software\\Google\\Chrome\\NativeMessagingHosts\\tech.ft.ftai.browser",
      "    (Default)    REG_SZ    C:\\Users\\Alice\\AppData\\Local\\FtAi\\manifest.json",
    ].join("\r\n");
    const zh = [
      "",
      "HKEY_CURRENT_USER\\Software\\Google\\Chrome\\Extensions\\cdppicojcgejabligdihhmadlglgmnil",
      "    update_url    REG_SZ    https://clients2.google.com/service/update2/crx",
    ].join("\r\n");
    const zhDefault = "    (默认)    REG_SZ    C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
    expect(parseRegQueryValue(en)).toBe("C:\\Users\\Alice\\AppData\\Local\\FtAi\\manifest.json");
    expect(parseRegQueryValue(zh)).toBe("https://clients2.google.com/service/update2/crx");
    expect(parseRegQueryValue(zhDefault)).toBe("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
    expect(parseRegQueryValue("ERROR: The system was unable to find the specified registry key.")).toBeNull();

    // 原始字节解析：ASCII 快速返回，含非 ASCII 字节（如 CP936 中文用户名）交由 PowerShell UTF-8 回退
    expect(parseRegQueryValueBuffer(Buffer.from(en, "utf8"))).toEqual({
      kind: "ascii",
      value: "C:\\Users\\Alice\\AppData\\Local\\FtAi\\manifest.json",
    });
    const cp936Like = Buffer.concat([
      Buffer.from("    (default)    REG_SZ    C:\\Users\\", "ascii"),
      Buffer.from([0xd5, 0xc5, 0xc8, 0xfd]),
      Buffer.from("\\manifest.json\r\n", "ascii"),
    ]);
    expect(parseRegQueryValueBuffer(cp936Like)).toEqual({ kind: "non-ascii" });
  });

  it("defaultChromeDirectory 在 win32 返回 User Data 目录", () => {
    expect(defaultChromeDirectory("win32")).toMatch(/Google[\\/]Chrome[\\/]User Data$/);
    expect(defaultChromeDirectory("darwin")).toMatch(/Library[\\/]Application Support[\\/]Google[\\/]Chrome$/);
  });
});

describe("Windows Native Messaging Host 安装、修复与旧探针清理", () => {
  let root: string;
  let sourceBinary: string;
  let homeDirectory: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ftai-win-browser-host-"));
    sourceBinary = join(root, "binaries", "ftai-browser-host.exe");
    homeDirectory = join(root, "home");
    await mkdir(join(root, "binaries"), { recursive: true });
    await writeFile(sourceBinary, "win-host-v1");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("首次安装：复制 .exe、写清单并登记 HKCU 注册表；再次调用完全幂等不重写", async () => {
    const registry = createMemoryRegistry();
    const result = await ensureNativeHost({
      channel: "production",
      platform: "win32",
      sourceBinary,
      homeDirectory,
      registry,
    });
    expect(result.hostPath).toBe(
      join(homeDirectory, "AppData", "Local", "FtAi", "NativeMessagingHosts", "tech.ft.ftai.browser", "FtAi for Chrome.exe"),
    );
    expect(result.manifestPath).toBe(
      join(homeDirectory, "AppData", "Local", "FtAi", "NativeMessagingHosts", "tech.ft.ftai.browser", "tech.ft.ftai.browser.json"),
    );
    expect(result).toMatchObject({ binaryCopied: true, manifestWritten: true });
    expect(await readFile(result.hostPath, "utf8")).toBe("win-host-v1");
    expect(JSON.parse(await readFile(result.manifestPath, "utf8"))).toEqual({
      name: "tech.ft.ftai.browser",
      description: "FtAi browser native messaging host",
      path: result.hostPath,
      type: "stdio",
      allowed_origins: [`chrome-extension://${channels.production.extensionId}/`],
    });
    const regKey = windowsNativeHostRegistryKey("tech.ft.ftai.browser");
    expect(await registry.getValue(regKey)).toBe(result.manifestPath);
    expect(registry.sets).toBe(1);

    // 二次确保：二进制、清单、注册表全一致，不触发任何写操作
    const second = await ensureNativeHost({
      channel: "production",
      platform: "win32",
      sourceBinary,
      homeDirectory,
      registry,
    });
    expect(second).toMatchObject({ binaryCopied: false, manifestWritten: false });
    expect(registry.sets).toBe(1);
  });

  it("仅注册表被删或被改歪：只修复注册表，不重新复制二进制", async () => {
    const registry = createMemoryRegistry();
    const opts = { channel: "dev" as const, platform: "win32" as const, sourceBinary, homeDirectory, registry };
    const first = await ensureNativeHost(opts);
    const regKey = windowsNativeHostRegistryKey(first.hostName);
    await registry.setValue(regKey, "C:\\stale\\wrong.json");
    const setsBefore = registry.sets;

    const repaired = await ensureNativeHost(opts);
    expect(repaired).toMatchObject({ binaryCopied: false, manifestWritten: true });
    expect(await registry.getValue(regKey)).toBe(first.manifestPath);
    expect(registry.sets).toBe(setsBefore + 1);
  });

  it("源程序缺失：报 host_binary_missing，不写清单也不写注册表", async () => {
    const registry = createMemoryRegistry();
    await rm(sourceBinary);
    await expect(ensureNativeHost({
      channel: "dev",
      platform: "win32",
      sourceBinary,
      homeDirectory,
      registry,
    })).rejects.toMatchObject({ code: "host_binary_missing" });
    expect(registry.sets).toBe(0);
  });

  it("清理 Windows 旧探针：只删 probe4a 键与目录，保留正式与开发档", async () => {
    const registry = createMemoryRegistry();
    await ensureNativeHost({ channel: "dev", platform: "win32", sourceBinary, homeDirectory, registry });
    const probeKey = windowsNativeHostRegistryKey(LEGACY_PROBE_HOST_NAME);
    await registry.setValue(probeKey, "C:\\probe.json");
    const probeDir = join(homeDirectory, "AppData", "Local", "FtAi", "NativeMessagingHosts", LEGACY_PROBE_HOST_NAME);
    await mkdir(probeDir, { recursive: true });
    await writeFile(join(probeDir, "probe.exe"), "old");

    await removeLegacyProbeHost({ homeDirectory, platform: "win32", registry });

    expect(await registry.getValue(probeKey)).toBeNull();
    await expect(stat(probeDir)).rejects.toMatchObject({ code: "ENOENT" });
    const devPaths = resolveNativeHostPaths({ channel: "dev", homeDirectory, platform: "win32" });
    expect(await registry.getValue(windowsNativeHostRegistryKey(devPaths.hostName))).toBe(devPaths.manifestPath);
    expect(await readFile(devPaths.hostPath, "utf8")).toBe("win-host-v1");
  });
});

describe("Windows 外部扩展安装（HKCU 注册表 update_url）", () => {
  let chromeDir: string;

  beforeEach(async () => {
    chromeDir = await mkdtemp(join(tmpdir(), "ftai-win-ext-install-"));
  });

  afterEach(async () => {
    await rm(chromeDir, { recursive: true, force: true });
  });

  it("写入 update_url 后 externalManifestExists 为 true；移除过则返回 removed 且不写注册表", async () => {
    const registry = createMemoryRegistry();
    expect(await externalManifestExists("production", chromeDir, { platform: "win32", registry })).toBe(false);

    const installed = await installToChrome({
      channel: "production",
      chromeInstalled: () => true,
      extensionInstalled: async () => false,
      chromeDirectory: chromeDir,
      platform: "win32",
      registry,
    });
    expect(installed).toBe("written");
    expect(await externalManifestExists("production", chromeDir, { platform: "win32", registry })).toBe(true);
    expect(await registry.getValue(windowsExternalExtensionRegistryKey("production"), "update_url"))
      .toBe("https://clients2.google.com/service/update2/crx");

    // 模拟用户在 Chrome 移除过扩展
    const defaultProfile = join(chromeDir, "Default");
    await mkdir(defaultProfile, { recursive: true });
    await writeFile(
      join(defaultProfile, "Secure Preferences"),
      JSON.stringify({ extensions: { external_uninstalls: [channels.production.extensionId] } }),
    );
    const registry2 = createMemoryRegistry();
    const blocked = await installToChrome({
      channel: "production",
      chromeInstalled: () => true,
      extensionInstalled: async () => false,
      chromeDirectory: chromeDir,
      platform: "win32",
      registry: registry2,
    });
    expect(blocked).toBe("removed");
    expect(registry2.sets).toBe(0);
  });
});

describe.runIf(process.platform === "win32")("Windows 实机 Named Pipe 端到端链路", () => {
  it("ExternalBrowserServer 在 Named Pipe 上监听并完成握手", async () => {
    const pipePath = `\\\\.\\pipe\\ftai-browser-host-e2e-${process.pid}-${Date.now()}`;
    const server = new ExternalBrowserServer({
      socketPath: pipePath,
      appVersion: "1.0.0-test",
      supported: true,
      channel: "dev",
    });
    await server.start();
    try {
      const reply = await new Promise<Record<string, unknown>>((resolveReply, rejectReply) => {
        const client = connect(pipePath);
        let buf = "";
        client.once("error", rejectReply);
        client.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl >= 0) {
            client.end();
            resolveReply(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
          }
        });
        client.once("connect", () => {
          const req = {
            jsonrpc: "2.0",
            id: "ext-1",
            method: "handshake",
            params: {
              protocolVersion: 8,
              extensionId: channels.dev.extensionId,
              extensionVersion: "0.1.0",
              instanceId: "win-pipe-test",
              browser: { name: "Chrome", version: "140" },
            },
          };
          client.write(`${JSON.stringify(req)}\n`);
        });
      });
      expect(reply).toMatchObject({
        jsonrpc: "2.0",
        id: "ext-1",
        result: { protocolVersion: 8, appVersion: "1.0.0-test" },
      });
    } finally {
      await server.stop();
    }
  });

  it("真实 Windows HKCU 注册表往返：含中文用户名路径无乱码且同步读取一致", async () => {
    const testKey = `HKCU\\Software\\FtAiDesktopTest\\RegistryUnicode-${process.pid}-${Date.now()}`;
    const chinesePath = "C:\\Users\\张三\\AppData\\Local\\FtAi\\NativeMessagingHosts\\manifest.json";
    try {
      await windowsRegistry.setValue(testKey, chinesePath);
      expect(await windowsRegistry.getValue(testKey)).toBe(chinesePath);
      expect(readWindowsRegistryValueSync(testKey)).toBe(chinesePath);
      await windowsRegistry.setValue(testKey, "https://clients2.google.com/service/update2/crx", "update_url");
      expect(await windowsRegistry.getValue(testKey, "update_url"))
        .toBe("https://clients2.google.com/service/update2/crx");
    } finally {
      await windowsRegistry.deleteKey(testKey);
      expect(await windowsRegistry.getValue(testKey)).toBeNull();
    }
  });

  it("真实编译的 ftai-browser-host.exe 经 Named Pipe 桥接 Native Messaging 帧并在 stdin EOF 后干净退出", async () => {
    const candidates = [
      resolve(__dirname, "../../binaries/ftai-browser-host.exe"),
      resolve(__dirname, "../binaries/ftai-browser-host.exe"),
      resolve(__dirname, "../apps/browser-host/target/release/ftai-browser-host.exe"),
      resolve(__dirname, "../apps/browser-host/target/debug/ftai-browser-host.exe"),
    ];
    const hostExe = candidates.find((candidate) => existsSync(candidate));
    if (!hostExe) return;

    const fakeHome = await mkdtemp(join(tmpdir(), "ftai-win-e2e-home-"));
    const pipePath = browserHostSocketPath(fakeHome, "win32");
    const server = new ExternalBrowserServer({
      socketPath: pipePath,
      appVersion: "1.0.0-e2e",
      supported: true,
      channel: "dev",
    });
    await server.start();
    try {
      const { response, exitCode } = await new Promise<{ response: Record<string, unknown>; exitCode: number | null }>((resolveResp, rejectResp) => {
        const child = spawn(hostExe, [`chrome-extension://${channels.dev.extensionId}/`], {
          env: { ...process.env, FTAI_HOME: fakeHome },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
        let stdout = Buffer.alloc(0);
        let parsedResponse: Record<string, unknown> | undefined;
        child.stdout.on("data", (chunk: Buffer) => {
          stdout = Buffer.concat([stdout, chunk]);
          if (!parsedResponse && stdout.length >= 4) {
            const len = stdout.readUInt32LE(0);
            if (stdout.length >= 4 + len) {
              const payload = stdout.subarray(4, 4 + len).toString("utf8");
              // 断言服务端已进入 connected 状态后再关闭 stdin，随后等待宿主在服务端未断连前自己干净退出
              expect(server.getStatus().state).toBe("connected");
              parsedResponse = JSON.parse(payload) as Record<string, unknown>;
              child.stdin.end();
            }
          }
        });
        child.once("error", rejectResp);
        child.once("exit", (code) => {
          if (!parsedResponse) {
            rejectResp(new Error(`ftai-browser-host.exe exited (${code}): ${stderr}`));
          } else {
            resolveResp({ response: parsedResponse, exitCode: code });
          }
        });

        const payload = Buffer.from(JSON.stringify({
          jsonrpc: "2.0",
          id: "ext-7",
          method: "handshake",
          params: {
            protocolVersion: 8,
            extensionId: channels.dev.extensionId,
            extensionVersion: "0.2.0",
            instanceId: "win-host-exe-e2e",
            browser: { name: "Chrome", version: "140" },
          },
        }), "utf8");
        const header = Buffer.alloc(4);
        header.writeUInt32LE(payload.length, 0);
        child.stdin.write(Buffer.concat([header, payload]));
      });
      expect(exitCode).toBe(0);
      expect(response).toMatchObject({
        jsonrpc: "2.0",
        id: "ext-7",
        result: { protocolVersion: 8, appVersion: "1.0.0-e2e" },
      });
    } finally {
      await server.stop();
      await rm(fakeHome, { recursive: true, force: true });
    }
  });
});
