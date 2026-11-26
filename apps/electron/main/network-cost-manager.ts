import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { NetworkCostStatus } from "@shared/ipc/updater";

const execFileAsync = promisify(execFile);

/**
 * 跨平台按量计费网络与热点检测管理器：
 * - macOS: 读取 Network.framework 的 NWPath (isExpensive 和 isConstrained)
 * - Windows: 读取 INetworkCostManager / WinRT ConnectionCost (GetCost)
 */
export class NetworkCostManager {
  private cachedStatus: NetworkCostStatus | null = null;
  private lastCheckedTime = 0;
  private cacheTtlMs: number;

  constructor(options?: { cacheTtlMs?: number }) {
    this.cacheTtlMs = options?.cacheTtlMs ?? 5000;
  }

  /**
   * 获取当前网络计费/热点状态（带短期缓存防抖）
   */
  public async getNetworkCostStatus(forceRefresh = false): Promise<NetworkCostStatus> {
    const now = Date.now();
    if (!forceRefresh && this.cachedStatus && now - this.lastCheckedTime < this.cacheTtlMs) {
      return this.cachedStatus;
    }

    let status: NetworkCostStatus;
    const platform = process.platform;

    if (platform === "darwin") {
      status = await this.detectMacOsCost();
    } else if (platform === "win32") {
      status = await this.detectWindowsCost();
    } else {
      status = {
        isMetered: false,
        source: "unsupported",
      };
    }

    this.cachedStatus = status;
    this.lastCheckedTime = now;
    return status;
  }

  /**
   * macOS 平台：通过 Swift 执行 Network.framework NWPathMonitor
   * 读取 NWPath 的 isExpensive 与 isConstrained 属性
   */
  public async detectMacOsCost(): Promise<NetworkCostStatus> {
    const swiftCode = `
import Network
import Foundation

let monitor = NWPathMonitor()
let sema = DispatchSemaphore(value: 0)
var isExpensive = false
var isConstrained = false

monitor.pathUpdateHandler = { path in
    isExpensive = path.isExpensive
    isConstrained = path.isConstrained
    sema.signal()
}

let queue = DispatchQueue(label: "NetworkCostCheck")
monitor.start(queue: queue)
_ = sema.wait(timeout: .now() + 1.0)
monitor.cancel()

print("{\\"isExpensive\\":\\(isExpensive),\\"isConstrained\\":\\(isConstrained)}")
`;

    try {
      const { stdout } = await execFileAsync("swift", ["-e", swiftCode], {
        timeout: 3000,
        windowsHide: true,
      });

      const parsed = JSON.parse(stdout.trim());
      const isExpensive = Boolean(parsed.isExpensive);
      const isConstrained = Boolean(parsed.isConstrained);

      return {
        isMetered: isExpensive || isConstrained,
        isExpensive,
        isConstrained,
        source: "macos-nwpath",
        details: parsed,
      };
    } catch {
      // 若 swift CLI 不可用（未安装 Xcode Command Line Tools 时），优雅回退为不限制
      return {
        isMetered: false,
        isExpensive: false,
        isConstrained: false,
        source: "fallback",
      };
    }
  }

  /**
   * Windows 平台：通过 PowerShell 调用 INetworkCostManager / WinRT ConnectionCost
   * 读取 NetworkCostType、Roaming 与流量限制状态
   */
  public async detectWindowsCost(): Promise<NetworkCostStatus> {
    // 优先通过 WinRT ConnectionCost / INetworkCostManager 接口查询连接成本
    const psScript = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName WindowsRuntime
  $cost = [Windows.Networking.Connectivity.NetworkInformation, Windows.Networking.Connectivity, ContentType = WindowsRuntime]::GetInternetConnectionProfile().GetConnectionCost()
  $costType = [int]$cost.NetworkCostType
  $roaming = [bool]$cost.Roaming
  $overLimit = [bool]$cost.OverDataLimit
  $approaching = [bool]$cost.ApproachingDataLimit
  $isMetered = ($costType -gt 1) -or $roaming -or $overLimit -or $approaching
  Write-Output "{\`"isMetered\`":$($isMetered.ToString().ToLower()),\`"costType\`":$costType,\`"roaming\`":$($roaming.ToString().ToLower())}"
} catch {
  Write-Output "{\`"isMetered\`":false,\`"error\`":\`"$($_.Exception.Message)\`"}"
}
`;

    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
        {
          timeout: 4000,
          windowsHide: true,
        },
      );

      const parsed = JSON.parse(stdout.trim());
      return {
        isMetered: Boolean(parsed.isMetered),
        source: "windows-costmanager",
        details: parsed,
      };
    } catch {
      return {
        isMetered: false,
        source: "fallback",
      };
    }
  }
}
