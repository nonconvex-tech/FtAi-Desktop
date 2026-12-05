import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type Decimal from 'decimal.js'
import { quoteDataTimeMillis, type StockQuote, type StockSeries } from '@ftai/market-data'
import { createStockCardSnapshot, parseStockCardSnapshot, STOCK_INTERVALS, stockQuoteFromSnapshot, stockSeriesFromSnapshot } from '@/services/stock-quote.service'
import type { StockCardInterval, StockCardParams, StockCardSnapshot } from '@/types/stock-quote'
import type { ReactStockCards } from '@/stores/react/stock-cards'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { Button } from '@ftai/design-system'
import { Skeleton } from '@ftai/design-system'
import { StockChart } from '../common/StockChart'

type InfoStatus = 'loading' | 'ready' | 'missing' | 'error'
type SeriesStatus = 'idle' | 'loading' | 'ready' | 'empty' | 'error'
interface CardView { info: InfoStatus; series: SeriesStatus; quote: StockQuote | null; data: StockSeries | null; interval: StockCardInterval }
export interface StockCardProps {
  params: StockCardParams
  snapshot?: StockCardSnapshot | null
  turnId?: string
  cardId?: string
  cardIndex?: number
  captureEnabled?: boolean
  /** 新卡首次取齐四个周期后交出快照；resolve(true) 表示已写进会话，卡片随即切到快照。 */
  onSnapshot?(snapshot: StockCardSnapshot): Promise<boolean>
}

const INTERVALS: readonly { value: StockCardInterval; labelKey: string }[] = [
  { value: 'intraday', labelKey: 'chat.stockCard.intervals.intraday' },
  { value: '1d', labelKey: 'chat.stockCard.intervals.day' },
  { value: '1w', labelKey: 'chat.stockCard.intervals.week' },
  { value: '1mo', labelKey: 'chat.stockCard.intervals.month' },
]
const PRICE = { minimumFractionDigits: 2, maximumFractionDigits: 4 }, PERCENT = { minimumFractionDigits: 2, maximumFractionDigits: 2 }
const QUOTE_TIME: Intl.DateTimeFormatOptions = { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }

const isAbortError = (error: unknown) => error instanceof DOMException && error.name === 'AbortError'
const hasSeriesData = (value: StockSeries) => value.kind === 'intraday' ? value.points.length > 0 : value.candles.length > 0

/** 快照与卡片参数对得上才可用：同一标的、同一类型，卡片有 id 时还要同一张卡。 */
function matchingSnapshot(props: StockCardProps, value: unknown): StockCardSnapshot | null {
  const snapshot = parseStockCardSnapshot(value)
  return snapshot && snapshot.params.symbol === props.params.symbol && snapshot.params.instrumentType === props.params.instrumentType
    && (!props.cardId || snapshot.cardId === props.cardId) ? snapshot : null
}
function snapshotView(snapshot: StockCardSnapshot, interval: StockCardInterval): { view: CardView; cache: Map<StockCardInterval, StockSeries> } {
  const cache = new Map(STOCK_INTERVALS.map(entry => [entry, stockSeriesFromSnapshot(snapshot, entry)]))
  const data = cache.get(interval) ?? null
  return { cache, view: { info: 'ready', series: data && hasSeriesData(data) ? 'ready' : 'empty', quote: stockQuoteFromSnapshot(snapshot), data, interval } }
}

/**
 * 卡片的加载状态机：有快照时只从快照恢复、绝不请求行情；新卡取到报价后，
 * 允许采集时并行补齐四个周期，齐了才交出快照（任一失败都不写残缺快照），保存成功后切到快照。
 * 请求各自持有 AbortController，换标的、换周期或卸载时作废旧请求，迟到的结果不会写回。
 */
