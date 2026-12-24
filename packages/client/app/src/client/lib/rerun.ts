/**
 * 同一件事同时只做一次：做的途中又被要求做，手里的结果可能已经过时，做完再做一次。
 * `run` 返回的 promise 在不用再做时兑现；`task` 自己处理失败，不能抛错。
 */
export function rerunnable(task: () => Promise<void>) {
  let again = false,
    running: Promise<void> | undefined;
  return {
    run(): Promise<void> {
      again = true;
      running ??= (async () => {
        while (again) {
          again = false;
          await task();
        }
        running = undefined;
      })();
      return running;
    },
    /** 正在做的那次；没在做时为 undefined。 */
    pending: () => running,
  };
}
