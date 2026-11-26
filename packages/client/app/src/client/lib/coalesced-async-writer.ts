type WriterState = {
  dirty: boolean
  running: Promise<void> | null
  timer: ReturnType<typeof setTimeout> | null
  pauses: number
  resumed: Promise<void> | null
  resume: (() => void) | null
}

type CoalescedAsyncWriterOptions<Key> = {
  delayMs: number
  write: (key: Key) => Promise<void>
  onError?: (error: unknown, key: Key) => void
}

/**
 * 合并高频写入：活跃期间每个 delayMs 最多写一次，flush 可取消等待并同步追平最新状态。
 */
export function createCoalescedAsyncWriter<Key>({
  delayMs,
  write,
  onError,
}: CoalescedAsyncWriterOptions<Key>) {
  const states = new Map<Key, WriterState>()

  function stateFor(key: Key): WriterState {
    let state = states.get(key)
    if (!state) {
      state = { dirty: false, running: null, timer: null, pauses: 0, resumed: null, resume: null }
      states.set(key, state)
    }
    return state
  }

  function clearTimer(state: WriterState) {
    if (state.timer !== null) clearTimeout(state.timer)
    state.timer = null
  }

  function scheduleTimer(key: Key, state: WriterState) {
    if (state.pauses || state.timer !== null || state.running || !state.dirty) return
    state.timer = setTimeout(() => {
      state.timer = null
      void writeOnce(key, state).catch((error) => onError?.(error, key))
    }, delayMs)
  }

  function writeOnce(key: Key, state: WriterState): Promise<void> {
    if (state.running) return state.running
    if (state.pauses || !state.dirty) return Promise.resolve()

    state.dirty = false
    const task = (async () => {
      try {
        await write(key)
      } finally {
        state.running = null
        scheduleTimer(key, state)
      }
    })()
    state.running = task
    return task
  }

  function schedule(key: Key) {
    const state = stateFor(key)
    state.dirty = true
    scheduleTimer(key, state)
  }

  async function flush(key: Key) {
    const state = stateFor(key)
    // flush 本身代表调用方要求把当前快照落盘，即使此前没有排队写入也要写一次。
    state.dirty = true
    while (true) {
      clearTimer(state)
      if (state.resumed) {
        await state.resumed
        continue
      }
      if (state.running) {
        await state.running
        continue
      }
      if (!state.dirty) return
      await writeOnce(key, state)
    }
  }

  /** 有限本地批次暂停自动写入并排空在途快照；期间的新变更保留 dirty，释放后写最新值。 */
  async function suspend(key: Key): Promise<() => void> {
    const state = stateFor(key)
    if (state.pauses++ === 0) {
      state.resumed = new Promise<void>((resolve) => { state.resume = resolve })
    }
    clearTimer(state)
    let released = false
    const release = () => {
      if (released) return
      released = true
      if (--state.pauses !== 0) return
      const resume = state.resume
      state.resume = null
      state.resumed = null
      resume?.()
      scheduleTimer(key, state)
    }
    try { await state.running }
    catch (error) { release(); throw error }
    return release
  }

  return { schedule, flush, suspend }
}
