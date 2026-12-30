import { cn } from '@/lib/utils'
import { useRef, type ComponentPropsWithoutRef, type CSSProperties, type MouseEvent, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { IconArrowLeft, IconArrowRight, IconLayoutSidebarLeftCollapse, IconLayoutSidebarLeftExpand, IconEdit, IconMinus, IconSquare, IconSquares, IconX } from '@tabler/icons-react'
import { MAIN_WINDOW_TITLEBAR_CONTROL_HEIGHT, MAIN_WINDOW_TITLEBAR_BOTTOM_PADDING, MAIN_WINDOW_TITLEBAR_HEIGHT, WINDOW_TITLEBAR_BUTTON_LEFT, WINDOW_TITLEBAR_BUTTON_TOP, WINDOW_TITLEBAR_HEIGHT, resolveMainWindowTitlebarControlTop } from '@/services/window-chrome.service'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import type { ReactApplication } from '@/stores/react/application'
import type { ReactShell } from '@/stores/react/shell'
import type { FeatureHost } from '@/stores/react/feature-host'
import { useOptionalShell } from '@/composables/react/useShell'
import { logger } from '@/lib/logger'
import { isMac } from '@/lib/platform'
import { formatShortcut, type KeybindingId } from '@/lib/keybinding-utils'
import { Button } from '../ui/Button'
import { IconButton } from '../ui/IconButton'
import { StatusDot, type StatusDotTone } from '../ui/StatusDot'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger } from '../ui/DropdownMenu'
import { ShortcutHint } from '../common/ShortcutHint'
import { ModeSwitcher } from './ModeSwitcher'

export const NON_MACOS_MENU_HEIGHT = 36
const TRAFFIC_LIGHT_TRAILING_GAP = 22
/** 有模式切换器时，导航按钮与红绿灯、按钮之间都收紧，最窄的侧栏才放得下（`navigationSidebarMinWidthFor`）。 */
const COMPACT_TRAFFIC_LIGHT_TRAILING_GAP = 14
export const COMPACT_WINDOW_CONTROL_GAP = 2
export const hasModeSwitcher = (shell: ReactShell) => shell.features.modeIds().length > 1
const HIDDEN_CHROME_LEFT = 8

