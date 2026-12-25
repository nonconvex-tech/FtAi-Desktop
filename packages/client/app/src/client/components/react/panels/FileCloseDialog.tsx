import { useRef } from 'react'
import { useStore } from 'zustand'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useShell } from '@/composables/react/useShell'
import { displayFileName } from '@/lib/path-display'
import { Button } from '../ui/Button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '../ui/Dialog'

/**
 * 关标签前文件还有没保存的改动。手动保存的文件可以现在保存；自动保存已经失败的不给「保存」，
 * 再点只会失败或盖掉别处的修改，要覆盖得回到文件里看过提示再选。
 */
export function FileCloseDialog() {
  const { closing } = useShell().panels,
    { t } = useCoreMessages(),
    prompt = useStore(closing.store, (s) => s.file),
    // 收起动画期间继续显示刚才的内容
    last = useRef(prompt)
  if (prompt) last.current = prompt
  const shown = last.current
  if (!shown) return null
  const manual = shown.reason === 'manual'
  return (
    <Dialog open={!!prompt} onOpenChange={(open) => { if (!open) closing.answerFile('cancel') }}>
      <DialogContent>
        <DialogTitle className="break-words">
          {t(manual ? 'sidePanel.file.close.saveTitle' : 'sidePanel.file.close.unsavedTitle', { name: displayFileName(shown.path) })}
        </DialogTitle>
        <DialogDescription>{t('sidePanel.file.close.' + shown.reason)}</DialogDescription>
        <DialogFooter>
          <Button variant="ghost" onClick={() => closing.answerFile('cancel')}>
            {t('common.cancel')}
          </Button>
          <Button variant={manual ? 'outline' : 'destructive'} onClick={() => closing.answerFile('discard')}>
            {t(manual ? 'sidePanel.file.close.dontSave' : 'sidePanel.file.close.closeWithoutSaving')}
          </Button>
          {manual && (
            <Button onClick={() => closing.answerFile('save')}>{t('sidePanel.file.saveFile')}</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