function createCardRuntime(loaders: Pick<ReactStockCards, 'loadQuote' | 'loadSeries'>, read: () => StockCardProps, render: (view: CardView) => void) {
  let view: CardView = { info: 'loading', series: 'idle', quote: null, data: null, interval: read().params.interval }
  let saved: StockCardSnapshot | null = null, capturing = false, disposed = false, previous: StockCardProps | undefined
  let info: AbortController | undefined, series: AbortController | undefined, snapshotSeries: AbortController | undefined
  let cache = new Map<StockCardInterval, StockSeries>()
  function set(patch: Partial<CardView>) { if (disposed) return; view = { ...view, ...patch }; render(view) }
  function showCached(interval: StockCardInterval) { const cached = cache.get(interval)!; set({ data: cached, series: hasSeriesData(cached) ? 'ready' : 'empty' }) }

  function applySnapshot(value: unknown): boolean {
    const snapshot = matchingSnapshot(read(), value)
    if (!snapshot) return false
    saved = snapshot; capturing = false
    info?.abort(); info = undefined; series?.abort(); series = undefined; snapshotSeries?.abort(); snapshotSeries = undefined
    const restored = snapshotView(snapshot, view.interval)
    cache = restored.cache; set(restored.view)
    return true
  }
  function maybeCapture() {
    const props = read()
    if (!props.captureEnabled || saved || capturing || !props.turnId || !props.cardId || props.cardIndex === undefined || !view.quote || !props.onSnapshot) return
    const snapshot = createStockCardSnapshot(props.turnId, props.cardId, props.cardIndex, props.params, view.quote, cache)
    if (!snapshot) return
    capturing = true
    void props.onSnapshot(snapshot).then(ok => {
      if (disposed) return
      capturing = false
      if (ok) applySnapshot(snapshot)
    })
  }
  async function loadSeries(interval: StockCardInterval, force = false) {
    if (view.info !== 'ready' || !view.quote) return
    series?.abort(); series = undefined
    if (!force && cache.has(interval)) { showCached(interval); return }
    const current = series = new AbortController()
    set({ data: null, series: 'loading' })
    try {
      const loaded = await loaders.loadSeries(read().params.symbol, interval, current.signal)
      if (series !== current) return
      if (!loaded) { set({ data: null, series: 'empty' }); return }
      cache.set(interval, loaded); set({ data: loaded, series: hasSeriesData(loaded) ? 'ready' : 'empty' })
      maybeCapture()
    } catch (error) {
      if (series === current && !isAbortError(error)) set({ data: null, series: 'error' })
    }
  }
  async function ensureSnapshotSeries() {
    if (!read().captureEnabled || saved || !view.quote) return
    const missing = STOCK_INTERVALS.filter(interval => !cache.has(interval))
    if (!missing.length) { maybeCapture(); return }
    snapshotSeries?.abort()
    const current = snapshotSeries = new AbortController(), symbol = read().params.symbol
    if (missing.includes(view.interval)) set({ data: null, series: 'loading' })
    const results = await Promise.allSettled(missing.map(interval => loaders.loadSeries(symbol, interval, current.signal)))
    if (snapshotSeries !== current) return
    missing.forEach((interval, index) => { const result = results[index]; if (result?.status === 'fulfilled' && result.value) cache.set(interval, result.value) })
    if (cache.has(view.interval)) showCached(view.interval)
    else if (missing.includes(view.interval)) set({ data: null, series: results[missing.indexOf(view.interval)]?.status === 'fulfilled' ? 'empty' : 'error' })
    snapshotSeries = undefined
    maybeCapture()
  }
  async function loadInfo() {
    info?.abort(); series?.abort(); series = undefined
    const current = info = new AbortController(), { symbol, instrumentType } = read().params
    cache = new Map()
    set({ quote: null, data: null, info: 'loading', series: 'idle' })
    try {
      const loaded = await loaders.loadQuote({ symbol, instrumentType }, current.signal)
      if (info !== current) return
      if (!loaded) { set({ info: 'missing' }); return }
      set({ quote: loaded, info: 'ready' })
      if (read().captureEnabled) void ensureSnapshotSeries()
      else void loadSeries(view.interval)
    } catch (error) {
      if (info === current && !isAbortError(error)) set({ info: 'error' })
    }
  }
  return {
    /** 每次提交后调用，按上一份参数比较：换标的重来，快照到达即恢复，采集条件变化补齐，换默认周期就切过去。 */
    sync() {
      const props = read(), before = previous
      previous = props
      if (!before || before.params.symbol !== props.params.symbol || before.params.instrumentType !== props.params.instrumentType) {
        set({ interval: props.params.interval }); saved = null
        if (!applySnapshot(props.snapshot)) void loadInfo()
        return
      }
      if (props.snapshot && props.snapshot !== before.snapshot) applySnapshot(props.snapshot)
      if (props.captureEnabled !== before.captureEnabled || props.turnId !== before.turnId || props.cardId !== before.cardId) {
        if (!applySnapshot(props.snapshot) && props.captureEnabled && view.quote) void ensureSnapshotSeries()
      }
      if (props.params.interval !== before.params.interval && view.interval !== props.params.interval) { set({ interval: props.params.interval }); void loadSeries(props.params.interval) }
    },
    select(interval: StockCardInterval) {
      if (view.interval === interval) return
      set({ interval })
      if (cache.has(interval)) showCached(interval)
      else void loadSeries(interval)
    },
    retryInfo() { void loadInfo() },
    retrySeries() { void loadSeries(view.interval, true) },
    dispose() { disposed = true; info?.abort(); series?.abort(); snapshotSeries?.abort() },
  }
}

