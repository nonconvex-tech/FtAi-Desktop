import { useEffect, useRef, useState } from 'react'
import { useApplication } from './useApplication'

/** 「已复制」状态保持多久后恢复。 */
const COPIED_RESET_MS = 1800

/** 复制结果和恢复计时器属于按钮实例；卸载后不再写局部状态。 */
export function useClipboard() {
  const application = useApplication(), [copied, setCopied] = useState(false), live = useRef(false), timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => { live.current = true; return () => { live.current = false; clearTimeout(timer.current) } }, [])
  return { copied, async copy(text: string) {
    try {
      await application.content.copy(text)
      if (!live.current) return
      clearTimeout(timer.current); setCopied(true)
      timer.current = setTimeout(() => { if (live.current) setCopied(false) }, COPIED_RESET_MS)
    } catch { if (live.current) application.foundation.notices.showNotice('error', application.foundation.messages.t('shell.noticeActionFailed')) }
  } }
}
