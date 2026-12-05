import { useEffect, useState } from "react"
import { cn } from "@ftai/design-system"

type Quote = { code: string; name: string; price: number; prev: number; tick: number; dir: 0 | 1 | -1 }

const SEED: Quote[] = [
  { code: "000300", name: "沪深300", price: 3912.48, prev: 3862.9, tick: 0, dir: 0 },
  { code: "000905", name: "中证500", price: 5736.02, prev: 5773.0, tick: 0, dir: 0 },
  { code: "600519", name: "贵州茅台", price: 1486.3, prev: 1480.0, tick: 0, dir: 0 },
  { code: "300750", name: "宁德时代", price: 262.15, prev: 265.8, tick: 0, dir: 0 },
]

/**
 * 行情跳动：价格变化时只让单元格底色闪一下再褪去（涨红跌绿），不做数字滚动或位移。
 * 每次变化给单元格换 key，让同名动画重新播放；方向不变时也会重播。
 */
export function QuoteTicker({ intervalMs = 1400 }: { intervalMs?: number }) {
  const [quotes, setQuotes] = useState(SEED)
  useEffect(() => {
    let step = 0
    const timer = window.setInterval(() => {
      step += 1
      setQuotes((qs) =>
        qs.map((q, i) => {
          // 每轮只动一两只，节奏接近真实盘口；步长用确定的序列，演示可复现
          if ((step + i) % 3 !== 0) return q
          const delta = ((((step * 7 + i * 13) % 11) - 5) / 1000) * q.price
          if (delta === 0) return q
          return { ...q, price: q.price + delta, tick: q.tick + 1, dir: delta > 0 ? 1 : -1 }
        }),
      )
    }, intervalMs)
    return () => window.clearInterval(timer)
  }, [intervalMs])

  return (
    <table className="w-full text-control">
      <thead>
        <tr className="border-b border-border text-caption text-faint-foreground">
          <th className="py-1.5 text-left font-medium">名称</th>
          <th className="py-1.5 text-right font-medium">现价</th>
          <th className="py-1.5 text-right font-medium">涨跌幅</th>
        </tr>
      </thead>
      <tbody>
        {quotes.map((q) => {
          const pct = ((q.price - q.prev) / q.prev) * 100
          const tone = pct > 0 ? "text-market-up" : pct < 0 ? "text-market-down" : "text-market-flat"
          return (
            <tr key={q.code} className="border-b border-border-subtle last:border-b-0">
              <td className="py-1.5">
                <div className="flex flex-col">
                  <span className="text-foreground">{q.name}</span>
                  <span className="text-caption text-faint-foreground">{q.code}</span>
                </div>
              </td>
              <td className="py-1.5 text-right">
                <span
                  key={q.tick}
                  className={cn("rounded-xs px-1.5 py-0.5", tone, q.tick > 0 && (q.dir > 0 ? "animate-tick-up" : "animate-tick-down"))}
                >
                  {q.price.toFixed(2)}
                </span>
              </td>
              <td className={cn("py-1.5 text-right font-medium", tone)}>
                {pct > 0 ? "+" : ""}
                {pct.toFixed(2)}%
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
