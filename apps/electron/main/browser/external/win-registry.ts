import { execFile, execFileSync } from "node:child_process";

/**
 * Windows 注册表读写最小接口（面向 Chrome Native Messaging Host 与 External Extensions）。
 * 通过可选依赖注入，单元测试可以在不污染真实 HKCU 注册表的情况下覆盖全部读写与修复路径。
 */
export interface WindowsRegistry {
  /** 读取 REG_SZ 值；`valueName` 省略时读键的 `(Default)` 值；键或值不存在时返回 null。 */
  getValue(keyPath: string, valueName?: string): Promise<string | null>;
  /** 写入 REG_SZ 值；`valueName` 省略时写键的 `(Default)` 值。 */
  setValue(keyPath: string, value: string, valueName?: string): Promise<void>;
  /** 递归删除键（键不存在时视为成功）。 */
  deleteKey(keyPath: string): Promise<void>;
}

const REG_VALUE_MARKERS = [Buffer.from("REG_EXPAND_SZ"), Buffer.from("REG_SZ")] as const;
const POWERSHELL_GET_VALUE_SCRIPT = [
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$v = [Microsoft.Win32.Registry]::GetValue($env:FTAI_REG_KEY, $env:FTAI_REG_NAME, $null)",
  'if ($null -eq $v) { [Console]::Out.Write("null") } else { [Console]::Out.Write((ConvertTo-Json -Compress ([string]$v))) }',
].join("; ");

function normalizeRegistryKeyForDotNet(keyPath: string): string {
  if (/^HKCU\\/i.test(keyPath)) return `HKEY_CURRENT_USER\\${keyPath.slice(5)}`;
  if (/^HKLM\\/i.test(keyPath)) return `HKEY_LOCAL_MACHINE\\${keyPath.slice(5)}`;
  return keyPath;
}

function runRegBuffer(args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile("reg.exe", args, { windowsHide: true, encoding: "buffer" }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout), "utf8"));
    });
  });
}

function parsePowerShellJsonValue(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed || trimmed === "null") return null;
  const parsed: unknown = JSON.parse(trimmed);
  return typeof parsed === "string" ? parsed : null;
}

function readRegistryValueViaPowerShell(keyPath: string, valueName?: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", POWERSHELL_GET_VALUE_SCRIPT],
      {
        windowsHide: true,
        encoding: "utf8",
        timeout: 3000,
        env: {
          ...process.env,
          FTAI_REG_KEY: normalizeRegistryKeyForDotNet(keyPath),
          FTAI_REG_NAME: valueName ?? "",
        },
      },
      (error, stdout) => {
        if (error) return resolve(null);
        try {
          resolve(parsePowerShellJsonValue(String(stdout)));
        } catch {
          resolve(null);
        }
      },
    );
  });
}

function readRegistryValueViaPowerShellSync(keyPath: string, valueName?: string): string | null {
  try {
    const stdout = execFileSync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", POWERSHELL_GET_VALUE_SCRIPT],
      {
        windowsHide: true,
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
        env: {
          ...process.env,
          FTAI_REG_KEY: normalizeRegistryKeyForDotNet(keyPath),
          FTAI_REG_NAME: valueName ?? "",
        },
      },
    );
    return parsePowerShellJsonValue(stdout);
  } catch {
    return null;
  }
}

/**
 * 解析 `reg.exe query` 原始字节输出：
 * - `reg.exe` 在中文 Windows（CP936）下按系统 OEM 代码页编码管道输出，直接按 UTF-8 解码会把中文用户名路径毁成 `\uFFFD`；
 * - 值部分全为 ASCII 时直接走快速路径返回，含任何非 ASCII 字节时交由 PowerShell UTF-8 无损读取。
 */
