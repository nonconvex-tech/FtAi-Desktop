import { useEffect, useState, type ReactNode } from 'react'
import { useStore } from 'zustand'
import {
  IconArrowFork,
  IconCheck,
  IconDeviceLaptop,
  IconGitBranch,
  IconPlus,
  IconSearch
} from '@tabler/icons-react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import type { ReactApplication } from '@/stores/react/application'
import type { ReactWorktreeLaunch } from '@/stores/react/worktree-launch'
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip
} from '@ftai/design-system'
import { PromptContent } from './SidebarDialogs'

const chipClass =
  'soft-ring flex h-7 max-w-56 shrink-0 items-center gap-1.5 rounded-full px-2 text-composer text-foreground outline-none hover:bg-foreground/5 focus-visible:soft-ring-active'

/** 菜单项的文字与选中时靠右的对勾（菜单项把内容包在一个截断的 span 里，这里自己排成一行） */
function CheckedLabel({ checked, children }: { checked: boolean; children: ReactNode }) {
  return (
    <span className="flex items-center gap-2">
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {checked && <IconCheck className="size-4 shrink-0" />}
    </span>
  )
}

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
        <Tooltip content={t('worktree.launchChipTooltip')} open={modeTip && !modeOpen} onOpenChange={setModeTip}>
          <DropdownMenuTrigger asChild>
            <button type="button" className={chipClass} aria-label={t('worktree.launchMode')}>
              {mode === 'local' ? (
                <IconDeviceLaptop className="size-4 shrink-0" />
              ) : (
                <IconArrowFork className="size-4 shrink-0" />
              )}
              <span className="min-w-0 truncate">
                {t(mode === 'local' ? 'worktree.modeChipLocal' : 'worktree.modeChipWorktree')}
              </span>
            </button>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent align="start" side="top" sideOffset={6} className="w-56">
          <DropdownMenuLabel>{t('worktree.launchMode')}</DropdownMenuLabel>
          <Tooltip content={t('worktree.localModeTooltip', { name: options.currentBranch })} side="right">
            <DropdownMenuItem icon={<IconDeviceLaptop />} onSelect={launch.setLocal}>
              <CheckedLabel checked={mode === 'local'}>{t('worktree.modeLocal')}</CheckedLabel>
            </DropdownMenuItem>
          </Tooltip>
          {/* 包一层 span：禁用态菜单项不接收指针事件，hover 要落在外层才能出 tooltip。 */}
          <Tooltip
            content={
              canUseWorktree ? (
                <>
                  <span className="block">{t('worktree.modeWorktreeDescription')}</span>
                  <span className="block">{t('worktree.modeWorktreeIncludeSupport')}</span>
                </>
              ) : (
                t('worktree.noCommitsYet')
              )
            }
            side="right"
          >
            <span className="block">
              <DropdownMenuItem
                icon={<IconArrowFork />}
                disabled={!canUseWorktree}
                onSelect={launch.setWorktree}
              >
                <CheckedLabel checked={mode === 'worktree'}>{t('worktree.modeWorktree')}</CheckedLabel>
              </DropdownMenuItem>
            </span>
          </Tooltip>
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
        <Tooltip
          content={t(mode === 'worktree' ? 'worktree.baseBranchTooltip' : 'worktree.switchBranchTooltip')}
          open={branchTip && !branchOpen}
          onOpenChange={setBranchTip}
        >
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className={chipClass}
              aria-label={t(mode === 'worktree' ? 'worktree.baseBranch' : 'worktree.branches')}
            >
              <span className="relative shrink-0">
                <IconGitBranch className="size-4" />
                {/* 蓝点：基准为「本地文件状态」且有未提交改动时同步到 chip。 */}
                {mode === 'worktree' && plan?.fromLocalState && state.uncommitted > 0 && (
                  <span className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-primary" />
                )}
              </span>
              <span className="min-w-0 truncate">{display}</span>
            </button>
          </DropdownMenuTrigger>
        </Tooltip>
        {/* 三段各自留内边距（搜索框的分隔线要通栏），只有中间列表滚动 */}
        <DropdownMenuContent align="start" side="top" sideOffset={6} className="w-72 overflow-visible p-0">
          {/* 普通输入框：阻止按键冒泡，免得被菜单的项目导航拦截。 */}
          <div className="flex items-center gap-2 border-b px-2.5 py-2">
            <IconSearch className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              value={keyword}
              aria-label={t('worktree.searchBranches')}
              placeholder={t('worktree.searchBranches')}
              onChange={(event) => setKeyword(event.target.value)}
              onKeyDown={(event) => event.stopPropagation()}
              className="w-full border-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground/70"
            />
          </div>
          <div className="max-h-56 overflow-y-auto overscroll-contain p-1">
            {/* worktree 模式：本地文件状态段，即当前分支的即时状态，选中即以当前分支为基准。 */}
            {mode === 'worktree' && (
              <>
                <DropdownMenuLabel>{t('worktree.localFileState')}</DropdownMenuLabel>
                <DropdownMenuItem
                  icon={
                    // 图标叠蓝点，嵌了一层要自己写图标尺寸
                    <span className="relative flex">
                      <IconGitBranch className="size-4" />
                      {state.uncommitted > 0 && (
                        <span className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-blue-500" />
                      )}
                    </span>
                  }
                  onSelect={launch.selectLocalState}
                >
                  <CheckedLabel checked={!!plan?.fromLocalState}>
                    <span className="flex flex-col">
                      <span className="truncate">{options.currentBranch}</span>
                      {state.uncommitted > 0 && (
                        <span className="text-xs text-muted-foreground">{t('worktree.hasLocalChanges')}</span>
                      )}
                    </span>
                  </CheckedLabel>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
              </>
            )}
            <DropdownMenuLabel>
              {t(mode === 'worktree' ? 'worktree.localBranches' : 'worktree.branches')}
            </DropdownMenuLabel>
            {branches.map((branch) => (
              <DropdownMenuItem
                key={branch}
                icon={<IconGitBranch />}
                disabled={state.switching}
                onSelect={() => {
                  void launch.selectBranch(branch)
                }}
              >
                <CheckedLabel checked={branch === checked}>
                  <span className="flex flex-col">
                    <span className="truncate">{branch}</span>
                    {/* 未提交改动属于工作区而非分支，只在本地模式的当前分支下展示。 */}
                    {mode === 'local' && branch === options.currentBranch && state.uncommitted > 0 && (
                      <span className="text-xs text-muted-foreground">
                        {t('worktree.uncommittedCount', { count: state.uncommitted })}
                      </span>
                    )}
                  </span>
                </CheckedLabel>
              </DropdownMenuItem>
            ))}
            {!branches.length && (
              <div className="px-2 py-3 text-center text-xs text-muted-foreground/60">
                {t('worktree.noMatchingBranches')}
              </div>
            )}
          </div>
          {/* 本地模式底部：创建并检出新分支。 */}
          {mode === 'local' && (
            <div className="p-1 pt-0">
              <DropdownMenuSeparator />
              <DropdownMenuItem icon={<IconPlus />} onSelect={launch.openCreate}>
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
        <DialogContent
          title={t('worktree.checkoutBlockedTitle')}
          description={t('worktree.checkoutBlockedDescription')}
        >
          <DialogBody className="grid gap-4">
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
          </DialogBody>
          <DialogFooter>
            <Button variant="primary" onClick={launch.closeBlocked}>{t('common.close')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
