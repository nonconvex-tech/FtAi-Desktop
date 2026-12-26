import { memo, useState } from 'react'
import { useStore } from 'zustand'
import {
  IconAppWindow, IconFileText, IconGitCompare, IconMessageCirclePlus, IconRobotFace, IconWorldMap
} from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useFileActions } from '@/composables/react/useFileActions'
import { useShell } from '@/composables/react/useShell'
import { displayFileName, displayWorkspaceFilePath } from '@/lib/path-display'
import { revealInFileManagerKey } from '@/lib/reveal-label'
import { sideChatTitle } from '@/lib/side-chat-title'
import { isUnread } from '@/lib/sidebar-sessions'
import { resolveSessionWorkspace } from '@/lib/workspace'
import { featureTabValue, type PanelTab } from '@/stores/react/panel-state'
import type { BrowserTab as BrowserSource } from '@/stores/react/browser'
import { BROWSER_BLANK_URL, compactBrowserAddress } from '@shared/browser/browser-navigation'
import { DropdownMenuItem, DropdownMenuSeparator } from '../ui/DropdownMenu'
import { Spinner } from '../ui/Spinner'
import { StatusDot } from '../ui/StatusDot'
import { FileTypeIcon } from './FileTypeIcon'
import { OpenInDefaultItem, OpenWithSubmenu } from './OpenWithMenu'
import { TabFrame, type TabProps } from './TabFrame'

type KindProps<K extends PanelTab['kind']> = TabProps<Extract<PanelTab, { kind: K }>>

/** 每种标签自己订阅名称、图标要用的数据：别的标签、别的会话变化时它不重绘。 */
export const KindTab = memo(function KindTab({ tab, ...props }: TabProps) {
  if ('registration' in tab) return <FeatureTab {...props} tab={tab} />
  switch (tab.kind) {
    case 'file':
      return <FileTab {...props} tab={tab} />
    case 'review':
      return <ReviewTab {...props} tab={tab} />
    case 'browser':
      return <BrowserTab {...props} tab={tab} />
    case 'mcpApp':
      return <McpAppTab {...props} tab={tab} />
    case 'sideChat':
      return <SideChatTab {...props} tab={tab} />
    case 'subAgent':
      return <SubAgentTab {...props} tab={tab} />
  }
})

function FileTab(props: KindProps<'file'>) {
  const { workbench } = useApplication(),
    { panels } = useShell(),
    { t } = useCoreMessages(),
    { copyPath, reveal } = useFileActions(),
    { id, path, preview } = props.tab
  // 还没选文件的「打开文件」标签
  if (!path) return <TabFrame {...props} icon={<IconFileText className="size-4" />} title={t('sidePanel.file.emptyTitle')} />
  const name = displayFileName(path)
  return (
    <TabFrame
      {...props}
      icon={<FileTypeIcon name={name} className="size-4" />}
      title={name}
      tooltip={<FilePath tab={props.tab} />}
      italic={preview}
      onDoubleClick={() => panels.pinFile(id)}
      menu={
        workbench &&
        ((after) => (
          <>
            <OpenInDefaultItem path={path} />
            <OpenWithSubmenu path={path} />
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={after(() => copyPath(path))}>{t('sidePanel.tabMenu.file.copyPath')}</DropdownMenuItem>
            <DropdownMenuItem onSelect={after(() => reveal(path))}>{t(revealInFileManagerKey())}</DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        ))
      }
    />
  )
}
/** 工作区内的完整路径。 */
function FilePath({ tab }: { tab: Extract<PanelTab, { kind: 'file' }> }) {
  const { workspace } = useApplication(),
    { sidebar } = useShell(),
    homeDir = useStore(sidebar.store, (s) => s.homeDir),
    cwd = useStore(workspace.store, (s) => resolveSessionWorkspace(s.sessions.get(tab.ownerId), [...s.projects]).cwd)
  return displayWorkspaceFilePath(tab.path, { cwd, homeDir })
}

function ReviewTab(props: KindProps<'review'>) {
  const { t } = useCoreMessages()
  return <TabFrame {...props} icon={<IconGitCompare className="size-4" />} title={t('sidePanel.tabs.review')} />
}

