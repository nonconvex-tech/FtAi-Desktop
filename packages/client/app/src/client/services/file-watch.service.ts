/**
 * 监听文件与目录的变化，经 Rust 宿主（核心插件 files 的 `ftaiFiles.watch` 流）。消费方（git 面板、本地改动面板）只把变化当作刷新信号。
 *
 * 流断开（宿主重启）后按退避重开，重开后宿主再推一次 `ready`：断开期间的变化无从得知，所以第二次起的 `ready` 也通知一次变化，
 * 让消费方补刷。第一次就位之前失败的（目标不在、宿主关掉）直接报给调用方，不重开。
 */
import type { WatchFrame } from "@/types/host/files";
import { logger } from "@/lib/logger";
import { ftaiFiles } from "./rust/files.rust";

export interface FileWatchTarget {
  path: string;
  recursive?: boolean;
}

export type StopFileWatch = () => void;

const REOPEN_BASE_MS = 500;
const REOPEN_MAX_MS = 10_000;

export const fileWatchService = {
  /**
   * 开始监听，全部目标就位后才返回，之后的变化都会通知到。
   * @param targets - 绝对路径；空路径忽略，重复项只监听一次（由宿主去重）。
   * @param onChange - 每批变化调用一次，参数是变化的路径（重开后补发的通知为空数组）。
   * @returns 停止监听；停止后不再回调。
   */
  async watch(targets: FileWatchTarget[], onChange: (changedPaths: string[]) => void): Promise<StopFileWatch> {
    const watched = targets.filter((target) => target.path);
    if (!watched.length) return () => {};

    const controller = new AbortController();
    const notify = (paths: string[]) => {
      if (controller.signal.aborted) return;
      try {
        onChange(paths);
      } catch (error) {
        logger.error("[file-watch] change callback failed", { error });
      }
    };

    let delay = REOPEN_BASE_MS;
    let ready = false;
    let markReady!: () => void;
    let failBeforeReady!: (error: unknown) => void;
    const firstReady = new Promise<void>((resolve, reject) => {
      markReady = resolve;
      failBeforeReady = reject;
    });
    const onFrame = (frame: WatchFrame) => {
      delay = REOPEN_BASE_MS;
      if (frame.kind === "changed") notify(frame.paths);
      else if (ready) notify([]);
      else {
        ready = true;
        markReady();
      }
    };
    const keepOpen = async () => {
      while (!controller.signal.aborted) {
        try {
          await ftaiFiles.watch(watched, onFrame, controller.signal);
          // 宿主不会自己结束监听：结束了同断开处理
          if (!ready) throw new Error("file watch stream ended");
        } catch (error) {
          if (controller.signal.aborted) return;
          if (!ready) {
            failBeforeReady(error);
            return;
          }
          logger.warn("[file-watch] watch stream interrupted, reopening", { error });
        }
        await new Promise((wake) => setTimeout(wake, delay));
        delay = Math.min(delay * 2, REOPEN_MAX_MS);
      }
    };
    void keepOpen();

    try {
      await firstReady;
    } catch (error) {
      controller.abort();
      throw error;
    }
    return () => controller.abort();
  },
};
