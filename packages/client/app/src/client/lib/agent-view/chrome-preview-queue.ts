/** 会改页面的动作之后，隔这么久（毫秒）再给这个标签补截一张，接住页面异步加载完的样子。 */
export const CHROME_PREVIEW_SETTLE_MS = 1500;

/**
 * 画中画 Chrome 这一路的补截排队（按标签串行）：
 * 同一标签上补截与模型动作不并发；动作在途时不补截；补截在途时动作等它做完；
 * 同一标签多次请求只补最新的一张；有动作在等时，排着的补截让给动作（之后按最新请求再补）。
 *
 * 为什么要串行：扩展截图前会藏起页面上的光晕光标、截完再放出来，这个开关不计数。补截与模型自己的截图同时进行时，
 * 先截完的一方会把光标放出来，光晕就进了另一方的图；所以同一标签上补截与模型动作（含模型截图）只能一个一个来。
 * 模型动作之间不互斥（与原来一样），只与补截互斥：补截是旁路，不能改变模型动作的先后与并发。
 * 不同标签各排各的，互不阻塞。
 */
export function createChromePreviewQueue(capture: (job: { sessionId: string; tabId: string }) => Promise<void>): {
  /** 在这个标签的锁里跑模型的一个动作，返回动作自己的结果。 */
  run<T>(tabId: string, action: () => Promise<T>): Promise<T>;
  /** 动作之后请求给这个标签补截一张；低优先级，按标签只留最新一个请求。 */
  request(sessionId: string, tabId: string): void;
  /** 作废这个标签排着的补截，以及还在计时的那一张。 */
  cancel(tabId: string): void;
} {
  /** 一个标签的排队状态；空闲（没有动作、补截与请求）时删掉，不留在表里。 */
  interface Lane {
    /** 正在跑的模型动作数。 */
    actions: number;
    /** 补截在途时等着开始的模型动作：补截一做完就全部放行，排着的补截让给它们。 */
    waiting: (() => void)[];
    capturing: boolean;
    /** 排着的补截请求，只留最新一个（带发出请求的那个会话）。 */
    pending: string | null;
  }
  const lanes = new Map<string, Lane>();

  function laneOf(tabId: string): Lane {
    let lane = lanes.get(tabId);
    if (!lane) lanes.set(tabId, lane = { actions: 0, waiting: [], capturing: false, pending: null });
    return lane;
  }

  /** 这个标签此刻能补截就开始排着的那一张；什么都没有了就把排队状态删掉。 */
  function pump(tabId: string, lane: Lane): void {
    if (lane.capturing || lane.actions > 0) return;
    if (lane.pending === null) {
      if (!lane.waiting.length && lanes.get(tabId) === lane) lanes.delete(tabId);
      return;
    }
    const job = { sessionId: lane.pending, tabId };
    lane.pending = null;
    lane.capturing = true;
    // 补截放到微任务里开始：请求方（刚拿到动作结果）先把结果交回去，补截不拖慢模型拿结果。
    // 补截自己的失败不影响排队：失败也照常放行等着的动作。
    void Promise.resolve()
      .then(() => capture(job))
      .catch(() => undefined)
      .then(() => {
        lane.capturing = false;
        // 等着的动作优先：先全部放行（同步计入在跑的动作数），排着的补截要等它们做完
        for (const admit of lane.waiting.splice(0)) admit();
        pump(tabId, lane);
      });
  }

  return {
    async run<T>(tabId: string, action: () => Promise<T>): Promise<T> {
      const lane = laneOf(tabId);
      if (lane.capturing) {
        // 放行时同步把自己计入在跑的动作，免得补截一结束、这个动作还没开始时又先开始了排着的补截
        await new Promise<void>((resolve) => lane.waiting.push(() => { lane.actions++; resolve(); }));
      } else {
        lane.actions++;
      }
      try {
        return await action();
      } finally {
        lane.actions--;
        pump(tabId, lane);
      }
    },
    request(sessionId: string, tabId: string): void {
      const lane = laneOf(tabId);
      lane.pending = sessionId;
      pump(tabId, lane);
    },
    cancel(_tabId: string): void {
      throw new Error('not implemented');
    },
  };
}
