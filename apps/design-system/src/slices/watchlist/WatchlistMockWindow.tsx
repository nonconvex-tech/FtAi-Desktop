import { useState } from "react"
import {
  IconAdjustmentsHorizontal,
  IconArrowBackUp,
  IconArrowDown,
  IconArrowForwardUp,
  IconArrowLeft,
  IconArrowRight,
  IconArrowsDiagonal,
  IconChartDots,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClock,
  IconDevices,
  IconEqual,
  IconEye,
  IconGraph,
  IconLayoutSidebarLeftCollapse,
  IconLine,
  IconListCheck,
  IconLock,
  IconMagnet,
  IconMathFunction,
  IconMessagePlus,
  IconMinus,
  IconPictureInPicture,
  IconPinnedFilled,
  IconPlug,
  IconPlus,
  IconRectangle,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconTrash,
  IconX,
} from "@tabler/icons-react"
import type { WatchlistSliceSceneId, WatchlistSliceVariant } from "./types"
import "./watchlist-slice.css"

interface WatchRow {
  symbol: string
  code: string
  name: string
  close: number
  change: number
  rate: number
  turnover: string
  turnoverRate: string
  day5: number
  spark: number[]
}

const WATCH_ROWS: WatchRow[] = [
  { symbol: "300750.SZ", code: "300750", name: "宁德时代", close: 268.4, change: 9.88, rate: 3.82, turnover: "84.62亿", turnoverRate: "1.42%", day5: 6.45, spark: [42, 40, 44, 48, 46, 54, 58, 62, 60, 68, 74, 72, 79] },
  { symbol: "600519.SH", code: "600519", name: "贵州茅台", close: 1586.0, change: 22.8, rate: 1.46, turnover: "48.15亿", turnoverRate: "0.24%", day5: 2.18, spark: [48, 49, 51, 50, 52, 55, 54, 57, 56, 58, 60, 59, 61] },
  { symbol: "002594.SZ", code: "002594", name: "比亚迪", close: 312.5, change: 16.45, rate: 5.56, turnover: "71.20亿", turnoverRate: "2.11%", day5: 9.12, spark: [36, 39, 43, 45, 51, 55, 62, 66, 68, 72, 78, 82, 86] },
  { symbol: "688981.SH", code: "688981", name: "中芯国际", close: 94.18, change: -2.14, rate: -2.22, turnover: "56.83亿", turnoverRate: "3.06%", day5: -1.35, spark: [66, 64, 62, 60, 58, 55, 57, 52, 48, 46, 44, 42, 40] },
  { symbol: "601318.SH", code: "601318", name: "中国平安", close: 54.62, change: 0.42, rate: 0.77, turnover: "32.14亿", turnoverRate: "0.55%", day5: 1.44, spark: [49, 50, 51, 49, 52, 53, 52, 54, 53, 55, 54, 55, 56] },
  { symbol: "000333.SZ", code: "000333", name: "美的集团", close: 73.25, change: 0.0, rate: 0.0, turnover: "19.80亿", turnoverRate: "0.39%", day5: 0.85, spark: [50, 51, 50, 49, 50, 52, 51, 50, 49, 50, 51, 50, 50] },
  { symbol: "600036.SH", code: "600036", name: "招商银行", close: 39.84, change: -0.45, rate: -1.12, turnover: "26.40亿", turnoverRate: "0.32%", day5: -0.68, spark: [58, 56, 55, 56, 53, 51, 52, 49, 48, 47, 46, 45, 44] },
  { symbol: "300308.SZ", code: "300308", name: "中际旭创", close: 146.9, change: 9.75, rate: 7.11, turnover: "63.92亿", turnoverRate: "4.18%", day5: 12.6, spark: [30, 35, 38, 44, 49, 56, 61, 67, 73, 76, 82, 86, 90] },
  { symbol: "600900.SH", code: "600900", name: "长江电力", close: 29.46, change: -0.92, rate: -3.03, turnover: "21.05亿", turnoverRate: "0.29%", day5: -4.15, spark: [68, 65, 63, 60, 58, 54, 50, 47, 45, 42, 39, 36, 34] },
  { symbol: "002371.SZ", code: "002371", name: "北方华创", close: 418.2, change: -18.5, rate: -4.24, turnover: "43.77亿", turnoverRate: "1.96%", day5: -5.82, spark: [74, 70, 66, 62, 58, 54, 51, 47, 42, 38, 35, 32, 28] },
  { symbol: "601899.SH", code: "601899", name: "紫金矿业", close: 17.86, change: 0.48, rate: 2.76, turnover: "38.22亿", turnoverRate: "1.05%", day5: 4.32, spark: [44, 46, 47, 49, 52, 54, 53, 57, 60, 62, 65, 67, 70] },
]

const PRESET_ICONS = [
  { id: "list", label: "列表", path: "M1 9h26" },
  { id: "multi", label: "多栏", path: "M1 9h26M14 9v12" },
  { id: "primary", label: "主分栏", path: "M10 3v18M18 3v18M10 12h17" },
  { id: "six", label: "六宫格", path: "M10 3v18M18 3v18M1 9h26M1 15h26" },
  { id: "market", label: "行情分栏", path: "M10 3v18M18 3v9M10 12h17" },
]

const ASKS = [
  { label: "卖5", price: "268.80", amount: "412万", pct: 46 },
  { label: "卖4", price: "268.70", amount: "298万", pct: 33 },
  { label: "卖3", price: "268.60", amount: "645万", pct: 72 },
  { label: "卖2", price: "268.50", amount: "386万", pct: 43 },
  { label: "卖1", price: "268.42", amount: "894万", pct: 100 },
]

const BIDS = [
  { label: "买1", price: "268.40", amount: "920万", pct: 100 },
  { label: "买2", price: "268.35", amount: "518万", pct: 56 },
  { label: "买3", price: "268.30", amount: "340万", pct: 37 },
  { label: "买4", price: "268.22", amount: "275万", pct: 30 },
  { label: "买5", price: "268.18", amount: "612万", pct: 66 },
]

const SECTORS_BY_PERIOD: Record<"day" | "day5" | "day20", { code: string; name: string; rate: number }[]> = {
  day: [
    { code: "000932.SH", name: "新能源电池", rate: 3.42 },
    { code: "000991.SH", name: "光模块算力", rate: 2.86 },
    { code: "000989.SH", name: "智能汽车", rate: 1.94 },
    { code: "000990.SH", name: "有色金属", rate: 1.28 },
    { code: "000986.SH", name: "高端制造", rate: 0.74 },
    { code: "000992.SH", name: "证券保险", rate: 0.42 },
    { code: "000993.SH", name: "消费白酒", rate: 0.16 },
    { code: "000994.SH", name: "家用电器", rate: 0.0 },
    { code: "000995.SH", name: "银行", rate: -0.48 },
    { code: "000996.SH", name: "公用事业", rate: -1.18 },
    { code: "000997.SH", name: "半导体设备", rate: -2.05 },
    { code: "000998.SH", name: "煤炭电力", rate: -2.74 },
  ],
  day5: [
    { code: "000991.SH", name: "光模块算力", rate: 7.85 },
    { code: "000932.SH", name: "新能源电池", rate: 5.4 },
    { code: "000989.SH", name: "智能汽车", rate: 4.12 },
    { code: "000990.SH", name: "有色金属", rate: 2.34 },
    { code: "000986.SH", name: "高端制造", rate: 1.55 },
    { code: "000993.SH", name: "消费白酒", rate: 0.92 },
    { code: "000992.SH", name: "证券保险", rate: 0.48 },
    { code: "000994.SH", name: "家用电器", rate: -0.35 },
    { code: "000995.SH", name: "银行", rate: -0.94 },
    { code: "000997.SH", name: "半导体设备", rate: -2.68 },
    { code: "000996.SH", name: "公用事业", rate: -3.22 },
    { code: "000998.SH", name: "煤炭电力", rate: -4.15 },
  ],
  day20: [
    { code: "000991.SH", name: "光模块算力", rate: 14.2 },
    { code: "000932.SH", name: "新能源电池", rate: 9.8 },
    { code: "000990.SH", name: "有色金属", rate: 6.45 },
    { code: "000989.SH", name: "智能汽车", rate: 4.9 },
    { code: "000992.SH", name: "证券保险", rate: 2.75 },
    { code: "000986.SH", name: "高端制造", rate: 1.82 },
    { code: "000994.SH", name: "家用电器", rate: 0.65 },
    { code: "000993.SH", name: "消费白酒", rate: -1.2 },
    { code: "000995.SH", name: "银行", rate: -2.4 },
    { code: "000996.SH", name: "公用事业", rate: -4.1 },
    { code: "000997.SH", name: "半导体设备", rate: -5.3 },
    { code: "000998.SH", name: "煤炭电力", rate: -6.85 },
  ],
}

