import type {
  fileWatchService,
  FileWatchTarget,
  StopFileWatch,
} from "@/services/file-watch.service";
import { logger } from "@/lib/logger";

export type FileWatcher = Pick<typeof fileWatchService, "watch">;

/**
 * 跟着一组路径的变化，返回停止函数。监听就位可能要几秒（macOS 上取决于系统），调用方不等它、先读一次尽快显示；
 * 就位后通知一次空数组，与断线重连后补发的一样表示「不知道变了什么」，由调用方补读中间的变化。
 */
export function followFiles(
  watcher: FileWatcher,
  targets: FileWatchTarget[],
  onChange: (paths: readonly string[]) => void,
): () => void {
  let stopped = false,
    release: StopFileWatch | undefined;
  void watcher.watch(targets, onChange).then(
    (stop) => {
      if (stopped) return stop();
      release = stop;
      onChange([]);
    },
    (error) => {
      if (!stopped) logger.warn("[react:follow] watch unavailable", { targets, error });
    },
  );
  return () => {
    stopped = true;
    release?.();
  };
}