function BrowserTab(props: KindProps<'browser'>) {
  const { browserRuntime } = useApplication(),
    { panels } = useShell(),
    { t } = useCoreMessages(),
    { id } = props.tab,
    source = useStore(browserRuntime.store, (s) => s.tabs.get(id))
  // 空白页判断在前：它没发起过导航，不该说成站点打不开；失败页没有文档标题，不能落到通用「浏览器」。
  // 文档标题出来前退回主机名，通用「浏览器」既认不出是哪个标签，也看不出正在打开什么。
  const title =
    source?.url === BROWSER_BLANK_URL
      ? t('sidePanel.browser.newTab')
      : source?.failure
        ? t('sidePanel.browser.error.title.siteUnreachable')
        : source?.title || compactBrowserAddress(source?.url ?? '') || t('sidePanel.tabs.browser')
  // 地址栏常驻显示地址，不再弹提示
  return (
    <TabFrame
      {...props}
      icon={<BrowserIcon source={source} />}
      title={title}
      menu={(after) => (
        <>
          <DropdownMenuItem onSelect={after(() => panels.openBrowser(id))}>
            {t('sidePanel.tabMenu.browser.openRight')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={after(() => browserRuntime.reload(id))}>
            {t('sidePanel.tabMenu.browser.reload')}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={after(() => panels.openBrowser(id, browserRuntime.store.getState().tabs.get(id)?.url))}>
            {t('sidePanel.tabMenu.browser.duplicate')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
        </>
      )}
    />
  )
}
function BrowserIcon({ source }: { source: BrowserSource | undefined }) {
  const [failed, setFailed] = useState<string | null>(null)
  // Agent 正在控制的标签显示与光标同款的圆点（带外圈），不显示 favicon
  if (source?.turnId)
    return (
      <span data-browser-tab-agent-icon className="relative flex size-4 items-center justify-center">
        <span className="absolute size-4 rounded-full bg-primary/15" aria-hidden="true" />
        <span className="relative size-2 rounded-full bg-primary ring-2 ring-primary-foreground" aria-hidden="true" />
      </span>
    )
  // 加载中先顶掉 favicon：切走的后台标签也能看出还没加载完；空白页不发起导航，不算加载
  if (source?.loading && source.url !== BROWSER_BLANK_URL) return <Spinner />
  const favicon = source?.faviconUrl
  return favicon && favicon !== failed ? (
    <img data-browser-tab-favicon src={favicon} alt="" aria-hidden="true" className="size-4 object-contain" onError={() => setFailed(favicon)} />
  ) : (
    <IconWorldMap data-browser-tab-favicon-fallback className="size-4" />
  )
}

function McpAppTab(props: KindProps<'mcpApp'>) {
  const { mcpApps } = useApplication(),
    { t } = useCoreMessages(),
    item = useStore(mcpApps.store, (s) => s.entries.get(props.tab.key)?.item)
  return (
    <TabFrame
      {...props}
      icon={<IconAppWindow className="size-4" />}
      title={item?.tool ?? t('sidePanel.tabs.mcpApp')}
      tooltip={item?.resourceUri}
    />
  )
}

/** 侧聊以自己的第一句话为名；图标位先显示待处理交互的红点，再是未读回复的主色点。 */
function SideChatTab(props: KindProps<'sideChat'>) {
  const { sideChats, workspace, interactions } = useApplication(),
    { t } = useCoreMessages(),
    sessionId = useStore(sideChats.store, (s) => s.tabs.get(props.tab.id)?.sessionId) ?? '',
    title = useStore(workspace.messages.store, (s) => sideChatTitle(s.messages.get(sessionId) ?? [])),
    action = useStore(interactions.store, (s) => s.requests.some((item) => item.sessionId === sessionId)),
    unread = useStore(workspace.store, (s) => isUnread(s.sessions.get(sessionId)?.readState))
  return (
    <TabFrame
      {...props}
      icon={
        action ? (
          <StatusDot tone="danger" label={t('sidebar.actionRequired')} />
        ) : unread ? (
          <StatusDot tone="info" label={t('sidebar.unreadReply')} />
        ) : (
          <IconMessageCirclePlus className="size-4" />
        )
      }
      title={title || t('sidePanel.tabs.sideChat')}
      tooltip={title}
    />
  )
}

function SubAgentTab(props: KindProps<'subAgent'>) {
  const { t } = useCoreMessages(),
    { label } = props.tab
  return (
    <TabFrame
      {...props}
      icon={<IconRobotFace className="size-4" />}
      title={label || t('sidePanel.tabs.subAgent')}
      tooltip={label}
    />
  )
}

/** 名称、提示与置灰由插件的取值函数给出：切换语言或插件调用 `invalidate()` 后重新取。 */
function FeatureTab(props: TabProps<Extract<PanelTab, { registration: unknown }>>) {
  const { features } = useShell()
  useCoreMessages()
  useStore(features.registry.store, (s) => s.revision)
  const spec = props.tab.registration.feature.sidePanelTab!,
    value = featureTabValue(props.tab),
    Icon = spec.icon
  return (
    <TabFrame
      {...props}
      icon={<Icon className="size-4" />}
      title={spec.title(value)}
      tooltip={spec.tooltip?.(value)}
      dimmed={spec.dimmed?.(value)}
    />
  )
}