/** 聊天正文里的行情卡片：报价、四周期走势与今开/最高/最低/成交量。 */
export function StockCard(props: StockCardProps) {
  const { stockCards } = useApplication(), { t, n, d } = useCoreMessages(), chartPanelId = `stock-chart-${useId()}`
  const latest = useRef(props), runtime = useRef<ReturnType<typeof createCardRuntime>>()
  // 历史卡片首帧就按快照画出，不先闪一下加载态。
  const [view, setView] = useState<CardView>(() => {
    const snapshot = matchingSnapshot(props, props.snapshot)
    return snapshot ? snapshotView(snapshot, props.params.interval).view : { info: 'loading', series: 'idle', quote: null, data: null, interval: props.params.interval }
  })
  useLayoutEffect(() => { latest.current = props })
  useEffect(() => {
    const current = createCardRuntime(stockCards, () => latest.current, setView)
    runtime.current = current
    return () => { current.dispose(); if (runtime.current === current) runtime.current = undefined }
  }, [stockCards])
  useEffect(() => { runtime.current?.sync() })

  const quote = view.quote, params = props.params
  const price = (value: Decimal | null) => value ? n(value.toNumber(), PRICE) : '—'
  const signed = (value: Decimal, options = PRICE) => value.isZero() ? n(0, options) : `${value.isNegative() ? '' : '+'}${n(value.toNumber(), options)}`
  const movement = quote?.change.isPositive() ? 'text-market-up' : quote?.change.isNegative() ? 'text-market-down' : 'text-foreground'
  const instrumentType = t(`chat.stockCard.instrumentTypes.${quote?.instrumentType ?? params.instrumentType}`)
  const dataTime = quote ? d(quoteDataTimeMillis(quote.updatedAtMillis), QUOTE_TIME) : ''
  const active = INTERVALS.find(entry => entry.value === view.interval), intervalLabel = active ? t(active.labelKey) : view.interval
  const pointCount = !view.data ? 0 : view.data.kind === 'intraday' ? view.data.points.length : view.data.candles.length
  const label = view.info === 'loading' ? t('chat.stockCard.loadingAria', { symbol: params.symbol })
    : view.info === 'missing' ? t('chat.stockCard.noDataAria', { symbol: params.symbol })
    : view.info === 'error' || !quote ? t('chat.stockCard.errorAria', { symbol: params.symbol })
    : t('chat.stockCard.quoteAria', { instrumentType, name: quote.name, symbol: quote.symbol, price: quote.price ? price(quote.price) : t('chat.stockCard.priceUnavailable'), change: signed(quote.change), percent: signed(quote.changePercent, PERCENT), dataTime })

  return <section className="surface-card my-2 rounded-surface border border-border bg-card px-4 py-3 text-sm" aria-label={label}>
    {view.info === 'loading' ? <div className="space-y-2" aria-live="polite"><Skeleton className="h-4 w-32" /><Skeleton className="h-6 w-48" /><span className="sr-only">{t('chat.stockCard.loading')}</span></div>
      : view.info === 'missing' ? <div className="text-muted-foreground">{t('chat.stockCard.noData', { symbol: params.symbol })}</div>
      : view.info === 'error' ? <div className="flex flex-wrap items-center justify-between gap-2" role="alert"><span className="text-muted-foreground">{t('chat.stockCard.loadFailed')}</span><Button size="md" variant="outline" onClick={() => runtime.current?.retryInfo()}>{t('common.retry')}</Button></div>
      : quote && <>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold">{quote.name}</div>
              <div className="text-xs text-muted-foreground">{quote.symbol} · {instrumentType}</div>
              <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">{t('chat.stockCard.dataTime', { time: dataTime })}</div>
            </div>
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 tabular-nums">
              <span className={'text-lg font-semibold '+movement}>{price(quote.price)}</span>
              <span className={'text-sm font-medium '+movement}>{signed(quote.change)}</span>
              <span className={'text-sm font-medium '+movement}>{signed(quote.changePercent, PERCENT)}%</span>
            </div>
          </div>
          <div className="flex items-center gap-0.5 rounded-md bg-muted/60 p-0.5" role="group" aria-label={t('chat.stockCard.intervalSelector')}>
            {INTERVALS.map(option => <button key={option.value} type="button" className={'soft-ring h-7 rounded-md px-2 text-xs focus-visible:soft-ring-active '+(view.interval === option.value ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground')} aria-pressed={view.interval === option.value} aria-controls={chartPanelId} onClick={() => runtime.current?.select(option.value)}>{t(option.labelKey)}</button>)}
          </div>
        </div>
        <div id={chartPanelId} className="mt-3 border-y border-border/70 py-2" role="region" aria-label={intervalLabel} aria-live="polite">
          {view.series === 'loading' || view.series === 'idle' ? <Skeleton className="h-50 w-full" />
            : view.series === 'ready' && view.data ? <StockChart series={view.data} previousClose={quote.previousClose} description={t('chat.stockCard.chartAria', { name: quote.name, interval: intervalLabel, count: pointCount })} />
            : view.series === 'empty' ? <div className="py-8 text-center text-xs text-muted-foreground">{t('chat.stockCard.chartNoData')}</div>
            : <div className="flex flex-wrap items-center justify-center gap-2 py-8" role="alert"><span className="text-xs text-muted-foreground">{t('chat.stockCard.chartLoadFailed')}</span><Button size="md" variant="outline" onClick={() => runtime.current?.retrySeries()}>{t('common.retry')}</Button></div>}
        </div>
        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs tabular-nums">
          <span><span className="text-muted-foreground">{t('chat.stockCard.open')}</span> {price(quote.open)}</span>
          <span><span className="text-muted-foreground">{t('chat.stockCard.high')}</span> {price(quote.high)}</span>
          <span><span className="text-muted-foreground">{t('chat.stockCard.low')}</span> {price(quote.low)}</span>
          <span><span className="text-muted-foreground">{t('chat.stockCard.volume')}</span> {n(quote.volume.toNumber(), { notation: 'compact', maximumFractionDigits: 2 })}</span>
        </div>
      </>}
  </section>
}
