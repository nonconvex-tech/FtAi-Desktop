import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { app } from "electron";

const DEVICE_ID_FILE_NAME = "device-id";
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

/** UUID v4 的规范形式，用来判断磁盘上的内容是否可用。 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let cached: string | null = null;

/**
 * 本机安装标识：灰度分桶的唯一输入，也用作 Sentry 的 user id。
 *
 * 存在 userData 下，重装应用（保留 userData）不变、换机器变。它不是用户身份：
 * 更新检查发生在登录之前，后端拿不到也不需要账号信息，分桶必须只依赖本机。
 *
 * 读写失败时回落到一个进程内随机值而不是抛错——更新链路不能因为磁盘问题中断。
 * 代价是这台机器每次启动都换桶，比拿不到决策要好。
 */
export function getDeviceId(): string {
  if (cached) return cached;

  // Sentry 在 app ready 之前就要拿到它，而 userData 目录此时可能还没被 Electron 创建。
  const userDataDir = app.getPath("userData");
  const filePath = path.join(userDataDir, DEVICE_ID_FILE_NAME);
  try {
    const existing = fs.readFileSync(filePath, "utf8").trim();
    if (UUID_PATTERN.test(existing)) {
      cached = existing;
      return cached;
    }
  } catch {
    // 首次启动时文件不存在，属于正常路径，不记日志。
  }

  const generated = randomUUID();
  try {
    fs.mkdirSync(userDataDir, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    fs.writeFileSync(filePath, generated, { mode: PRIVATE_FILE_MODE });
    cached = generated;
  } catch (error) {
    console.warn("[DeviceId] 持久化设备标识失败，本次启动使用临时标识:", error);
    cached = generated;
  }
  return cached;
}
