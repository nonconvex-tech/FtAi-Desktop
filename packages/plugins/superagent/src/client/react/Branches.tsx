/**
 * 设置页里清理闲置的分支：worktree 拆掉、对话归档之后，没合并的分支还一直留着，越积越多时在这里挑着删。没有可清理的时整组不显示。
 * 默认都不勾：说了「我自己合」的事项也算已完成，按状态替用户勾选会删掉他正准备合并的代码。
 */
import { useCallback, useEffect, useState } from 'react'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import { Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, SettingsGroup, SettingsRow, useMessages, useShellNotice } from '@ftai/plugin-sdk/app'
import { IconChevronRight } from '@tabler/icons-react'
import type { LeftoverBranch } from '../../types.ts'
import { IconButton } from './IconButton.tsx'
import { yearOf, type HostPort, type Runtime } from './runtime.ts'

const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path

export function BranchesGroup({ host, runtime, onOpen, messages }: { host: HostPort; runtime: Runtime; onOpen(ticketId: string): void; messages: MessageScope }) {
  const { t, n, d } = useMessages(messages)
  const { showNotice } = useShellNotice()
  const [items, setItems] = useState<LeftoverBranch[]>([])
  const [open, setOpen] = useState(false)
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = useState(false)
  // 读不出来时当作没有，不打扰改别的设置
  const load = useCallback(() => host.leftoverBranches().catch(() => []), [host])
  useEffect(() => {
    let current = true
    void load().then(found => { if (current) setItems(found) })
    return () => { current = false }
  }, [load])
  if (!items.length) return null

  const repos = [...new Set(items.map(item => item.repo))]
  const toggle = (id: string) => setChosen(all => { const next = new Set(all); if (!next.delete(id)) next.add(id); return next })
  const show = async () => { setChosen(new Set()); setItems(await load()); setOpen(true) }
  const remove = async () => {
    setBusy(true)
    try {
      const failed = await host.clearBranches([...chosen])
      setItems(await load())
      setChosen(new Set())
      setOpen(false)
      if (failed.length) showNotice('error', t('branches.failed', { count: n(failed.length) }, failed.length))
    } catch {
      showNotice('error', t('branches.requestFailed'))
    } finally {
      setBusy(false)
    }
  }
  const shown = runtime.getSnapshot().snapshot?.tickets
  return <SettingsGroup>
    <SettingsRow title={t('branches.title')} description={t('branches.description')}
      action={<Button variant="outline" onClick={() => { void show() }}>{t('branches.clear')}</Button>} />
    <Dialog open={open} onOpenChange={value => { if (!busy) setOpen(value) }}>
      <DialogContent size="lg" onOpenAutoFocus={event => event.preventDefault()}>
        <DialogHeader><DialogTitle>{t('branches.dialogTitle')}</DialogTitle><DialogDescription>{t('branches.hint')}</DialogDescription></DialogHeader>
        <label className="flex items-center gap-3 text-sm">
          <Checkbox checked={chosen.size === 0 ? false : chosen.size === items.length ? true : 'indeterminate'} disabled={busy}
            onCheckedChange={() => setChosen(chosen.size === items.length ? new Set() : new Set(items.map(item => item.ticketId)))} />
          {t('branches.all')}
        </label>
        {/* 不套卡片：项目之间靠间距分开，每件事项一行 */}
        <div className="max-h-[min(52vh,26rem)] space-y-5 overflow-y-auto">{repos.map(repo => <section key={repo}>
          <h3 className="pb-1 text-xs text-muted-foreground">{baseName(repo)}</h3>
          {items.filter(item => item.repo === repo).map(({ ticketId, title, activeAt }) => <div key={ticketId} className="flex items-center gap-1 text-sm">
            <label className="flex min-w-0 flex-1 items-center gap-3 py-1.5">
              <Checkbox checked={chosen.has(ticketId)} disabled={busy} onCheckedChange={() => toggle(ticketId)} />
              <span className="min-w-0 flex-1 truncate">{title}</span>
              {activeAt && <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{d(activeAt, { ...yearOf(activeAt), month: 'numeric', day: 'numeric' })}</span>}
            </label>
            {/* 先看看改了什么再决定。事项已经不在了时没有对话可开，留着位置让日期对齐 */}
            <IconButton label={t('branches.open')} disabled={busy} className={shown?.some(item => item.id === ticketId) ? '' : 'invisible'} onClick={() => { setOpen(false); onOpen(ticketId) }}><IconChevronRight /></IconButton>
          </div>)}
        </section>)}</div>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>{t('actions.cancel')}</Button>
          <Button variant="destructive" disabled={busy || chosen.size === 0} onClick={() => { void remove() }}>
            {chosen.size ? t('branches.delete', { count: n(chosen.size) }, chosen.size) : t('branches.deleteNone')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </SettingsGroup>
}
