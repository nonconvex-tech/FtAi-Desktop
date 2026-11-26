/**
 * 内置浏览器 Guest 创建的并发闸门。
 *
 * 一个会话恢复时它名下的浏览器标签都要重建 Guest（启动时是当前会话，切换时是
 * 首次切到的会话），一拥而上会同时拉起 N 个渲染进程、同时加载 N 个页面，界面
 * 卡住。这里把它们排成队列，一次只放行有限个。
 *
 * 槽位在页面**加载完成**时才释放而不是 Guest 建好时：真正吃 CPU 和网络的是
 * 加载与渲染，Guest 进程拉起本身很快，按后者放行等于没有限制。
 */
export interface BrowserCreateQueueOptions {
  /** 同时进行的创建数量上限 */
  limit: number;
  /** 单个槽位的最长占用时长，超过视同完成 */
  timeoutMs: number;
}

export interface BrowserCreateQueue {
  /**
   * 申请一个创建槽位，返回释放函数。
   *
   * `immediate` 为真时无视上限立即返回——用户当下要看的标签不该排在队尾等。
   * 它仍然计入并发数：抢占的是等待，不是资源。
   *
   * 返回的释放函数幂等，且在 `timeoutMs` 之后会被自动调用，
   * 避免一个卡住的页面把槽位永久占住、后面的标签再也建不出来。
   */
  acquire(immediate: boolean): Promise<() => void>;
}

export function createBrowserCreateQueue(
  options: BrowserCreateQueueOptions,
): BrowserCreateQueue {
  const { limit, timeoutMs } = options;
  /** 已占用的槽位数；抢占也算在内，所以可能短暂高于 limit */
  let occupied = 0;
  const waiting: Array<() => void> = [];

  /** 腾出一个位置后唤醒队首。唤醒方代为占位，避免两个等待者抢同一个空位。 */
  const admitNext = () => {
    if (occupied >= limit || waiting.length === 0) return;
    occupied += 1;
    waiting.shift()?.();
  };

  const createRelease = () => {
    let released = false;
    // 计时从此刻起算，而不是从入队起算：排队等待的时间不该吃掉页面自己的加载额度
    const timer = setTimeout(() => release(), timeoutMs);
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      occupied -= 1;
      admitNext();
    };
    return release;
  };

  return {
    async acquire(immediate: boolean) {
      if (immediate || occupied < limit) {
        occupied += 1;
      } else {
        // 被唤醒时 admitNext 已经代为占位，这里不能再自增
        await new Promise<void>((resolve) => waiting.push(resolve));
      }
      return createRelease();
    },
  };
}

/** 并发上限与超时时长由用户指定，不是推算值。 */
export const BROWSER_CREATE_CONCURRENCY = 3;
export const BROWSER_CREATE_TIMEOUT_MS = 10_000;

/** 闸门要横跨所有会话的所有标签，因此是模块级单例而非按组件创建。 */
export const browserCreateQueue = createBrowserCreateQueue({
  limit: BROWSER_CREATE_CONCURRENCY,
  timeoutMs: BROWSER_CREATE_TIMEOUT_MS,
});
