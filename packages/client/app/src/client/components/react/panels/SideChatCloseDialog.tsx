import { useState } from 'react'
import { useStore } from 'zustand'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useShell } from '@/composables/react/useShell'
import { Button } from '../ui/Button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '../ui/Dialog'

/** 要关的标签里有侧聊：内容关掉就没了，先确认。 */
export function SideChatCloseDialog() {
  const { closing } = useShell().panels,
    { t } = useCoreMessages(),
    open = useStore(closing.store, (s) => s.sideChats.length > 0),
    [remember, setRemember] = useState(false)
  function cancel() {
    closing.cancelSideChats()
    setRemember(false)
  }
  return (
    <Dialog open={open} onOpenChange={(open) => { if (!open) cancel() }}>
      <DialogContent>
        <DialogTitle>{t('sidePanel.sideChat.closeTitle')}</DialogTitle>
        <DialogDescription>{t('sidePanel.sideChat.closeDescription')}</DialogDescription>
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          {t('sidePanel.sideChat.skipCloseConfirmation')}
        </label>
        <DialogFooter>
          <Button variant="outline" onClick={cancel}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="destructive"
            onClick={() => {
              closing.confirmSideChats(remember)
              setRemember(false)
            }}
          >
            {t('sidePanel.sideChat.closeConfirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