function heatTier(rate: number, scale = 1): string {
  if (Math.abs(rate) < 0.005) return "flat"
  const a = Math.abs(rate) / scale
  const prefix = rate > 0 ? "up" : "down"
  if (a >= 3.5) return `${prefix}-3`
  if (a >= 1.5) return `${prefix}-2`
  return `${prefix}-1`
}

function rateClass(v: number): string {
  if (v > 0) return "vwl-up"
  if (v < 0) return "vwl-down"
  return "vwl-flat"
}

function fmtSigned(v: number, suffix = ""): string {
  if (v > 0) return `+${v.toFixed(2)}${suffix}`
  return `${v.toFixed(2)}${suffix}`
}

/** 微缩两日分时火花图（用于列表行） */
function MiniSpark({ points, rate }: { points: number[]; rate: number }) {
  const color = rate > 0 ? "var(--vwl-up)" : rate < 0 ? "var(--vwl-down)" : "var(--vwl-muted)"
  const step = 64 / (points.length - 1)
  const d = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${(i * step).toFixed(1)},${(24 - (p / 100) * 20).toFixed(1)}`)
    .join(" ")
  return (
    <svg width="64" height="22" viewBox="0 0 64 24" className="inline-block align-middle">
      <line x1="0" y1="13" x2="64" y2="13" stroke="var(--vwl-bar-border)" strokeDasharray="2 2" strokeWidth="1" />
      <path d={d} fill="none" stroke={color} strokeWidth="1.4" strokeLinejoin="round" />
    </svg>
  )
}

/** 高保真 SVG 分时图（价格蓝线 + 均价黄线 + 红绿量柱） */
function IntradaySvg({ up = true, height = 112 }: { up?: boolean; height?: number }) {
  const pts = up
    ? [58, 54, 56, 51, 47, 49, 44, 41, 42, 37, 34, 36, 31, 28, 25, 27, 22, 19, 21, 17]
    : [26, 29, 32, 30, 36, 40, 39, 45, 48, 46, 52, 55, 53, 58, 61, 59, 64, 67, 65, 70]
  const vwap = pts.map((v, i) => Math.round(pts.slice(0, i + 1).reduce((a, b) => a + b, 0) / (i + 1)))
  const w = 240
  const step = w / (pts.length - 1)
  const line = pts.map((y, i) => `${i === 0 ? "M" : "L"}${(i * step).toFixed(1)},${y}`).join(" ")
  const area = `${line} L${w},78 L0,78 Z`
  const vwapLine = vwap.map((y, i) => `${i === 0 ? "M" : "L"}${(i * step).toFixed(1)},${y}`).join(" ")
  return (
    <svg viewBox="0 0 240 104" preserveAspectRatio="none" style={{ width: "100%", height, display: "block" }}>
      <defs>
        <linearGradient id={`ig-${up ? "u" : "d"}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--vwl-brand)" stopOpacity="0.18" />
          <stop offset="100%" stopColor="var(--vwl-brand)" stopOpacity="0" />
        </linearGradient>
      </defs>
      {[20, 44, 68].map((y) => (
        <line key={y} x1="0" y1={y} x2="240" y2={y} stroke="var(--vwl-row-border)" strokeWidth="1" />
      ))}
      <line x1="0" y1="48" x2="240" y2="48" stroke="var(--vwl-muted)" strokeOpacity="0.38" strokeDasharray="3 3" strokeWidth="1" />
      <path d={area} fill={`url(#ig-${up ? "u" : "d"})`} />
      <path d={vwapLine} fill="none" stroke="var(--vwl-vwap)" strokeWidth="1.2" />
      <path d={line} fill="none" stroke="var(--vwl-brand)" strokeWidth="1.6" />
      {pts.map((y, i) => {
        const rise = i === 0 ? up : y <= pts[i - 1]!
        const vh = 6 + ((i * 7 + 5) % 14)
        return (
          <rect
            key={i}
            x={i * step - 2}
            y={102 - vh}
            width="4.5"
            height={vh}
            fill={rise ? "var(--vwl-up)" : "var(--vwl-down)"}
            opacity="0.72"
          />
        )
      })}
    </svg>
  )
}

