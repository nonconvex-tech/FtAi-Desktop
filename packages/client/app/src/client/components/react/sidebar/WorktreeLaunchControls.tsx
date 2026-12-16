import { useEffect, useState } from 'react'
import { useStore } from 'zustand'
import {
  IconArrowFork,
  IconDeviceLaptop,
  IconGitBranch,
  IconPlus,
  IconSearch
} from '@tabler/icons-react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import type { ReactApplication } from '@/stores/react/application'
import type { ReactWorktreeLaunch } from '@/stores/react/worktree-launch'
import { Button } from '../ui/Button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../ui/Dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '../ui/DropdownMenu'
import { StatusDot } from '../ui/StatusDot'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { PromptContent } from './SidebarDialogs'

// 「本地文件状态」不是分支名；git 分支名不能含空格，用它作单选值不会与分支重名。
const LOCAL_STATE_VALUE = 'local file state'

/**
 * 新对话页项目栏的启动选择：启动模式 chip 与分支 chip 互相独立。
 * 仅草稿会话归属的项目是 git 仓库时渲染。chip 的说明 tooltip 只在菜单关闭时出现。
 */
export function WorktreeLaunchControls({
  app,
  launch,
  sessionId
}: {
  app: ReactApplication
  launch: ReactWorktreeLaunch
  sessionId: string
}) {
  const { t } = useCoreMessages()
  const state = useStore(launch.store)
  const plan = useStore(app.workspace.store, (s) => s.sessions.get(sessionId)?.worktreePlan)
  const [modeOpen, setModeOpen] = useState(false),
    [modeTip, setModeTip] = useState(false),
    [branchOpen, setBranchOpen] = useState(false),
    [branchTip, setBranchTip] = useState(false),
    [keyword, setKeyword] = useState('')
  useEffect(() => launch.track(sessionId), [launch, sessionId])
  const options = state.options
  if (!state.available || !options) return null
  const mode = plan ? 'worktree' : 'local',
    canUseWorktree = launch.canUseWorktree()
  const needle = keyword.trim().toLowerCase()
  const branches = needle
    ? options.localBranches.filter((branch) => branch.toLowerCase().includes(needle))
    : options.localBranches
  // worktree 模式显示基准（本地文件状态带「当前分支」后缀），本地模式显示当前分支。
  const display =
    mode === 'worktree' && plan
      ? plan.fromLocalState
        ? t('worktree.localStateChip', { branch: options.currentBranch })
        : plan.baseBranch
      : options.currentBranch
  // 本地列表里打钩的分支：本地=当前分支；worktree=明确指定的基准（本地文件状态时不打钩）。
  const checked = mode === 'worktree' ? (plan?.fromLocalState ? undefined : plan?.baseBranch) : options.currentBranch
  // 常见非法名前端先拦，其余（重名等）由 git 报错回填。
  const validateBranchName = (name: string) =>
    name.endsWith('/')
      ? t('worktree.branchNameEndSlash')
      : /\s/.test(name)
        ? t('worktree.branchNameNoSpaces')
        : ''
  return (
    <>
      {/* 打开时收起提示：模态菜单挡住指针，鼠标移开收不到离开事件，菜单一关提示会重新冒出来（账号菜单同理）。 */}
      <DropdownMenu open={modeOpen} onOpenChange={(open) => { setModeOpen(open); if (open) setModeTip(false) }}>
        <Tooltip open={modeTip && !modeOpen} onOpenChange={setModeTip}>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="sm" className="max-w-56 shrink-0" aria-label={t('worktree.launchMode')}>
                {mode === 'local' ? <IconDeviceLaptop /> : <IconArrowFork />}
                <span className="min-w-0 truncate">
                  {t(mode === 'local' ? 'worktree.modeChipLocal' : 'worktree.modeChipWorktree')}
                </span>
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="top">{t('worktree.launchChipTooltip')}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="start" side="top" sideOffset={6} className="w-56">
          <DropdownMenuLabel>{t('worktree.launchMode')}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={mode}>
            <Tooltip>
              <TooltipTrigger asChild>
                <DropdownMenuRadioItem value="local" onSelect={launch.setLocal}>
                  <IconDeviceLaptop />
                  {t('worktree.modeLocal')}
                </DropdownMenuRadioItem>
              </TooltipTrigger>
              <TooltipContent side="right">
                {t('worktree.localModeTooltip', { name: options.currentBranch })}
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                {/* 包一层 span：禁用态菜单项不接收指针事件，hover 要落在外层才能出 tooltip。 */}
                <span className="block">
                  <DropdownMenuRadioItem
                    value="worktree"
                    disabled={!canUseWorktree}
                    onSelect={launch.setWorktree}
                  >
                    <IconArrowFork />
                    {t('worktree.modeWorktree')}
                  </DropdownMenuRadioItem>
                </span>
              </TooltipTrigger>
              <TooltipContent side="right">
                {canUseWorktree ? (
                  <>
                    <span className="block">{t('worktree.modeWorktreeDescription')}</span>
                    <span className="block">{t('worktree.modeWorktreeIncludeSupport')}</span>
                  </>
                ) : (
                  t('worktree.noCommitsYet')
                )}
              </TooltipContent>
            </Tooltip>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      <DropdownMenu
        open={branchOpen}
        onOpenChange={(open) => {
          setBranchOpen(open)
          if (!open) return
          setBranchTip(false)
          setKeyword('')
          // 打开时也后台刷新一次，兜底轮询还没赶上的外部改动。
          launch.refresh()
        }}
      >
        <Tooltip open={branchTip && !branchOpen} onOpenChange={setBranchTip}>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="max-w-56 shrink-0"
                aria-label={t(mode === 'worktree' ? 'worktree.baseBranch' : 'worktree.branches')}
              >
                <span className="relative shrink-0">
                  <IconGitBranch />
                  {/* 蓝点：基准为「本地文件状态」且有未提交改动时同步到 chip。 */}
                  {mode === 'worktree' && plan?.fromLocalState && state.uncommitted > 0 && (
                    <StatusDot tone="info" className="absolute -right-0.5 -top-0.5" />
                  )}
                </span>
                <span className="min-w-0 truncate">{display}</span>
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="top">
            {t(mode === 'worktree' ? 'worktree.baseBranchTooltip' : 'worktree.switchBranchTooltip')}
          </TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="start" side="top" sideOffset={6} className="w-72 overflow-visible p-0">
          {/* 普通输入框：阻止按键冒泡，免得被菜单的项目导航拦截。 */}
          <div className="flex items-center gap-2 border-b px-2.5 py-2">
            <IconSearch className="size-4 shrink-0 text-muted-foreground" />
            <input
              value={keyword}
              aria-label={t('worktree.searchBranches')}
              placeholder={t('worktree.searchBranches')}
              onChange={(event) => setKeyword(event.target.value)}
              onKeyDown={(event) => event.stopPropagation()}
              className="w-full border-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
          </div>
          <div className="max-h-56 overflow-y-auto overscroll-contain p-1">
            <DropdownMenuRadioGroup value={mode === 'worktree' && plan?.fromLocalState ? LOCAL_STATE_VALUE : (checked ?? '')}>
              {/* worktree 模式：本地文件状态段，即当前分支的即时状态，选中即以当前分支为基准。 */}
              {mode === 'worktree' && (
                <>
                  <DropdownMenuLabel>{t('worktree.localFileState')}</DropdownMenuLabel>
                  <DropdownMenuRadioItem
                    value={LOCAL_STATE_VALUE}
                    onSelect={launch.selectLocalState}
                  >
                    <span className="relative shrink-0">
                      <IconGitBranch className="size-4" />
                      {state.uncommitted > 0 && <StatusDot tone="info" className="absolute -right-0.5 -top-0.5" />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate">{options.currentBranch}</div>
                      {state.uncommitted > 0 && (
                        <div className="text-xs text-muted-foreground">{t('worktree.hasLocalChanges')}</div>
                      )}
                    </div>
                  </DropdownMenuRadioItem>
                  <DropdownMenuSeparator />
                </>
              )}
              <DropdownMenuLabel>
                {t(mode === 'worktree' ? 'worktree.localBranches' : 'worktree.branches')}
              </DropdownMenuLabel>
              {branches.map((branch) => (
                <DropdownMenuRadioItem
                  key={branch}
                  value={branch}
                  disabled={state.switching}
                  onSelect={() => {
                    void launch.selectBranch(branch)
                  }}
                >
                  <IconGitBranch />
                  <div className="min-w-0 flex-1">
                    <div className="truncate">{branch}</div>
                    {/* 未提交改动属于工作区而非分支，只在本地模式的当前分支下展示。 */}
                    {mode === 'local' && branch === options.currentBranch && state.uncommitted > 0 && (
                      <div className="text-xs text-muted-foreground">
                        {t('worktree.uncommittedCount', { count: state.uncommitted })}
                      </div>
                    )}
                  </div>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            {!branches.length && (
              <div className="px-2 py-3 text-center text-xs text-tertiary">
                {t('worktree.noMatchingBranches')}
              </div>
            )}
          </div>
          {/* 本地模式底部：创建并检出新分支。 */}
          {mode === 'local' && (
            <div className="p-1 pt-0">
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={launch.openCreate}>
                <IconPlus />
                {t('worktree.createBranch')}
              </DropdownMenuItem>
            </div>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog
        open={state.createOpen}
        onOpenChange={(open) => {
          if (!open) launch.closeCreate()
        }}
      >
        <PromptContent
          key={state.createRevision}
          title={t('worktree.createBranchTitle')}
          label={t('worktree.branchNameLabel')}
          initial=""
          placeholder={t('worktree.branchNameLabel')}
          confirmText={t('worktree.createBranchTitle')}
          error={state.createError}
          busy={state.createPending}
          validate={validateBranchName}
          onCancel={launch.closeCreate}
          onConfirm={(name) => {
            void launch.createBranch(name)
          }}
        />
      </Dialog>

      {/* 切换被未提交改动阻塞：列出受影响文件及 +/- 行数，提示先手动提交。 */}
      <Dialog
        open={state.blockedOpen}
        onOpenChange={(open) => {
          if (!open) launch.closeBlocked()
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('worktree.checkoutBlockedTitle')}</DialogTitle>
            <DialogDescription>{t('worktree.checkoutBlockedDescription')}</DialogDescription>
          </DialogHeader>
          <div className="max-h-48 overflow-y-auto">
            {state.blockedFiles.map((file) => (
              <div key={file.path} className="flex items-baseline gap-2 py-0.5 text-sm">
                <span className="min-w-0 flex-1 truncate">{file.path}</span>
                <span className="shrink-0 text-xs text-success">+{file.additions}</span>
                <span className="shrink-0 text-xs text-destructive">−{file.deletions}</span>
              </div>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">{t('worktree.checkoutBlockedHint')}</p>
          <DialogFooter>
            <Button onClick={launch.closeBlocked}>{t('common.close')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
