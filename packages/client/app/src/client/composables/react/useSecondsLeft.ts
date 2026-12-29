import { useEffect, useState } from 'react'

/** 离 `at`（毫秒时间戳）还有几秒，每秒更新，到点后停在 0；没有 `at` 时不计时。 */
export function useSecondsLeft(at: number): number
export function useSecondsLeft(at: number | undefined): number | undefined
export function useSecondsLeft(at: number | undefined) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (at === undefined) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [at])
  return at === undefined ? undefined : Math.max(0, Math.ceil((at - now) / 1000))
}