/** 高保真 SVG K 线图（含红阳/绿阴蜡烛、均线与成交量） */
function CandleSvg({
  height = 112,
  seed = 1,
  detailed = false,
}: {
  height?: number
  seed?: number
  detailed?: boolean
}) {
  const count = detailed ? 32 : 18
  const candles = Array.from({ length: count }, (_, i) => {
    const wave = Math.sin((i + seed * 2) * 0.45) * 14 + Math.cos((i + seed) * 0.25) * 10
    const trend = -i * (detailed ? 0.85 : 1.1)
    const base = 58 + wave + trend * 0.55
    const up = (i * 3 + seed) % 5 !== 0 && (i + seed) % 3 !== 1
    const body = 5 + ((i * 5 + seed * 3) % 11)
    const open = up ? base + body * 0.5 : base - body * 0.5
    const close = up ? base - body * 0.5 : base + body * 0.5
    const high = Math.min(open, close) - (3 + ((i * 2 + seed) % 6))
    const low = Math.max(open, close) + (3 + ((i * 3 + seed) % 5))
    const vol = 6 + ((i * 11 + seed * 7) % 18)
    return { open, close, high, low, up, vol }
  })
  const w = detailed ? 420 : 240
  const step = w / count
  const ma5 = candles.map((c, i) => `${i === 0 ? "M" : "L"}${(i * step + step / 2).toFixed(1)},${(c.close - 2).toFixed(1)}`).join(" ")
  const ma10 = candles.map((c, i) => `${i === 0 ? "M" : "L"}${(i * step + step / 2).toFixed(1)},${(c.close + 5).toFixed(1)}`).join(" ")
  const ma20 = candles.map((c, i) => `${i === 0 ? "M" : "L"}${(i * step + step / 2).toFixed(1)},${(c.close + 11).toFixed(1)}`).join(" ")

  return (
    <svg
      viewBox={`0 0 ${w} ${detailed ? 176 : 104}`}
      preserveAspectRatio="none"
      style={{ width: "100%", height, display: "block" }}
    >
      {(detailed ? [26, 56, 86, 116] : [22, 46, 70]).map((y) => (
        <line key={y} x1="0" y1={y} x2={w} y2={y} stroke="var(--vwl-row-border)" strokeWidth="1" />
      ))}
      <path d={ma20} fill="none" stroke="var(--vwl-ma20)" strokeWidth="1" opacity="0.85" />
      <path d={ma10} fill="none" stroke="var(--vwl-ma10)" strokeWidth="1.1" opacity="0.9" />
      <path d={ma5} fill="none" stroke="var(--vwl-ma5)" strokeWidth="1.2" />
      {candles.map((c, i) => {
        const cx = i * step + step / 2
        const color = c.up ? "var(--vwl-up)" : "var(--vwl-down)"
        const top = Math.min(c.open, c.close)
        const h = Math.max(2, Math.abs(c.close - c.open))
        const volBase = detailed ? 168 : 102
        return (
          <g key={i}>
            <line x1={cx} y1={c.high} x2={cx} y2={c.low} stroke={color} strokeWidth="1.1" />
            <rect x={cx - step * 0.28} y={top} width={step * 0.56} height={h} fill={color} rx="0.5" />
            <rect x={cx - step * 0.26} y={volBase - c.vol} width={step * 0.52} height={c.vol} fill={color} opacity="0.65" />
          </g>
        )
      })}
      {detailed && (
        <>
          {/* 模拟画线趋势线 */}
          <line x1="68" y1="88" x2="356" y2="34" stroke="var(--vwl-brand)" strokeWidth="1.3" strokeDasharray="4 3" />
          <circle cx="68" cy="88" r="2.8" fill="var(--vwl-page-bg)" stroke="var(--vwl-brand)" strokeWidth="1.4" />
          <circle cx="356" cy="34" r="2.8" fill="var(--vwl-page-bg)" stroke="var(--vwl-brand)" strokeWidth="1.4" />
          {/* 除权标记 */}
          <circle cx="242" cy="116" r="6" fill="var(--vwl-brand-soft)" stroke="var(--vwl-brand)" strokeWidth="1" />
          <text x="242" y="119.5" textAnchor="middle" fontSize="8" fill="var(--vwl-brand)" fontWeight="600">权</text>
        </>
      )}
    </svg>
  )
}

