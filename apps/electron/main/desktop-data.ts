import { join } from "node:path";
import { homedir } from "node:os";

/** FTAI 数据根目录 (~/.ftai)；`FTAI_HOME` 优先，便于开发与测试隔离数据。 */
export function getFtaiHome(): string {
  return process.env.FTAI_HOME || join(homedir(), ".ftai");
}