export function parseRegQueryValueBuffer(
  stdout: Buffer,
): { kind: "ascii"; value: string } | { kind: "non-ascii" } | { kind: "missing" } {
  let start = 0;
  while (start < stdout.length) {
    let end = stdout.indexOf(0x0a, start);
    if (end < 0) end = stdout.length;
    const lineEnd = end > start && stdout[end - 1] === 0x0d ? end - 1 : end;
    const line = stdout.subarray(start, lineEnd);
    start = end + 1;

    for (const marker of REG_VALUE_MARKERS) {
      const idx = line.indexOf(marker);
      if (idx < 0) continue;
      // 要求类型标记前后为空白分隔，避免命中键名子串
      const beforeOk = idx === 0 || line[idx - 1] === 0x20 || line[idx - 1] === 0x09;
      const afterIdx = idx + marker.length;
      const afterOk = afterIdx < line.length && (line[afterIdx] === 0x20 || line[afterIdx] === 0x09);
      if (!beforeOk || !afterOk) continue;

      let valueStart = afterIdx;
      while (valueStart < line.length && (line[valueStart] === 0x20 || line[valueStart] === 0x09)) valueStart++;
      let valueEnd = line.length;
      while (valueEnd > valueStart && (line[valueEnd - 1] === 0x20 || line[valueEnd - 1] === 0x09)) valueEnd--;
      const valueBytes = line.subarray(valueStart, valueEnd);
      for (const byte of valueBytes) {
        if (byte >= 0x80) return { kind: "non-ascii" };
      }
      return { kind: "ascii", value: valueBytes.toString("ascii") };
    }
  }
  return { kind: "missing" };
}

/** 从 `reg.exe query` 输出中提取 REG_SZ / REG_EXPAND_SZ 的字符串值（兼容中英文系统本地化的 `(Default)`/`(默认)`）。 */
export function parseRegQueryValue(stdout: string): string | null {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = rawLine.match(/\bREG_(?:EXPAND_)?SZ\s+(.*)$/);
    if (match) return match[1]!.trim();
  }
  return null;
}

/** 同步读取 Windows 注册表字符串值（ASCII 走 `reg.exe` 快速路径，非 ASCII 自动走 PowerShell UTF-8 无损路径）。 */
export function readWindowsRegistryValueSync(keyPath: string, valueName?: string): string | null {
  const args = valueName ? ["query", keyPath, "/v", valueName] : ["query", keyPath, "/ve"];
  try {
    const stdout = execFileSync("reg.exe", args, {
      windowsHide: true,
      encoding: "buffer",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = parseRegQueryValueBuffer(stdout);
    if (parsed.kind === "ascii") return parsed.value;
    if (parsed.kind === "non-ascii") return readRegistryValueViaPowerShellSync(keyPath, valueName);
    return null;
  } catch {
    return null;
  }
}

/** 默认的 Windows 注册表实现：经系统 `reg.exe` 读写 `HKCU`，非 ASCII 值自动切换 PowerShell UTF-8 无损读取。 */
export const windowsRegistry: WindowsRegistry = {
  async getValue(keyPath: string, valueName?: string): Promise<string | null> {
    const args = valueName ? ["query", keyPath, "/v", valueName] : ["query", keyPath, "/ve"];
    try {
      const stdout = await runRegBuffer(args);
      const parsed = parseRegQueryValueBuffer(stdout);
      if (parsed.kind === "ascii") return parsed.value;
      if (parsed.kind === "non-ascii") return await readRegistryValueViaPowerShell(keyPath, valueName);
      return null;
    } catch {
      return null;
    }
  },
  async setValue(keyPath: string, value: string, valueName?: string): Promise<void> {
    // reg.exe 经 CreateProcessW 接收 UTF-16 命令行参数，可直接无损写入含中文在内的任意路径。
    const args = valueName
      ? ["add", keyPath, "/v", valueName, "/t", "REG_SZ", "/d", value, "/f"]
      : ["add", keyPath, "/ve", "/t", "REG_SZ", "/d", value, "/f"];
    await runRegBuffer(args);
  },
  async deleteKey(keyPath: string): Promise<void> {
    try {
      await runRegBuffer(["delete", keyPath, "/f"]);
    } catch {
      // 键不存在时 reg delete 返回退出码 1，清理流程按幂等忽略。
    }
  },
};