export function WatchlistMockWindow({
  variant,
  scene,
  onSelectScene,
}: {
  variant: WatchlistSliceVariant
  scene: WatchlistSliceSceneId
  onSelectScene?: (scene: WatchlistSliceSceneId) => void
}) {
  const [selectedSymbol, setSelectedSymbol] = useState("300750.SZ")
  const [activeGroup, setActiveGroup] = useState("all")
  const [activePreset, setActivePreset] = useState("primary")
  const [heatCol, setHeatCol] = useState<string | null>(null)
  const [searchFocused, setSearchFocused] = useState(false)
  const [syncOpen, setSyncOpen] = useState(false)
  const [detailPeriod, setDetailPeriod] = useState("1d")
  const [overlay, setOverlay] = useState("MA")
  const [subPane, setSubPane] = useState("MACD")
  const [profitMetric, setProfitMetric] = useState<"net" | "rev">("net")
  const [asideTab, setAsideTab] = useState<"basic" | "news" | "dividends">("basic")
  const [watchedDetail, setWatchedDetail] = useState(true)
  const [marketPeriod, setMarketPeriod] = useState<"day" | "day5" | "day20">("day")
  const [selectedSector, setSelectedSector] = useState("000932.SH")
  const [cardInterval, setCardInterval] = useState<"intraday" | "1d" | "1w" | "1mo">("1d")
  const [miniSelected, setMiniSelected] = useState("300750.SZ")

  const currentStock = WATCH_ROWS.find((r) => r.symbol === selectedSymbol) ?? WATCH_ROWS[0]!
  const sectors = SECTORS_BY_PERIOD[marketPeriod]
  const currentSector = sectors.find((s) => s.code === selectedSector) ?? sectors[0]!

  const moduleActive = scene === "market" ? "market" : scene === "primary-split" ? "home" : null

  return (
    <div className="vwl-root" data-variant={variant}>
      <div className="vwl-window">
        {/* 全宽顶栏：左窗控 + 「自选 | 市场」分段 + 个股详情浮起标签 + 右侧实时行情同步状态 */}
        <header className="vwl-titlebar">
          <div className="vwl-traffic" aria-hidden="true">
            <span className="vwl-dot is-red" />
            <span className="vwl-dot is-yellow" />
            <span className="vwl-dot is-green" />
          </div>
          <div className="vwl-win-nav">
            <button type="button" className="vwl-win-btn" aria-label="收起侧栏">
              <IconLayoutSidebarLeftCollapse size={16} stroke={1.7} />
            </button>
            <button type="button" className="vwl-win-btn" aria-label="后退">
              <IconArrowLeft size={15} stroke={1.7} />
            </button>
            <button type="button" className="vwl-win-btn" aria-label="前进" disabled>
              <IconArrowRight size={15} stroke={1.7} />
            </button>
          </div>

          <div className="vwl-topbar-main">
            <div className="vwl-module-seg" role="radiogroup" aria-label="自选与市场切换">
              <button
                type="button"
                className={`vwl-module-seg-btn ${moduleActive === "home" ? "is-active" : ""}`}
                onClick={() => onSelectScene?.("primary-split")}
              >
                我的自选
              </button>
              <button
                type="button"
                className={`vwl-module-seg-btn ${moduleActive === "market" ? "is-active" : ""}`}
                onClick={() => onSelectScene?.("market")}
              >
                市场
              </button>
            </div>

            <span className="vwl-topbar-sep" aria-hidden="true" />

            <div className="vwl-stock-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                className={`vwl-stock-tab ${scene === "detail" ? "is-active" : ""}`}
                onClick={() => onSelectScene?.("detail")}
              >
                <span>宁德时代</span>
                <span className="vwl-stock-tab-close">
                  <IconX size={11} />
                </span>
              </button>
              <button
                type="button"
                role="tab"
                className="vwl-stock-tab"
                onClick={() => onSelectScene?.("detail")}
              >
                <span>贵州茅台</span>
                <span className="vwl-stock-tab-close">
                  <IconX size={11} />
                </span>
              </button>
            </div>

            {/* 实时行情同步状态触发器与浮层 */}
            <div className="vwl-sync-wrap">
              <button
                type="button"
                className="vwl-sync-btn"
                onClick={() => setSyncOpen((v) => !v)}
              >
                <span className="vwl-sync-dot-wrap" aria-hidden="true">
                  <span className="vwl-sync-pulse" />
                  <span className="vwl-sync-dot" />
                </span>
                <span>实时 14:52:08</span>
              </button>
              {syncOpen && (
                <div className="vwl-sync-popover">
                  <div className="flex items-center justify-between gap-2 pb-2" style={{ borderBottom: "1px solid var(--vwl-bar-border)" }}>
                    <div className="flex items-center gap-1.5 font-medium">
                      <span className="vwl-sync-dot" />
                      <span>盘中实时推送</span>
                    </div>
                    <span className="rounded-full px-2 py-0.5 text-[10px]" style={{ background: "var(--vwl-row-hover)", color: "var(--vwl-muted)" }}>
                      沪深交易中
                    </span>
                  </div>
                  <div className="mt-2 space-y-1.5 text-[11.5px]">
                    <div className="flex justify-between">
                      <span style={{ color: "var(--vwl-muted)" }}>最近同步</span>
                      <span className="font-mono">2026-12-09 14:52:08</span>
                    </div>
                    <div className="flex justify-between">
                      <span style={{ color: "var(--vwl-muted)" }}>行情通道</span>
                      <span>实时流 + 周期校准</span>
                    </div>
                  </div>
                  <div className="mt-2.5 flex items-center justify-between pt-2" style={{ borderTop: "1px solid var(--vwl-bar-border)" }}>
                    <span className="text-[11px]" style={{ color: "var(--vwl-muted)" }}>行情与服务器同步</span>
                    <button
                      type="button"
                      className="vwl-mini-btn"
                      style={{ border: "1px solid var(--vwl-bar-border)" }}
                      onClick={() => setSyncOpen(false)}
                    >
                      <IconRefresh size={12} />
                      刷新
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* 主体区：左侧 03 单侧栏 + 右侧纯白独立圆角主画布 */}
        <div className="vwl-body">
          <aside className="vwl-sidebar">
            <button type="button" className="vwl-nav-item">
              <IconMessagePlus size={16} stroke={1.7} />
              <span>新对话</span>
            </button>
            <button type="button" className="vwl-nav-item">
              <IconPlug size={16} stroke={1.7} />
              <span>插件</span>
            </button>
            <button type="button" className="vwl-nav-item">
              <IconClock size={16} stroke={1.7} />
              <span>定时任务</span>
            </button>
            <button type="button" className="vwl-nav-item is-active">
              <IconGraph size={16} stroke={1.8} />
              <span>自选</span>
            </button>

            <div className="vwl-nav-section">最近对话</div>
            <div className="vwl-chat-item">宁德时代 Q3 毛利率拆解</div>
            <div className="vwl-chat-item">高股息红利低波组合回测</div>
            <div className="vwl-chat-item">半导体设备板块景气度对比</div>
            <div className="vwl-chat-item">每日 A 股收盘复盘纪要</div>

            <div className="vwl-sidebar-foot">
              <span className="vwl-avatar">张</span>
              <span className="flex-1 truncate text-[12.5px] font-medium">张尧</span>
              <button type="button" className="vwl-win-btn" aria-label="设备">
                <IconDevices size={15} stroke={1.7} />
              </button>
              <button type="button" className="vwl-win-btn" aria-label="设置">
                <IconSettings size={15} stroke={1.7} />
              </button>
            </div>
          </aside>

          <main className="vwl-canvas">
            {/* ── 场景 1：自选 · 主分栏看盘 ── */}
            {scene === "primary-split" && (
              <>
                <div className="vwl-toolbar">
                  <div className="vwl-search-wrap">
                    <div className={`vwl-search-box ${searchFocused ? "is-focused" : ""}`}>
                      <IconSearch size={13} style={{ color: "var(--vwl-faint)", flexShrink: 0 }} />
                      <input
                        className="vwl-search-input"
                        placeholder="搜索代码、简称或拼音"
                        onFocus={() => setSearchFocused(true)}
                        onBlur={() => setTimeout(() => setSearchFocused(false), 160)}
                        readOnly
                      />
                    </div>
                    {searchFocused && (
                      <div className="vwl-search-popover">
                        {[
                          { name: "寒武纪-U", symbol: "688256.SH", added: false },
                          { name: "宁德时代", symbol: "300750.SZ", added: true },
                          { name: "立讯精密", symbol: "002475.SZ", added: false },
                        ].map((item, idx) => (
                          <div key={item.symbol} className={`vwl-search-item ${idx === 0 ? "is-active" : ""}`}>
                            <div>
                              <div className="font-medium">{item.name}</div>
                              <div className="font-mono text-[11px]" style={{ color: "var(--vwl-muted)" }}>{item.symbol}</div>
                            </div>
                            <span className={`vwl-watch-split ${item.added ? "is-added" : ""}`}>
                              <button type="button" className="vwl-watch-main">
                                {item.added ? <IconCheck size={11} /> : <IconPlus size={11} />}
                                <span>{item.added ? "已自选" : "加自选"}</span>
                              </button>
                              <button type="button" className="vwl-watch-drop" aria-label="选分组">
                                <IconChevronDown size={11} />
                              </button>
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* 5 个布局预设 */}
                  <div className="vwl-preset-group" role="group" aria-label="布局预设">
                    {PRESET_ICONS.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className={`vwl-icon-btn ${activePreset === p.id ? "is-active" : ""}`}
                        title={p.label}
                        onClick={() => setActivePreset(p.id)}
                      >
                        <svg width="15" height="13" viewBox="0 0 28 24" fill="none" stroke="currentColor" strokeWidth="2.1">
                          <rect x="1" y="3" width="26" height="18" rx="1.5" />
                          <path d={p.path} />
                        </svg>
                      </button>
                    ))}
                  </div>

                  <button
                    type="button"
                    className="vwl-icon-btn"
                    title="小窗盯盘"
                    onClick={() => onSelectScene?.("mini-and-card")}
                  >
                    <IconPictureInPicture size={15} stroke={1.7} />
                  </button>
                  <button type="button" className="vwl-icon-btn" title="列管理">
                    <IconAdjustmentsHorizontal size={15} stroke={1.7} />
                  </button>

                  <div className="ml-auto flex items-center gap-1">
                    <button type="button" className="vwl-mini-btn">前复权</button>
                    <button type="button" className="vwl-mini-btn">KLineChart</button>
                    <button type="button" className="vwl-mini-btn">
                      <IconAdjustmentsHorizontal size={13} />
                      <span>MA · VOL</span>
                    </button>
                  </div>
                </div>

                {/* 分组条 */}
                <div className="vwl-group-bar">
                  {[
                    { id: "all", label: "全部" },
                    { id: "core", label: "核心白马" },
                    { id: "semi", label: "半导体" },
                    { id: "div", label: "红利低波" },
                  ].map((g) => (
                    <button
                      key={g.id}
                      type="button"
                      className={`vwl-mini-btn ${activeGroup === g.id ? "is-active" : ""}`}
                      onClick={() => setActiveGroup(g.id)}
                    >
                      {g.label}
                    </button>
                  ))}
                  <button type="button" className="vwl-icon-btn" aria-label="新建分组">
                    <IconPlus size={14} />
                  </button>
                  <div className="ml-auto">
                    <button type="button" className="vwl-mini-btn">
                      <IconListCheck size={13} />
                      <span>批量管理</span>
                    </button>
                  </div>
                </div>

                {/* 左右主分栏：高密度行情表 + 拖拽槽 + 四周期分格图 */}
                <div className="vwl-split">
                  <div className="vwl-table-pane">
                    <table
                      className="vwl-table"
                      data-heat-col={heatCol ?? undefined}
                      onPointerLeave={() => setHeatCol(null)}
                    >
                      <thead>
                        <tr>
                          <th style={{ width: 68 }}>代码</th>
                          <th style={{ width: 82 }}>名称</th>
                          <th style={{ width: 70 }}>现价</th>
                          <th
                            style={{ width: 76 }}
                            onPointerEnter={() => setHeatCol("change")}
                          >
                            <span className="inline-flex items-center gap-0.5" style={{ color: "var(--vwl-fg)" }}>
                              涨跌幅
                              <IconArrowDown size={11} />
                            </span>
                          </th>
                          <th style={{ width: 76, textAlign: "center" }}>两日分时</th>
                          <th style={{ width: 72 }}>成交额</th>
                          <th style={{ width: 62 }}>换手</th>
                          <th
                            style={{ width: 68 }}
                            onPointerEnter={() => setHeatCol("day5")}
                          >
                            5日
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {WATCH_ROWS.map((row) => {
                          const active = row.symbol === selectedSymbol
                          return (
                            <tr
                              key={row.symbol}
                              className={active ? "is-active" : ""}
                              onClick={() => setSelectedSymbol(row.symbol)}
                              onDoubleClick={() => onSelectScene?.("detail")}
                            >
                              <td><span className="vwl-code">{row.code}</span></td>
                              <td><span className="vwl-name">{row.name}</span></td>
                              <td className={rateClass(row.rate)} style={{ fontWeight: 550 }}>{row.close.toFixed(2)}</td>
                              <td
                                data-col="change"
                                data-tier={heatTier(row.rate)}
                                className={rateClass(row.rate)}
                                style={{ fontWeight: 550 }}
                                onPointerEnter={() => setHeatCol("change")}
                              >
                                {fmtSigned(row.rate, "%")}
                              </td>
                              <td style={{ textAlign: "center" }}>
                                <MiniSpark points={row.spark} rate={row.rate} />
                              </td>
                              <td>{row.turnover}</td>
                              <td style={{ color: "var(--vwl-muted)" }}>{row.turnoverRate}</td>
                              <td
                                data-col="day5"
                                data-tier={heatTier(row.day5, 1.5)}
                                className={rateClass(row.day5)}
                                onPointerEnter={() => setHeatCol("day5")}
                              >
                                {fmtSigned(row.day5, "%")}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>

                  <div className="vwl-gutter" aria-hidden="true">
                    <button type="button" className="vwl-gutter-btn" tabIndex={-1}>
                      <IconChevronRight size={10} />
                    </button>
                  </div>

                  {/* 四周期分格图 */}
                  <div className="vwl-quad-pane">
                    <section className="vwl-quad-cell">
                      <div className="vwl-chart-head">
                        <span className="font-semibold">{currentStock.name} <span style={{ color: "var(--vwl-muted)", fontWeight: 430 }}>分时</span></span>
                        <span className={rateClass(currentStock.rate)}>
                          {currentStock.close.toFixed(2)} ({fmtSigned(currentStock.rate, "%")})
                        </span>
                      </div>
                      <div className="flex-1 min-h-0 flex items-center">
                        <IntradaySvg up={currentStock.rate >= 0} height={196} />
                      </div>
                    </section>
                    <section className="vwl-quad-cell">
                      <div className="vwl-chart-head">
                        <span className="font-semibold">{currentStock.name} <span className="vwl-up">周K</span> <span style={{ color: "var(--vwl-muted)", fontWeight: 430 }}>前复权</span></span>
                        <span style={{ color: "var(--vwl-ma5)" }}>MA5 259.4</span>
                      </div>
                      <div className="flex-1 min-h-0 flex items-center">
                        <CandleSvg height={196} seed={2} />
                      </div>
                    </section>
                    <section className="vwl-quad-cell">
                      <div className="vwl-chart-head">
                        <span className="font-semibold">{currentStock.name} <span className="vwl-up">日K</span> <span style={{ color: "var(--vwl-muted)", fontWeight: 430 }}>前复权</span></span>
                        <span style={{ color: "var(--vwl-ma10)" }}>MA10 254.1</span>
                      </div>
                      <div className="flex-1 min-h-0 flex items-center">
                        <CandleSvg height={196} seed={5} />
                      </div>
                    </section>
                    <section className="vwl-quad-cell">
                      <div className="vwl-chart-head">
                        <span className="font-semibold">{currentStock.name} <span className="vwl-up">月K</span> <span style={{ color: "var(--vwl-muted)", fontWeight: 430 }}>前复权</span></span>
                        <span style={{ color: "var(--vwl-ma20)" }}>MA20 231.8</span>
                      </div>
                      <div className="flex-1 min-h-0 flex items-center">
                        <CandleSvg height={196} seed={8} />
                      </div>
                    </section>
                  </div>
                </div>
              </>
            )}

            {/* ── 场景 2：个股详情 · K 线画线与五档盘口 ── */}
            {scene === "detail" && (
              <div className="vwl-split">
                <div className="vwl-detail-left">
                  <div className="vwl-period-row">
                    {[
                      { id: "intraday", label: "分时" },
                      { id: "multi", label: "多日" },
                      { id: "5m", label: "5分" },
                      { id: "15m", label: "15分" },
                      { id: "60m", label: "60分" },
                      { id: "1d", label: "日K" },
                      { id: "1w", label: "周K" },
                      { id: "1mo", label: "月K" },
                    ].map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className={`vwl-mini-btn ${detailPeriod === p.id ? "is-active" : ""}`}
                        onClick={() => setDetailPeriod(p.id)}
                      >
                        {p.label}
                      </button>
                    ))}
                    <div className="ml-auto flex items-center gap-1">
                      <button type="button" className="vwl-mini-btn">前复权</button>
                      <button type="button" className="vwl-mini-btn">KLineChart</button>
                    </div>
                  </div>

                  {/* K 线头部数值条 */}
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 py-1 text-[11px] tabular-nums">
                    <span className="font-semibold">宁德时代 300750</span>
                    <span className="vwl-up">开 259.60</span>
                    <span className="vwl-up">高 270.10</span>
                    <span className="vwl-down">低 258.20</span>
                    <span className="vwl-up">收 268.40 (+3.82%)</span>
                    <span style={{ color: "var(--vwl-ma5)" }}>MA5 260.22</span>
                    <span style={{ color: "var(--vwl-ma10)" }}>MA10 254.80</span>
                    <span style={{ color: "var(--vwl-ma20)" }}>MA20 246.15</span>
                  </div>

                  <div className="vwl-detail-stage">
                    {/* 左侧画线工具栏 */}
                    <div className="vwl-draw-bar" role="toolbar" aria-label="画线工具">
                      {[IconMinus, IconArrowsDiagonal, IconLine, IconEqual, IconChartDots, IconMathFunction, IconRectangle].map(
                        (Icon, idx) => (
                          <button
                            key={idx}
                            type="button"
                            className={`vwl-icon-btn ${idx === 1 ? "is-active" : ""}`}
                            style={{ width: 24, height: 24 }}
                          >
                            <Icon size={14} stroke={1.7} />
                          </button>
                        ),
                      )}
                      <div className="my-1 h-px w-4" style={{ background: "var(--vwl-bar-border)" }} />
                      {[IconMagnet, IconLock, IconEye, IconTrash, IconArrowBackUp, IconArrowForwardUp].map(
                        (Icon, idx) => (
                          <button key={idx} type="button" className="vwl-icon-btn" style={{ width: 24, height: 24 }}>
                            <Icon size={13} stroke={1.7} />
                          </button>
                        ),
                      )}
                    </div>

                    <div className="flex-1 min-w-0 flex flex-col justify-center">
                      {detailPeriod === "intraday" ? (
                        <IntradaySvg up height={390} />
                      ) : (
                        <CandleSvg height={390} seed={3} detailed />
                      )}
                    </div>
                  </div>

                  {/* 底部指标微轨 OptionBar */}
                  <div className="vwl-option-row">
                    <div className="vwl-optionbar" role="group" aria-label="主图叠加">
                      {["MA", "EMA", "BOLL", "SAR"].map((opt) => (
                        <button
                          key={opt}
                          type="button"
                          className={`vwl-optionbar-item ${overlay === opt ? "is-selected" : ""}`}
                          onClick={() => setOverlay(opt)}
                        >
                          {opt}
                        </button>
                      ))}
                    </div>
                    <div className="vwl-optionbar" role="group" aria-label="副图指标">
                      {["VOL", "MACD", "KDJ", "RSI", "WR"].map((opt) => (
                        <button
                          key={opt}
                          type="button"
                          className={`vwl-optionbar-item ${subPane === opt ? "is-selected" : ""}`}
                          onClick={() => setSubPane(opt)}
                        >
                          {opt}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="vwl-gutter" aria-hidden="true">
                  <button type="button" className="vwl-gutter-btn" tabIndex={-1}>
                    <IconChevronRight size={10} />
                  </button>
                </div>

                {/* 右侧双列盘口与财务资料栏 */}
                <aside className="vwl-aside">
                  <header className="vwl-quote-header">
                    <div>
                      <div className="flex items-baseline gap-2">
                        <strong className="vwl-price-big vwl-up">268.40</strong>
                        <span className="vwl-up text-[12px] font-medium tabular-nums">+9.88 +3.82%</span>
                      </div>
                      <p className="mt-0.5 text-[10.5px] tabular-nums" style={{ color: "var(--vwl-muted)" }}>
                        2026-12-09 14:52:08 · 交易中
                      </p>
                    </div>
                    <div className="flex items-start gap-2">
                      <span className={`vwl-watch-split ${watchedDetail ? "is-added" : ""}`}>
                        <button
                          type="button"
                          className="vwl-watch-main"
                          onClick={() => setWatchedDetail((v) => !v)}
                        >
                          {watchedDetail ? <IconCheck size={11} /> : <IconPlus size={11} />}
                          <span>{watchedDetail ? "已自选" : "加自选"}</span>
                        </button>
                        <button type="button" className="vwl-watch-drop" aria-label="选择分组">
                          <IconChevronDown size={11} />
                        </button>
                      </span>
                      <div className="text-right">
                        <div className="text-[15px] font-semibold leading-5">宁德时代</div>
                        <div className="font-mono text-[10.5px]" style={{ color: "var(--vwl-muted)" }}>300750.SZ</div>
                      </div>
                    </div>
                  </header>

                  <div className="vwl-aside-cols">
                    {/* 左列：五档盘口 + 成交 + 估值 */}
                    <div className="vwl-aside-col">
                      <section className="vwl-aside-sec">
                        <div className="mb-1.5 flex justify-between text-[10.5px]" style={{ color: "var(--vwl-muted)" }}>
                          <span>委比 <strong className="vwl-up">+14.6%</strong></span>
                          <span>委差 <strong className="vwl-up">+2,418手</strong></span>
                        </div>
                        <div className="space-y-0.5">
                          {ASKS.map((r) => (
                            <div key={r.label} className="vwl-depth-row">
                              <span className="vwl-depth-bar is-ask" style={{ width: `${Math.round(r.pct * 0.56)}%` }} />
                              <span style={{ color: "var(--vwl-muted)" }}>{r.label}</span>
                              <span className="text-right vwl-up">{r.price}</span>
                              <span className="text-right">{r.amount}</span>
                            </div>
                          ))}
                        </div>
                        <div className="my-1.5 h-px" style={{ background: "var(--vwl-bar-border)" }} />
                        <div className="space-y-0.5">
                          {BIDS.map((r) => (
                            <div key={r.label} className="vwl-depth-row">
                              <span className="vwl-depth-bar is-bid" style={{ width: `${Math.round(r.pct * 0.56)}%` }} />
                              <span style={{ color: "var(--vwl-muted)" }}>{r.label}</span>
                              <span className="text-right vwl-up">{r.price}</span>
                              <span className="text-right">{r.amount}</span>
                            </div>
                          ))}
                        </div>
                      </section>

                      <section className="vwl-aside-sec">
                        <div className="vwl-kv-grid">
                          {[
                            ["今开", "259.60", "vwl-up"],
                            ["昨收", "258.52", ""],
                            ["最高", "270.10", "vwl-up"],
                            ["最低", "258.20", "vwl-down"],
                            ["换手率", "1.42%", ""],
                            ["量比", "1.38", "vwl-up"],
                            ["成交额", "84.62亿", ""],
                            ["振幅", "4.60%", ""],
                          ].map(([k, v, cls]) => (
                            <div key={k} className="vwl-kv">
                              <span className="vwl-kv-k">{k}</span>
                              <span className={cls}>{v}</span>
                            </div>
                          ))}
                        </div>
                      </section>

                      <section className="vwl-aside-sec">
                        <div className="vwl-kv-grid is-single">
                          {[
                            ["PE(TTM)", "22.84"],
                            ["PB", "4.62"],
                            ["总市值", "1.18万亿"],
                            ["流通市值", "1.04万亿"],
                            ["股息率", "1.88%"],
                            ["EPS", "11.75"],
                          ].map(([k, v]) => (
                            <div key={k} className="vwl-kv">
                              <span className="vwl-kv-k">{k}</span>
                              <span>{v}</span>
                            </div>
                          ))}
                        </div>
                      </section>
                    </div>

                    {/* 右列：区间涨幅 + 财务指标 + 净利柱图 + 底部 Tab */}
                    <div className="vwl-aside-col">
                      <section className="vwl-aside-sec">
                        <div className="vwl-kv-grid">
                          {[
                            ["5日", "+6.45%", "vwl-up"],
                            ["20日", "+11.20%", "vwl-up"],
                            ["60日", "+18.64%", "vwl-up"],
                            ["年初", "+31.40%", "vwl-up"],
                            ["52周高", "274.80", ""],
                            ["52周低", "178.50", ""],
                          ].map(([k, v, cls]) => (
                            <div key={k} className="vwl-kv">
                              <span className="vwl-kv-k">{k}</span>
                              <span className={cls}>{v}</span>
                            </div>
                          ))}
                        </div>
                      </section>

                      <section className="vwl-aside-sec">
                        <div className="mb-1 flex items-center gap-1">
                          <button
                            type="button"
                            className={`vwl-mini-btn ${profitMetric === "net" ? "is-active" : ""}`}
                            style={{ height: 22, padding: "0 7px", fontSize: 11 }}
                            onClick={() => setProfitMetric("net")}
                          >
                            净利润
                          </button>
                          <button
                            type="button"
                            className={`vwl-mini-btn ${profitMetric === "rev" ? "is-active" : ""}`}
                            style={{ height: 22, padding: "0 7px", fontSize: 11 }}
                            onClick={() => setProfitMetric("rev")}
                          >
                            营收
                          </button>
                        </div>
                        <div className="vwl-bars">
                          {(profitMetric === "net"
                            ? [
                                { y: "23年", v: "441亿", h: 70, interim: false },
                                { y: "24年", v: "507亿", h: 84, interim: false },
                                { y: "25年", v: "582亿", h: 96, interim: false },
                                { y: "26Q3", v: "468亿", h: 76, interim: true },
                              ]
                            : [
                                { y: "23年", v: "4009亿", h: 82, interim: false },
                                { y: "24年", v: "3620亿", h: 74, interim: false },
                                { y: "25年", v: "4380亿", h: 92, interim: false },
                                { y: "26Q3", v: "3510亿", h: 72, interim: true },
                              ]
                          ).map((b) => (
                            <div key={b.y} className="vwl-bar-col">
                              <span className="text-[10px]" style={{ color: "var(--vwl-muted)" }}>{b.v}</span>
                              <div className={`vwl-bar-fill ${b.interim ? "is-interim" : ""}`} style={{ height: `${b.h * 0.48}px` }} />
                              <span className="text-[10px]" style={{ color: "var(--vwl-muted)" }}>{b.y}</span>
                            </div>
                          ))}
                        </div>
                      </section>

                      <section className="vwl-aside-sec">
                        <div className="space-y-1">
                          {[
                            ["最新报告期", "2026 三季报"],
                            ["归母净利同比", "+19.42%"],
                            ["毛利率", "27.86%"],
                            ["资产负债率", "62.14%"],
                            ["所属行业", "电力设备 · 电池"],
                          ].map(([k, v]) => (
                            <div key={k} className="vwl-kv">
                              <span className="vwl-kv-k">{k}</span>
                              <span>{v}</span>
                            </div>
                          ))}
                        </div>
                      </section>

                      <div className="vwl-aside-tabs">
                        {(
                          [
                            ["basic", "基本"],
                            ["news", "资讯"],
                            ["dividends", "分红"],
                          ] as const
                        ).map(([id, label]) => (
                          <button
                            key={id}
                            type="button"
                            className={`vwl-mini-btn ${asideTab === id ? "is-active" : ""}`}
                            onClick={() => setAsideTab(id)}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </aside>
              </div>
            )}

            {/* ── 场景 3：市场 · 行业热力与指数分栏 ── */}
            {scene === "market" && (
              <>
                <div className="vwl-group-bar">
                  <button type="button" className="vwl-mini-btn">综合</button>
                  <button type="button" className="vwl-mini-btn">指数</button>
                  <button type="button" className="vwl-mini-btn is-active">行业与主题指数</button>
                  <div className="ml-auto flex items-center gap-1">
                    {(
                      [
                        ["day", "当日"],
                        ["day5", "5日"],
                        ["day20", "20日"],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        className={`vwl-mini-btn ${marketPeriod === id ? "is-active" : ""}`}
                        onClick={() => setMarketPeriod(id)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="vwl-split">
                  <div className="flex-1 min-w-0 overflow-y-auto p-3 space-y-4">
                    <section>
                      <div className="mb-2 flex items-center justify-between">
                        <h3 className="text-[12px] font-medium" style={{ color: "var(--vwl-muted)" }}>
                          核心行业与景气赛道（点击切换右区走势与成分股）
                        </h3>
                      </div>
                      <div className="vwl-sector-grid">
                        {sectors.map((s) => (
                          <button
                            key={s.code}
                            type="button"
                            data-tier={heatTier(s.rate, marketPeriod === "day" ? 0.8 : marketPeriod === "day5" ? 2 : 3.5)}
                            className={`vwl-sector-block ${selectedSector === s.code ? "is-selected" : ""}`}
                            onClick={() => setSelectedSector(s.code)}
                          >
                            <span className="vwl-sector-name truncate">{s.name}</span>
                            <span className="vwl-sector-val">{fmtSigned(s.rate, "%")}</span>
                          </button>
                        ))}
                      </div>
                    </section>

                    <section>
                      <h3 className="mb-1.5 text-[12px] font-medium" style={{ color: "var(--vwl-muted)" }}>
                        重点宽基指数
                      </h3>
                      <table className="vwl-table is-name-first">
                        <thead>
                          <tr>
                            <th>名称</th>
                            <th>最新</th>
                            <th>涨跌额</th>
                            <th>涨跌幅</th>
                            <th>成交额</th>
                            <th>年初至今</th>
                          </tr>
                        </thead>
                        <tbody>
                          {[
                            { name: "上证指数", close: "3,418.62", chg: "+31.44", rate: 0.93, turn: "5,412亿", ytd: 12.6 },
                            { name: "沪深300", close: "4,082.15", chg: "+48.20", rate: 1.19, turn: "3,280亿", ytd: 15.1 },
                            { name: "创业板指", close: "2,296.48", chg: "+49.85", rate: 2.22, turn: "3,914亿", ytd: 21.8 },
                            { name: "科创50", close: "1,012.34", chg: "-6.42", rate: -0.63, turn: "1,128亿", ytd: 18.4 },
                          ].map((idx, i) => (
                            <tr key={idx.name} className={i === 2 ? "is-active" : ""}>
                              <td className="vwl-name">{idx.name}</td>
                              <td className={rateClass(idx.rate)}>{idx.close}</td>
                              <td className={rateClass(idx.rate)}>{idx.chg}</td>
                              <td className={rateClass(idx.rate)} style={{ fontWeight: 550 }}>{fmtSigned(idx.rate, "%")}</td>
                              <td>{idx.turn}</td>
                              <td className={rateClass(idx.ytd)}>{fmtSigned(idx.ytd, "%")}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </section>
                  </div>

                  <div className="vwl-gutter" aria-hidden="true">
                    <button type="button" className="vwl-gutter-btn" tabIndex={-1}>
                      <IconChevronRight size={10} />
                    </button>
                  </div>

                  {/* 右区：指数分时 + 精简行情 + 成分股 */}
                  <aside className="vwl-aside" style={{ flexBasis: 368 }}>
                    <header className="vwl-quote-header">
                      <div>
                        <div className="flex items-baseline gap-2">
                          <strong className={`vwl-price-big ${rateClass(currentSector.rate)}`} style={{ fontSize: 20 }}>
                            4,862.30
                          </strong>
                          <span className={`${rateClass(currentSector.rate)} text-[12px] font-medium tabular-nums`}>
                            {fmtSigned(currentSector.rate, "%")}
                          </span>
                        </div>
                        <p className="text-[10.5px]" style={{ color: "var(--vwl-muted)" }}>2026-12-09 14:52:08</p>
                      </div>
                      <div className="text-right">
                        <div className="text-[14px] font-semibold">{currentSector.name}</div>
                        <div className="font-mono text-[10.5px]" style={{ color: "var(--vwl-muted)" }}>{currentSector.code}</div>
                      </div>
                    </header>

                    <div className="p-2" style={{ borderBottom: "1px solid var(--vwl-bar-border)" }}>
                      <IntradaySvg up={currentSector.rate >= 0} height={138} />
                    </div>
                    <div className="p-2" style={{ borderBottom: "1px solid var(--vwl-bar-border)" }}>
                      <div className="mb-1 flex items-center justify-between text-[11px]">
                        <span style={{ color: "var(--vwl-muted)" }}>日K · 前复权</span>
                        <span style={{ color: "var(--vwl-ma5)" }}>MA5 4784.2</span>
                      </div>
                      <CandleSvg height={116} seed={4} />
                    </div>
                    <div className="flex-1 min-h-0 overflow-y-auto px-3 py-2">
                      <div className="mb-1.5 flex items-baseline gap-1.5 text-[11.5px] font-medium">
                        <span>成分股</span>
                        <span className="text-[10.5px] font-normal" style={{ color: "var(--vwl-muted)" }}>前 20 只</span>
                      </div>
                      <div className="space-y-1.5 text-[11.5px] tabular-nums">
                        {WATCH_ROWS.slice(0, 5).map((r) => (
                          <div key={r.symbol} className="flex items-center justify-between gap-2">
                            <span className="truncate font-medium">
                              {r.name} <span className="font-mono text-[10px]" style={{ color: "var(--vwl-muted)" }}>{r.code}</span>
                            </span>
                            <div className="flex items-center gap-3 shrink-0">
                              <span className={rateClass(r.rate)}>{r.close.toFixed(2)}</span>
                              <span className={`${rateClass(r.rate)} w-12 text-right`}>{fmtSigned(r.rate, "%")}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  </aside>
                </div>
              </>
            )}

            {/* ── 场景 4：对话行情卡 + 320px 置顶盯盘小窗 ── */}
            {scene === "mini-and-card" && (
              <div className="vwl-duo-stage">
                {/* 左：对话正文里的 StockCard */}
                <div className="space-y-3">
                  <div className="text-[12px] font-medium" style={{ color: "var(--vwl-muted)" }}>
                    对话流内行情卡片（StockCard）· 对齐 03b 纯白/深石墨 14px 卡片语言
                  </div>
                  <section className="vwl-stock-card">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
                        <div>
                          <div className="text-[14px] font-semibold">宁德时代</div>
                          <div className="text-[11.5px]" style={{ color: "var(--vwl-muted)" }}>300750.SZ · A股</div>
                          <div className="mt-0.5 text-[11px] tabular-nums" style={{ color: "var(--vwl-faint)" }}>
                            数据时间 2026-12-09 14:52:08
                          </div>
                        </div>
                        <div className="flex items-baseline gap-2.5 tabular-nums">
                          <span className="vwl-up text-[22px] font-semibold tracking-tight">268.40</span>
                          <span className="vwl-up text-[13px] font-medium">+9.88</span>
                          <span className="vwl-up text-[13px] font-medium">+3.82%</span>
                        </div>
                      </div>
                      <div className="vwl-card-seg" role="group" aria-label="周期切换">
                        {(
                          [
                            ["intraday", "分时"],
                            ["1d", "日K"],
                            ["1w", "周K"],
                            ["1mo", "月K"],
                          ] as const
                        ).map(([id, label]) => (
                          <button
                            key={id}
                            type="button"
                            className={`vwl-card-seg-btn ${cardInterval === id ? "is-active" : ""}`}
                            onClick={() => setCardInterval(id)}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="my-3 py-2" style={{ borderTop: "1px solid var(--vwl-bar-border)", borderBottom: "1px solid var(--vwl-bar-border)" }}>
                      {cardInterval === "intraday" ? (
                        <IntradaySvg up height={190} />
                      ) : (
                        <CandleSvg height={190} seed={cardInterval === "1d" ? 3 : cardInterval === "1w" ? 6 : 9} />
                      )}
                    </div>

                    <div className="flex flex-wrap gap-x-6 gap-y-1 text-[12px] tabular-nums">
                      <span><span style={{ color: "var(--vwl-muted)" }}>今开 </span>259.60</span>
                      <span><span style={{ color: "var(--vwl-muted)" }}>最高 </span>270.10</span>
                      <span><span style={{ color: "var(--vwl-muted)" }}>最低 </span>258.20</span>
                      <span><span style={{ color: "var(--vwl-muted)" }}>成交量 </span>31.82万手</span>
                      <span><span style={{ color: "var(--vwl-muted)" }}>成交额 </span>84.62亿</span>
                    </div>
                  </section>
                </div>

                {/* 右：320px 悬浮置顶小窗盯盘 */}
                <div className="space-y-3">
                  <div className="text-[12px] font-medium" style={{ color: "var(--vwl-muted)" }}>
                    小窗盯盘（MiniWindow · 320px 置顶悬浮窗）
                  </div>
                  <div className="vwl-mini-win">
                    <div className="vwl-mini-head">
                      <button type="button" className="vwl-mini-btn is-active" style={{ height: 22, padding: "0 8px" }}>我的自选</button>
                      <button type="button" className="vwl-mini-btn" style={{ height: 22, padding: "0 8px" }}>市场行情</button>
                      <span className="ml-1 inline-flex items-center gap-0.5 text-[11px]" style={{ color: "var(--vwl-muted)" }}>
                        全部 <IconChevronDown size={11} />
                      </span>
                      <div className="ml-auto flex items-center gap-0.5">
                        <button type="button" className="vwl-icon-btn" style={{ width: 22, height: 22 }}>
                          <IconPinnedFilled size={12} />
                        </button>
                        <button type="button" className="vwl-icon-btn" style={{ width: 22, height: 22 }}>
                          <IconX size={12} />
                        </button>
                      </div>
                    </div>

                    {/* 迷你分时大图 */}
                    <div className="px-2.5 py-2" style={{ borderBottom: "1px solid var(--vwl-bar-border)" }}>
                      <div className="mb-1 flex items-baseline justify-between text-[11px]">
                        <span className="font-semibold">
                          {(WATCH_ROWS.find((r) => r.symbol === miniSelected) ?? WATCH_ROWS[0]!).name}
                        </span>
                        <span className={rateClass((WATCH_ROWS.find((r) => r.symbol === miniSelected) ?? WATCH_ROWS[0]!).rate)}>
                          {(WATCH_ROWS.find((r) => r.symbol === miniSelected) ?? WATCH_ROWS[0]!).close.toFixed(2)}{" "}
                          {fmtSigned((WATCH_ROWS.find((r) => r.symbol === miniSelected) ?? WATCH_ROWS[0]!).rate, "%")}
                        </span>
                      </div>
                      <IntradaySvg
                        up={(WATCH_ROWS.find((r) => r.symbol === miniSelected) ?? WATCH_ROWS[0]!).rate >= 0}
                        height={92}
                      />
                    </div>

                    {/* 表头 + 紧凑自选列表 */}
                    <div
                      className="grid grid-cols-[1fr_72px_66px] px-3 py-1.5 text-[11px]"
                      style={{ color: "var(--vwl-muted)", borderBottom: "1px solid var(--vwl-row-border)" }}
                    >
                      <span>名称</span>
                      <span className="text-right">现价</span>
                      <span className="text-right">涨跌幅</span>
                    </div>
                    <div className="flex-1 overflow-y-auto">
                      {WATCH_ROWS.slice(0, 7).map((r) => (
                        <div
                          key={r.symbol}
                          className={`vwl-mini-row ${miniSelected === r.symbol ? "is-active" : ""}`}
                          onClick={() => setMiniSelected(r.symbol)}
                        >
                          <span className="truncate font-medium">{r.name}</span>
                          <span className={`text-right ${rateClass(r.rate)}`}>{r.close.toFixed(2)}</span>
                          <span className={`text-right ${rateClass(r.rate)}`}>{fmtSigned(r.rate, "%")}</span>
                        </div>
                      ))}
                    </div>

                    {/* 底部三大指数条 */}
                    <div className="vwl-mini-index-bar">
                      {[
                        { name: "上证指数", val: "3418.62", rate: 0.93 },
                        { name: "深证成指", val: "10982.4", rate: 1.54 },
                        { name: "创业板指", val: "2296.48", rate: 2.22 },
                      ].map((idx) => (
                        <div key={idx.name} className="rounded-md py-1" style={{ background: "transparent" }}>
                          <div className="text-[10.5px]" style={{ color: "var(--vwl-muted)" }}>{idx.name}</div>
                          <div className={`text-[11.5px] font-medium ${rateClass(idx.rate)}`}>{idx.val}</div>
                          <div className={`text-[10.5px] ${rateClass(idx.rate)}`}>{fmtSigned(idx.rate, "%")}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </main>
        </div>
      </div>
    </div>
  )
}