/** 组件里传入订阅得到的 state，读取与重渲染同源；非响应式调用方省略即读当前值。 */
export function windowTitlebarGeometry(shell: ReactShell, state = shell.windowChrome.store.getState()) {
  const top = resolveMainWindowTitlebarControlTop(state.geometry, state.fullscreen)
  const trailingGap = hasModeSwitcher(shell) ? COMPACT_TRAFFIC_LIGHT_TRAILING_GAP : TRAFFIC_LIGHT_TRAILING_GAP
  return {
    top, center: top + MAIN_WINDOW_TITLEBAR_CONTROL_HEIGHT / 2,
    left: state.fullscreen ? HIDDEN_CHROME_LEFT : state.geometry ? Math.round(state.geometry.trailingX + trailingGap) : WINDOW_TITLEBAR_BUTTON_LEFT,
    height: Math.max(MAIN_WINDOW_TITLEBAR_HEIGHT, top + MAIN_WINDOW_TITLEBAR_CONTROL_HEIGHT + MAIN_WINDOW_TITLEBAR_BOTTOM_PADDING),
  }
}
/** 带快捷键提示的图标按钮；macOS 窗口栏与非 macOS 页面顶栏共用，两处只在尺寸档与外观类名上不同。 */
function ShortcutIconButton({ label, shortcut, size, className, onClick, expanded, disabled, children }: { label: string; shortcut: KeybindingId; size: 'lg' | 'sm'; className?: string; onClick(): void; expanded?: boolean; disabled?: boolean; children: ReactNode }) {
  return <Tooltip><TooltipTrigger asChild><IconButton size={size} className={cn('window-no-drag', className)} disabled={disabled} aria-label={label} aria-expanded={expanded} onClick={onClick}>{children}</IconButton></TooltipTrigger>
    <TooltipContent side="bottom" className="flex items-center gap-1.5">{label}<ShortcutHint actionId={shortcut} /></TooltipContent></Tooltip>
}
function WindowButton(props: { label: string; shortcut: KeybindingId; onClick(): void; expanded?: boolean; disabled?: boolean; children: ReactNode }) {
  return <ShortcutIconButton {...props} size="lg" className="window-navigation-control disabled:opacity-25" />
}
/** window：macOS 窗口栏导航组里的 32px 控件；page：非 macOS 页面顶栏标题前的 24px 控件（窗口栏是菜单行，放不下它）。 */
export function NewChatButton({ application, placement }: { application: ReactApplication; placement: 'window' | 'page' }) {
  const { t } = useCoreMessages(), shell = useOptionalShell()
  const start = () => { if (shell) shell.newChat(); else application.chatNavigation.newChat() }
  return placement === 'window' ? <WindowButton label={t('sidebar.newChat')} shortcut="newChat" onClick={start}><IconEdit /></WindowButton>
    : <ShortcutIconButton label={t('sidebar.newChat')} shortcut="newChat" size="sm" onClick={start}><IconEdit /></ShortcutIconButton>
}
/** 侧栏提醒的语气到状态点语气的对应；按语气穷举。 */
const ATTENTION_DOT = { accent: 'info', warning: 'warning' } as const satisfies Record<'accent' | 'warning', StatusDotTone>
export function WindowNavigation({ application, shell, mac, showNewChat }: { application: ReactApplication; shell: ReactShell; mac: boolean; showNewChat: boolean }) {
  const history = useStore(shell.history.store)
  // 只用到开合状态；整份布局在拖拽左栏、缩放窗口时逐帧变化。
  const state = useStore(shell.layout.store, useShallow(value => ({ open: value.open, available: value.available }))), { t } = useCoreMessages()
  const registrations = useStore(shell.features.registry.store, value => value.registrations)
  useStore(shell.features.store, value => value.revision)
  const chrome = useStore(shell.windowChrome.store)
  // 侧栏收起时，汇总插件声明的克制提醒（如待重启更新），避免用户收起侧栏后错过重要状态。
  const collapsedAttention = !state.open
    ? registrations.map(registration => registration.feature.sidebarAttention?.() ?? null).find(item => item !== null) ?? null
    : null
  const geometry = windowTitlebarGeometry(shell, chrome)
  return <div className="app-shell-window-navigation window-no-drag" data-placement={mac ? 'window' : 'menu'} style={mac ? { left: geometry.left, top: geometry.center } : undefined}>
    <nav className="app-shell-navigation-history flex items-center" aria-label={t('navigationHistory.label')}>
      <WindowButton label={t('navigationHistory.back')} shortcut="goBack" disabled={!history.canGoBack} onClick={shell.history.back}><IconArrowLeft /></WindowButton>
      <WindowButton label={t('navigationHistory.forward')} shortcut="goForward" disabled={!history.canGoForward} onClick={shell.history.forward}><IconArrowRight /></WindowButton>
    </nav>
    {state.available && <WindowButton label={collapsedAttention?.label ?? t(state.open ? 'sidebar.collapse' : 'sidebar.expand')} shortcut="toggleSidebar" expanded={state.open} onClick={() => shell.layout.toggle()}>
      {state.open ? <IconLayoutSidebarLeftCollapse /> : <IconLayoutSidebarLeftExpand />}
      {collapsedAttention && <StatusDot tone={ATTENTION_DOT[collapsedAttention.tone ?? 'accent']} className="absolute top-1 right-1" />}
    </WindowButton>}
    {mac && showNewChat && <NewChatButton application={application} placement="window" />}
    {!mac && hasModeSwitcher(shell) && <ModeSwitcher application={application} shell={shell} mac={false} />}
  </div>
}
export function MainWindowTitlebar({ shell, children, style }: { shell: ReactShell; children: ReactNode; style?: CSSProperties }) {
  const chrome = useStore(shell.windowChrome.store)
  const start = useRef<{ x: number; y: number } | null>(null)
  // 与样式里的拖窗范围一致：两种退出拖窗的类都算（后者给标签条这类滚动容器用），漏认会挡住标签自己的拖拽与双击
  const dragEvent = (event: MouseEvent) => event.button === 0 && (event.target as HTMLElement).closest('.window-drag-region, .window-no-drag, .window-no-drag-clip')?.classList.contains('window-drag-region')
  return <header className="main-window-titlebar app-shell-window-titlebar window-drag-region relative shrink-0 select-none text-sm text-muted-foreground" style={{ height: windowTitlebarGeometry(shell, chrome).height, ...style }}
    onMouseDown={event => {
      if (!dragEvent(event) || (event.detail !== 1 && event.detail !== 2)) return
      event.stopPropagation()
      if (event.detail === 2) start.current = { x: event.clientX, y: event.clientY }
      else { event.preventDefault(); window.getSelection()?.removeAllRanges() }
    }} onMouseUp={event => {
      const previous = start.current; start.current = null
      if (event.detail !== 2 || !dragEvent(event)) return
      event.stopPropagation()
      if (previous?.x === event.clientX && previous.y === event.clientY) shell.windowChrome.toggleMaximize()
    }}>{children}<CornerEntry /></header>
}

