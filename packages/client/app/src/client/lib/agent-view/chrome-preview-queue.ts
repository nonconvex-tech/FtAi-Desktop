/**
 * 会改页面的动作之后，隔这么久（毫秒）再给这个标签补截一张，接住页面异步加载完的样子。
 * 为什么要稍后补：不少页面（如 GitLab 任务页）在 load 之后才异步拉取、渲染内容，紧跟动作的那一张常常只截到骨架；
 * 模型之后只读正文、不再做会改页面的动作，卡片就一直停在骨架上。扩展不转发网络事件，判断不了「页面安稳」，只能按固定时长再补。
 * 1500 的依据只有一个实测点：跳转返回后约 1.15 秒，读到的正文已含完整内容。
 */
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
 *
 * 稍后补帧：每次请求立刻排一张，同时重新开始计时，`CHROME_PREVIEW_SETTLE_MS` 之后再排一张。
 * - 同一标签上的新请求让旧的计时作废，以最新的动作为准，到点那张带最新请求的会话；不同标签各计各的。
 * - 到点的那张只补一次，补完不再计时：只在动作后换图，到下一次动作前画面不动，不做定时刷新。
 * - 到点的那张就是一次普通请求，所以放在这里而不另开一路：它同样要与模型动作互斥、同样只该留最新一个，
 *   另开一路就得再做一遍串行，两路之间还会抢同一个标签。
 * - 到点时这个标签上正有模型动作在跑，到点那张等动作做完再补；若这个动作本身也会改页面，它做完后会紧接着再排自己的
 *   立刻那张，于是连补两张（都是动作之后的画面，只是多截一次）。要省掉这一张，排队就得知道在跑的动作会不会改页面，不值得。
 * - 计时单独记，不算进标签的排队状态：计时中的标签没有动作、补截与请求时，排队状态照常删掉。
 * - 卡片被去掉时（轮末、取消、关页、标签不在、宿主重连），运行时调 `cancel` 作废排着的与计时中的那一张，
 *   保证卡片没了之后不再补截；在途的那一张不打断，结果回来时由运行时按记录编号丢掉。
 */
export function createChromePreviewQueue(capture: (job: { sessionId: string; tabId: string }) => Promise<void>): {
  /** 在这个标签的锁里跑模型的一个动作，返回动作自己的结果。 */
  run<T>(tabId: string, action: () => Promise<T>): Promise<T>;
  /** 动作之后请求给这个标签补截：立刻排一张，并重新计时、到点再排一张；低优先级，按标签只留最新一个请求。 */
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
  /** 各标签还在计时的稍后补帧，每个标签至多一个；到点或作废时删掉。 */
  const settleTimers = new Map<string, ReturnType<typeof setTimeout>>();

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

  /** 排一张补截：按标签只留最新一个请求，此刻能补就开始。立刻的那张与到点的那张都走这里。 */
  function enqueue(sessionId: string, tabId: string): void {
    const lane = laneOf(tabId);
    lane.pending = sessionId;
    pump(tabId, lane);
  }

  function clearSettle(tabId: string): void {
    const timer = settleTimers.get(tabId);
    if (timer === undefined) return;
    clearTimeout(timer);
    settleTimers.delete(tabId);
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
      enqueue(sessionId, tabId);
      // 重新计时：旧的计时作废，以这次动作为准。到点只排一张，不再接着计时
      clearSettle(tabId);
      settleTimers.set(tabId, setTimeout(() => {
        settleTimers.delete(tabId);
        enqueue(sessionId, tabId);
      }, CHROME_PREVIEW_SETTLE_MS));
    },
    cancel(tabId: string): void {
      clearSettle(tabId);
      // 不为作废新建排队状态：标签空闲时表里本就没有它
      const lane = lanes.get(tabId);
      if (!lane) return;
      // 只清排着的请求；在途的补截、在跑与在等的动作都不动，由它们自己收尾（补截做完照常放行等着的动作）
      lane.pending = null;
      // 请求已清空，这里不会开始补截，只在标签已经空闲时把排队状态删掉
      pump(tabId, lane);
    },
  };
}
