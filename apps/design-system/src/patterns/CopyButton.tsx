import { IconCheck, IconCopy } from "@tabler/icons-react"
import { useEffect, useState } from "react"
import { IconButton, type ButtonSize } from "../components/Button"

/**
 * 复制按钮：图标原地换成对勾并弹出，1.5 秒后复原。
 * 不另弹 Toast：反馈出现在用户正在看的位置，比屏幕顶部的提示更快被看到。
 */
export function CopyButton({ text, size = "sm", label = "复制" }: { text: string; size?: ButtonSize; label?: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(timer)
  }, [copied])

  return (
    <IconButton
      size={size}
      label={copied ? "已复制" : label}
      icon={copied ? <IconCheck key="ok" className="animate-check-in text-success" /> : <IconCopy key="copy" />}
      onClick={() => {
        // 剪贴板在受限的嵌入页里可能被拒绝；反馈只表示「按下被接住」，失败不打断演示
        void navigator.clipboard?.writeText(text).catch(() => undefined)
        setCopied(true)
      }}
    />
  )
}