/**
 * 没有主界面顶栏的整页（判断登录态、登录流程、运行失败）。只有顶部这条窄标题栏能拖窗，左边放可选的返回，右边放可选的入口
 * （让开非 macOS 的窗口控制）。
 */
export function WindowPage({ back, action, children, ...props }: ComponentPropsWithoutRef<'main'> & { back?: () => void; action?: ReactNode }) {
  const { t } = useCoreMessages()
  return <main {...props} className="flex h-screen select-none flex-col bg-background text-foreground">
    <header className="window-drag-region relative z-20 shrink-0" style={{ height: WINDOW_TITLEBAR_HEIGHT }}>
      {back && <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon-xs" className="window-no-drag absolute" style={{ left: WINDOW_TITLEBAR_BUTTON_LEFT, top: WINDOW_TITLEBAR_BUTTON_TOP }} aria-label={t('common.back')} onClick={back}><IconArrowLeft /></Button></TooltipTrigger><TooltipContent side="bottom">{t('common.back')}</TooltipContent></Tooltip>}
      <CornerEntry>{action}</CornerEntry>
      {!isMac && <WindowControlsInset />}
    </header>
    {children}
  </main>
}

/**
 * 顶部右上角「更新与反馈」的位置，让开非 macOS 的窗口控制。没有内容时也留着：主进程的生命线页盖上来时，它的入口就在同一处，而下面
 * 页面的拖窗区照样算数（见 apps/electron/main/lifeline/lifeline.ts），这一块不退出拖窗，那个入口就点不了。竖直方向与窗口按钮对齐：
 * macOS 是红绿灯，其余平台是自绘的那一排。
 */
function CornerEntry({ children }: { children?: ReactNode }) {
  return <div className={`window-no-drag pointer-events-none absolute ${isMac ? 'top-2' : 'top-[calc((var(--window-controls-height)-1.5rem)/2)]'} right-[calc(var(--window-controls-width)+8px)] flex h-6 w-38 justify-end *:pointer-events-auto`}>{children}</div>
}

/** 为窗口控制让位：非 macOS 的窗口控制是门户到 body 的浮层，no-drag 只能在拖窗区域的后代里挖洞，兄弟浮层穿不透命中测试。 */
function WindowControlsInset() {
  return <div className="window-no-drag absolute inset-y-0 right-0 w-(--window-controls-width)" />
}

type MenuEntry = { key: string; label?: string; shortcut?: string; run(): void } | 'separator'

/**
 * 非 macOS 的全宽菜单栏：默认插槽放全局导航，中间是文件/编辑/视图/帮助，
 * 右侧给窗口控制让位。菜单只接已有动作；可配置动作的快捷键跟随改绑，编辑类是固定键。
 */
export function WindowMenuBar({ application, shell, features, children }: { application: ReactApplication; shell: ReactShell; features: FeatureHost; children: ReactNode }) {
  const { t } = useCoreMessages(), preferences = application.foundation.preferences, keybindings = application.foundation.keybindings
  const keys = useStore(keybindings.store, state => state.effective)
  const commands = useStore(features.registry.store, state => state.commands)
  useStore(features.store, state => state.revision)
  const bound = (id: KeybindingId) => keys.get(id)
  const edit = (key: string, shortcut: string): MenuEntry => ({ key, shortcut, run: () => { try { document.execCommand(key) } catch (error) { logger.warn('[react:menu] editing failed', { command: key, error }) } } })
  const personal = application.personalSettings
  const help = commands.filter(command => command.appMenu && (command.available?.() ?? true)).sort((a, b) => (a.appMenu === 'app' ? 0 : 1) - (b.appMenu === 'app' ? 0 : 1))
  const groups: { key: string; items: MenuEntry[] }[] = [
    { key: 'file', items: [
      { key: 'newChat', shortcut: bound('newChat'), run: () => { shell.newChat() } },
      { key: 'openFolder', shortcut: bound('openFolder'), run: () => { void shell.sidebar.chooseFolder() } },
      'separator',
      ...(personal ? [{ key: 'logOut', run: () => { void personal.logout() } }, 'separator' as const] : []),
      { key: 'exit', shortcut: bound('quitApp'), run: () => { keybindings.run('quitApp') } },
    ] },
    { key: 'edit', items: [
      edit('undo', 'mod+z'), edit('redo', 'mod+y'), 'separator',
      edit('cut', 'mod+x'), edit('copy', 'mod+c'), edit('paste', 'mod+v'), edit('delete', 'delete'), 'separator',
      edit('selectAll', 'mod+a'), 'separator',
      { key: 'settings', shortcut: bound('toggleSettings'), run: () => { shell.openSettings() } },
    ] },
    { key: 'view', items: [
      { key: 'zoomIn', shortcut: bound('zoomIn'), run: () => { preferences.setZoom(preferences.store.getState().zoomFactor + 0.1) } },
      { key: 'zoomOut', shortcut: bound('zoomOut'), run: () => { preferences.setZoom(preferences.store.getState().zoomFactor - 0.1) } },
      { key: 'actualSize', shortcut: bound('zoomReset'), run: () => { preferences.setZoom(1) } },
    ] },
  ]
  // 功能的应用菜单命令与原生 Windows 菜单一样放进帮助菜单；「关于」随账号服务提供。
  const { lifeline } = application
  if (help.length || personal || lifeline) groups.push({ key: 'help', items: [
    ...(lifeline ? [{ key: 'checkForUpdates', run: lifeline.checkForUpdates }, { key: 'exportDiagnostics', run: lifeline.exportDiagnostics }] : []),
    ...help.map(command => ({ key: command.key, label: command.label(), run: () => { keybindings.run(command.key) } })),
    ...(personal ? ['separator' as const, { key: 'about', run: () => { void personal.openAbout() } }] : []),
  ] })
  return <div className="react-shell-window-menu window-drag-region fixed inset-x-0 top-0 z-40 flex select-none items-center overflow-hidden bg-(--sidebar)">
    {children}<div className="window-no-drag flex min-w-0 items-center">{groups.map(group => <DropdownMenu key={group.key}><DropdownMenuTrigger asChild><button type="button" className="window-no-drag rounded-md px-2.5 py-1 text-base text-foreground hover:bg-fill data-[state=open]:bg-fill">{t(`appMenu.${group.key}`)}</button></DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="bottom" sideOffset={4}>{group.items.map((item, index) => item === 'separator' ? <DropdownMenuSeparator key={index} />
        : <DropdownMenuItem key={item.key} onSelect={item.run}>{item.label ?? t(`appMenu.${item.key}`)}{item.shortcut && <DropdownMenuShortcut>{formatShortcut(item.shortcut)}</DropdownMenuShortcut>}</DropdownMenuItem>)}</DropdownMenuContent></DropdownMenu>)}</div>
    <CornerEntry />
    <WindowControlsInset />
  </div>
}

/** 窗口控制按钮的悬停样式；关闭键用危险色，其余按钮用中性底。 */
const CONTROL_HOVER = {
  normal: 'hover:bg-accent/60 hover:text-foreground',
  close: 'hover:bg-destructive hover:text-destructive-foreground',
} as const satisfies Record<'normal' | 'close', string>

/** 非 macOS 自绘窗口控制：独立的 z-60 浮层，覆盖账号页与主界面的右上角，高于菜单栏与弹窗遮罩。 */
export function WindowControls({ shell }: { shell: ReactShell }) {
  const { t } = useCoreMessages(), maximized = useStore(shell.windowChrome.store, state => state.maximized)
  const items = [
    { key: 'minimize', icon: <IconMinus className="size-4" />, hover: CONTROL_HOVER.normal, run: () => shell.windowChrome.minimize() },
    { key: maximized ? 'restore' : 'maximize', icon: maximized ? <IconSquares className="size-3.5" /> : <IconSquare className="size-3.5" />, hover: CONTROL_HOVER.normal, run: () => shell.windowChrome.toggleMaximize() },
    { key: 'close', icon: <IconX className="size-4" />, hover: CONTROL_HOVER.close, run: () => shell.windowChrome.close() },
  ]
  return <div className="fixed right-0 top-0 z-60 flex h-(--window-controls-height) select-none">{items.map(item => <Tooltip key={item.key}><TooltipTrigger asChild><button type="button" className={`window-no-drag inline-flex w-(--window-controls-button-width) items-center justify-center text-muted-foreground ${item.hover}`} aria-label={t(`windowControls.${item.key}`)} onClick={item.run}>{item.icon}</button></TooltipTrigger><TooltipContent side="bottom">{t(`windowControls.${item.key}`)}</TooltipContent></Tooltip>)}</div>
}
