import { createStore } from 'zustand/vanilla'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import type { SessionService } from '@/services/session.service'
import type { SessionSearchHit } from '@/types/host/session-search'

/** 停止输入多久后才去搜正文。标题在界面上现算，不等它。 */
const DEBOUNCE_MS = 130
/** 宿主还在首次建索引时，隔多久用同样的词再搜一次，补上新收进来的。 */
const INDEXING_RETRY_MS = 2_000

export interface SessionSearchState {
  hits: readonly SessionSearchHit[]
  /** `hits` 是搜哪个词得到的。与输入框里的不同时，当前的词还没有结果返回：没有命中不等于搜不到，`hits` 也不能直接当成它的结果。 */
  query: string
  /** 宿主还在首次建索引，正文结果可能不全。 */
  indexing: boolean
}

const IDLE: SessionSearchState = { hits: [], query: '', indexing: false }

/**
 * 会话搜索弹窗的正文结果。每次换词中止上一次的请求，晚到的结果不会盖掉新的；换词后先留着上一次的命中，等新结果到了再换，
 * 其中哪些对新词仍然成立由 `mergeSearchRows` 挑。
 */
export function createSessionSearch(service: Pick<SessionService, 'search'>) {
  const lifetime = createLifetime(error => logger.warn('[react:session-search] cleanup failed', error))
  const store = createStore<SessionSearchState>(() => IDLE)
  let request: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let current = ''

  function cancel() {
    clearTimeout(timer)
    request?.abort()
    request = undefined
  }
  function run(query: string) {
    const controller = request = new AbortController()
    void service.search(query, result => {
      if (request !== controller) return
      store.setState({ hits: result.hits, query, indexing: result.indexing })
    }, controller.signal).then(() => {
      if (request === controller && store.getState().indexing) timer = setTimeout(() => run(query), INDEXING_RETRY_MS)
    })
  }
  lifetime.add(cancel)

  return {
    store,
    /** 换成搜这个词（首尾空白由调用方去掉）；与正在搜的相同时不重搜，空的清掉结果。 */
    search(query: string) {
      if (lifetime.disposed || query === current) return
      cancel()
      current = query
      if (!query) { store.setState(IDLE); return }
      timer = setTimeout(() => run(query), DEBOUNCE_MS)
    },
    dispose() { lifetime.dispose() },
  }
}
