import { IconAlertTriangle, IconCheck } from "@tabler/icons-react"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { Button, type ButtonProps } from "../components/Button"

type Phase = "idle" | "pending" | "success" | "error"

export interface AsyncButtonProps extends Omit<ButtonProps, "onClick" | "loading" | "children"> {
  /** 点击时执行的异步操作；reject 视为失败 */
  action: () => Promise<unknown>
  children: ReactNode
  successLabel?: ReactNode
  errorLabel?: ReactNode
  /** 成功态停留时长，之后回到初始态 */
  successMs?: number
}

/**
 * 异步按钮的完整反馈：按下 → 等待（Button loading 的 300ms 延迟规则）→ 成功对勾弹出 / 失败抖动。
 * 成功只停留 1.2 秒，失败停在「重试」直到下次点击：失败需要用户处理，成功不需要。
 * 结果文字经 aria-live 读出，屏幕阅读器用户也能拿到同样的反馈。
 */
export function AsyncButton({ action, children, successLabel = "已完成", errorLabel = "重试", successMs = 1200, className, icon, ...props }: AsyncButtonProps) {
  const [phase, setPhase] = useState<Phase>("idle")
  const shakeRef = useRef<HTMLSpanElement>(null)
  const alive = useRef(true)
  useEffect(() => () => void (alive.current = false), [])

  // 失败时重播抖动：同一个类名重复加上不会重播，先摘掉、强制回流再加回。
  // 不用换 key 重挂载，否则按钮被替换，键盘焦点会丢。到点按 --duration-slow 收回类名：
  // 减少动态效果时抖动换成描边闪烁、没有 animationend，靠计时才收得回来。
  const shakeTimer = useRef(0)
  const shake = () => {
    const el = shakeRef.current
    if (!el) return
    el.classList.remove("animate-shake")
    void el.offsetWidth
    el.classList.add("animate-shake")
    window.clearTimeout(shakeTimer.current)
    const ms = parseFloat(getComputedStyle(el).getPropertyValue("--duration-slow")) || 300
    shakeTimer.current = window.setTimeout(() => el.classList.remove("animate-shake"), ms)
  }
  useEffect(() => () => window.clearTimeout(shakeTimer.current), [])

  useEffect(() => {
    if (phase !== "success") return
    const timer = window.setTimeout(() => setPhase("idle"), successMs)
    return () => window.clearTimeout(timer)
  }, [phase, successMs])

  const run = async () => {
    setPhase("pending")
    try {
      await action()
      if (alive.current) setPhase("success")
    } catch {
      if (!alive.current) return
      setPhase("error")
      shake()
    }
  }

  const label = phase === "success" ? successLabel : phase === "error" ? errorLabel : children
  const leading =
    phase === "success" ? (
      <IconCheck key="ok" className="animate-check-in" />
    ) : phase === "error" ? (
      <IconAlertTriangle key="err" className="animate-check-in" />
    ) : (
      icon
    )

  return (
    <span ref={shakeRef} className="inline-flex rounded-full">
      <Button {...props} className={className} loading={phase === "pending"} icon={leading} onClick={run}>
        <span aria-live="polite">{label}</span>
      </Button>
    </span>
  )
}
