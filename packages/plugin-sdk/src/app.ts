/** 插件公开的 React 组件与窄操作；运行时由应用行以同名具名导出提供。 */
/// <reference lib="dom" />
import type { ComponentPropsWithoutRef, ComponentType, ForwardRefExoticComponent, PointerEventHandler, PointerEvent, ReactElement, ReactNode, Ref, RefAttributes, UIEventHandler } from 'react'
import type { FeatureIcon, MessageScope, TabSurface } from './features.js'

export interface ButtonProps extends ComponentPropsWithoutRef<'button'> {
  variant?: 'default' | 'destructive' | 'outline' | 'secondary' | 'ghost' | 'link' | null
  /** 高度 xs 24、sm 28、md 32（默认）、lg 36；icon-* 为同高正圆。按钮里图标的尺寸由档位决定，不要另写。 */
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl' | 'icon-xs' | 'icon-sm' | 'icon' | 'icon-lg' | null
  asChild?: boolean
}
export interface SegmentedControlOption<T extends string = string> {
  value: T
  label: ReactNode
  icon?: ReactNode
  disabled?: boolean
  controls?: string
  id?: string
}
export interface SegmentedControlProps<T extends string = string> {
  value: T
  onValueChange(value: NoInfer<T>): void
  options: readonly SegmentedControlOption<T>[]
  label: string
  size?: 'xs' | 'sm' | 'md'
  role?: 'group' | 'radiogroup' | 'tablist'
  equalWidth?: boolean
  disabled?: boolean
  className?: string
}
export interface SearchInputProps extends Omit<ComponentPropsWithoutRef<'input'>, 'size'> {
  variant?: 'pill' | 'surface'
  size?: 'sm' | 'md'
  onValueChange?(value: string): void
  clearLabel?: string
  onClear?(): void
  containerClassName?: string
}
export interface SplitButtonProps extends ComponentPropsWithoutRef<'div'> {
  label?: string
}
export interface SurfaceCardProps extends ComponentPropsWithoutRef<'div'> {
  /** section 是分组卡片，form 是表单卡片，inset 是弹窗里的列表框，output 是对话产出卡；section 与 inset 自动在直接子项之间画分隔线。 */
  variant?: 'section' | 'form' | 'inset' | 'output'
  as?: 'section' | 'div' | 'ul'
}
export interface SettingsPageProps {
  title: string; description?: ReactNode; back?: boolean; onBack?: () => void
  titleSuffix?: ReactNode; action?: ReactNode; toolbar?: ReactNode; footer?: ReactNode; children?: ReactNode
}
export interface FeaturePageProps {
  title: string; description?: ReactNode; titleSuffix?: ReactNode; actions?: ReactNode
  /** 页内的二级页传入，在标题左侧显示返回键。 */
  onBack?: () => void
  onScroll?: UIEventHandler<HTMLDivElement>; children?: ReactNode
}
export interface FeatureIntroProps {
  icon: FeatureIcon; title: string; description: string; action: ReactNode
  points: { key: string; icon: FeatureIcon; title: string; description: string }[]
}
export interface FeatureStatusProps {
  /** active 是正常运行，idle 是停着，attention 要用户处理。 */
  tone: 'active' | 'idle' | 'attention'
  title: string; detail?: string | undefined; action?: ReactNode; children?: ReactNode
}
export interface FeatureStatsProps {
  /** 给 onClick 的数字可以点，跳到它代表的内容。 */
  items: { key: string; value: string; label: string; onClick?: (() => void) | undefined }[]
}
export interface FeatureStepsProps {
  steps: { key: string; title: string; hint?: string | undefined; action?: ReactNode }[]
}
export interface FeatureTilesProps {
  /** 给 onClick 的块可以点；不给的只作说明。 */
  items: { key: string; icon: FeatureIcon; title: string; description?: string | undefined; onClick?: (() => void) | undefined }[]
}
export interface ChatSummarySectionProps {
  title: string
  /** 标题后的数量，已按语言格式化。 */
  count?: string | undefined
  /** 标题行右侧的操作。 */
  action?: ReactNode
  children?: ReactNode
}
export interface ChatSummaryRowProps {
  icon: FeatureIcon; label: string
  /** 行尾的短信息，已按语言格式化。 */
  meta?: string | undefined
  /** 悬停时显示的全文，如路径、网址。 */
  title?: string | undefined
  /** 给了才可以点。 */
  onClick?: (() => void) | undefined
  /**
   * 行尾操作：悬停或键盘聚焦这一行时出现的图标按钮，样式由应用统一画；`label` 同时用作 tooltip 与 `aria-label`，
   * `busy` 时显示转圈并禁用。点它不触发整行的 `onClick`。
   */
  action?: { icon: FeatureIcon; label: string; onClick(): void; busy?: boolean | undefined } | undefined
}
export interface SettingsGroupProps {
  title?: string; description?: ReactNode; variant?: 'rows' | 'form' | 'plain'
  titlePrefix?: ReactNode; titleSuffix?: ReactNode; action?: ReactNode; children?: ReactNode
}
export interface SettingsRowProps {
  title: string; description?: string; truncateTitle?: boolean; titleSuffix?: ReactNode
  action?: ReactNode; content?: ReactNode; children?: ReactNode; className?: string
  /** 要用户处理的行，整行铺警示底色。 */
  attention?: boolean
}
export interface AppPreferences { get(key: string, fallback: unknown): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
export interface AppChat {
  /** 当前主会话；新草稿也有 id，侧聊不改变此值。 */
  readonly sessionId: string | null
  /** 首次发送前为 null，不因读取此值而创建宿主会话。 */
  readonly hostSessionId: string | null
  /** 回到聊天并定位；侧聊只定位本窗口已有标签。不可见/归档/缺失时返回 false。 */
  openSession(sessionId: string): boolean
  /**
   * 显式目标的独立文本输入，保留该会话 composer 草稿，复用发送/排队/插话门禁。
   * 不自动停止、不重试或重发；false 可能已有失败气泡，不能据此自动重发。
   * 普通发送等流结束，队列/插话等宿主提交返回。hook 卸载后拒绝新的操作。
   */
  sendMessage(sessionId: string, content: string): Promise<boolean>
}
export interface AppSidePanel {
  /** 当前会话或固定视图的标签作用域；不包含应用内部状态。 */
  readonly scopeKey: string | null
  /**
   * 经注册定义在右栏创建并激活功能标签；旧版 'bottom' 也映射到右栏。
   * 给了 `data` 时用它建标签，不调 `create.available` 与 `create.data`，用于从别处打开指向具体内容的标签；`singleton` 的标签已有时只激活。
   */
  openFeatureTab(featureId: string, surface?: TabSurface, data?: unknown): boolean
  /** 仅修改匹配功能 id 的既有标签，支持后台作用域；卸载后的旧 hook 不再生效。 */
  updateFeatureTab<D>(featureId: string, tabId: string, update: (data: D) => D): void
}
export interface AppLogger {
  debug(message: string, ...details: unknown[]): void
  info(message: string, ...details: unknown[]): void
  warn(message: string, ...details: unknown[]): void
  error(message: string, ...details: unknown[]): void
}
export interface DialogProps { open?: boolean; onOpenChange?(open: boolean): void; children?: ReactNode }
export interface DialogContentProps extends ComponentPropsWithoutRef<'div'> {
  hideClose?: boolean
  /** 宽度档：sm 384px（单个确认）、md 448px（默认，普通表单）、lg 576px（列表与较长内容）。不要再写 max-w-*。 */
  size?: 'sm' | 'md' | 'lg'
  onOpenAutoFocus?(event: Event): void
  onCloseAutoFocus?(event: Event): void
}
export interface ScrollAreaProps extends Omit<ComponentPropsWithoutRef<'div'>, 'onScroll'> {
  /** 落在滚动视口上的 class，如焦点环、横向溢出。 */
  viewportClassName?: string
  /** 滚动视口元素；需要读写滚动位置或观察尺寸时使用。 */
  viewportRef?: Ref<HTMLDivElement>
  onScroll?: UIEventHandler<HTMLDivElement>
  /** 画覆盖式滚动条的方向，默认只有纵向；没有滚动条的方向不滚动。 */
  scrollbars?: 'vertical' | 'horizontal' | 'both'
}
export interface SwitchProps extends Omit<ComponentPropsWithoutRef<'button'>, 'onChange'> {
  checked: boolean
  onCheckedChange(value: boolean): void
  /** md 20×36（默认，设置行）；sm 16×28（菜单与工具条里的行内开关）。 */
  size?: 'md' | 'sm'
}
export interface CheckboxProps extends Omit<ComponentPropsWithoutRef<'button'>, 'onChange'> {
  /** 'indeterminate' 表示部分选中。 */
  checked: boolean | 'indeterminate'
  onCheckedChange(value: boolean): void
}
export type StatusTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'
export interface BadgeProps extends ComponentPropsWithoutRef<'span'> { tone?: StatusTone }
export interface StatusDotProps { tone?: StatusTone; label?: string; className?: string }
export interface SpinnerProps { size?: 'sm' | 'md'; label?: string; className?: string }
export interface NoticeProps {
  tone?: Exclude<StatusTone, 'neutral'>
  /** 一句话结论。 */
  title: ReactNode
  /** 补充说明，灰色小字。 */
  children?: ReactNode
  /** 右侧操作，如「重试」按钮。 */
  action?: ReactNode
  className?: string
}
export interface EmptyStateProps {
  /** 图标元素，尺寸和颜色由组件决定。 */
  icon?: ReactNode
  /** 一句话说明现状。 */
  title: ReactNode
  /** 灰色补充说明。 */
  description?: ReactNode
  /** 下方的操作按钮。 */
  action?: ReactNode
  /** 撑满所在区域并居中。 */
  fill?: boolean
  /** `destructive` 用于整块内容打不开，图标变红并立即朗读；`intro` 用于还没开始用的功能的首屏介绍，图标用主色、标题大一档。 */
  tone?: 'intro' | 'destructive'
  className?: string
}
export interface DialogHeaderProps extends ComponentPropsWithoutRef<'div'> {
  /** 标题左侧的 20px 图标，颜色由传入的图标带；直接显示，不垫底色块。 */
  icon?: ReactNode
}
export interface ProgressProps extends Omit<ComponentPropsWithoutRef<'div'>, 'children'> {
  /** 0–1；不给表示总量未知，显示循环滚动的进行态。 */
  value?: number
  tone?: 'primary' | 'warning' | 'danger'
  /** 读屏朗读的名称。 */
  label: string
}
export interface InputProps extends Omit<ComponentPropsWithoutRef<'input'>, 'size'> {
  /** md 32px（默认）、sm 28px，与按钮同档；不要再写 h-*。 */
  size?: 'md' | 'sm'
}
export interface AppWorkspace {
  readonly sessionId: string | null
  readonly hostSessionId: string | null
  readonly cwd: string | null
  readonly localAvailable: boolean
  readonly settingsOpen: boolean
}
export interface ColResizeHandleProps extends Omit<ComponentPropsWithoutRef<'div'>, 'onLostPointerCapture'> {
  tooltip?: string; highlight?: boolean; disabled?: boolean; edge?: 'left' | 'right'
}
export interface ColResizeOptions {
  width(): number; min(): number; max(): number; onResize(width: number): void
  edge?(): 'left' | 'right'; onStart?(): void; onFinish?(): void
}
export interface ColResize {
  startResize: PointerEventHandler<HTMLDivElement>
  resize: PointerEventHandler<HTMLDivElement>
  finishResize(event?: PointerEvent<HTMLDivElement>): void
}
/** 操作绑定本次注册代际；撤销后旧句柄失效。打开会话只在定位成功后返回 true。 */
export interface FeatureActions {
  openView(): boolean
  openSettings(): boolean
  /** 切到一个顶层模式（`FeatureMode.id`，应用自带的是 `'work'`）并打开它的主页面；此刻没有这个模式时返回 false。 */
  openMode(modeId: string): boolean
  /** 已归档来源只读打开并保留归档状态；缺失或不归当前主体时返回 false。 */
  openSession(sessionId: string): Promise<boolean>
  openInSidePanel(url: string): Promise<void>
  notify(notification: { title: string; body: string; onClick?(): void }): Promise<boolean>
}
// ── 组件与应用操作 ──────────────────────────────────────────

/** 在组件中取得本功能的窄操作；不开放应用状态或通用 IO。 */
export declare const useFeatureActions: (featureId: string) => FeatureActions

/** 原生窗口焦点；未完成首读时按未聚焦处理。 */
export declare const useWindowFocus: () => boolean

/** 列宽拖拽手柄；接收原生 div props，事件与宽度由调用方配合 hook 管理。 */
export declare const ColResizeHandle: ComponentType<ColResizeHandleProps>

/** 列宽指针手势；读取最新尺寸并钳制范围，卸载时释放指针捕获与监听。 */
export declare const useColResize: (options: ColResizeOptions) => ColResize

/** 下拉菜单根；open/onOpenChange 可受控，组合项放在 children。 */
export declare const DropdownMenu: ComponentType<{ children?: ReactNode; open?: boolean; onOpenChange?(open: boolean): void }>

/** 下拉菜单触发器；asChild 合并到唯一子元素，转发 ref。 */
export declare const DropdownMenuTrigger: ForwardRefExoticComponent<ComponentPropsWithoutRef<'button'> & { asChild?: boolean } & RefAttributes<HTMLButtonElement>>

/** 下拉菜单浮层；支持方向、对齐及关闭后的焦点交接。 */
export declare const DropdownMenuContent: ForwardRefExoticComponent<ComponentPropsWithoutRef<'div'> & { side?: 'top' | 'right' | 'bottom' | 'left'; align?: 'start' | 'center' | 'end'; onCloseAutoFocus?(event: Event): void } & RefAttributes<HTMLDivElement>>

/** 下拉菜单操作项；onSelect 可阻止默认关闭，disabled 时不可选。删除、移除这类操作用 variant="destructive"，需要留意的项用 variant="warning"，不要自己写颜色。 */
export declare const DropdownMenuItem: ForwardRefExoticComponent<Omit<ComponentPropsWithoutRef<'div'>, 'onSelect'> & { disabled?: boolean; variant?: 'default' | 'warning' | 'destructive'; onSelect?(event: Event): void } & RefAttributes<HTMLDivElement>>

/** 菜单分组标题，不参与键盘选项导航。 */
export declare const DropdownMenuLabel: ForwardRefExoticComponent<ComponentPropsWithoutRef<'div'> & RefAttributes<HTMLDivElement>>

/** 菜单单选组；使用 value/onValueChange。 */
export declare const DropdownMenuRadioGroup: ForwardRefExoticComponent<ComponentPropsWithoutRef<'div'> & { value?: string; onValueChange?(value: string): void } & RefAttributes<HTMLDivElement>>

/** 菜单单选项；value 必填，选中项在右侧显示对勾，沿用键盘导航与禁用语义。 */
export declare const DropdownMenuRadioItem: ForwardRefExoticComponent<Omit<ComponentPropsWithoutRef<'div'>, 'onSelect'> & { value: string; disabled?: boolean; onSelect?(event: Event): void } & RefAttributes<HTMLDivElement>>

/** 菜单勾选项；选中时在右侧显示对勾，只有勾选与不勾选两态。 */
export declare const DropdownMenuCheckboxItem: ForwardRefExoticComponent<Omit<ComponentPropsWithoutRef<'div'>, 'onSelect'> & { checked?: boolean; onCheckedChange?(checked: boolean): void; disabled?: boolean; onSelect?(event: Event): void } & RefAttributes<HTMLDivElement>>

/** 下拉菜单分隔线；接收 className。 */
export declare const DropdownMenuSeparator: ComponentType<{ className?: string }>

/** 行情图表；只消费数据，不请求行情；范围/缩放事件由调用方按标的保存。 */
export declare const StockChart: ComponentType<StockChartProps>

/** 图表支持的副图、叠加指标及量比基准天数，只读共享常量。 */
export declare const stockChartOptions: StockChartOptions

/** 上下文菜单根；支持右键和键盘触发，列表可用 modal=false 允许直接右键换目标。 */
export declare const ContextMenu: ComponentType<{ children?: ReactNode; onOpenChange?(open: boolean): void; modal?: boolean }>

/** 上下文菜单触发区；asChild 合并到子元素，可禁用。 */
export declare const ContextMenuTrigger: ForwardRefExoticComponent<ComponentPropsWithoutRef<'span'> & { asChild?: boolean; disabled?: boolean } & RefAttributes<HTMLSpanElement>>

/** 上下文菜单浮层；关闭时可控制焦点恢复。 */
export declare const ContextMenuContent: ForwardRefExoticComponent<ComponentPropsWithoutRef<'div'> & { onCloseAutoFocus?(event: Event): void } & RefAttributes<HTMLDivElement>>

/** 上下文菜单项；onSelect 可阻止默认关闭，禁用项不执行。 */
export declare const ContextMenuItem: ForwardRefExoticComponent<Omit<ComponentPropsWithoutRef<'div'>, 'onSelect'> & { disabled?: boolean; variant?: 'default' | 'warning' | 'destructive'; onSelect?(event: Event): void } & RefAttributes<HTMLDivElement>>

/** 上下文菜单分隔线。 */
export declare const ContextMenuSeparator: ComponentType

/** 上下文菜单的子菜单根，包住 ContextMenuSubTrigger 与 ContextMenuSubContent；open/onOpenChange 可受控。 */
export declare const ContextMenuSub: ComponentType<{ children?: ReactNode; open?: boolean; onOpenChange?(open: boolean): void }>

/** 打开子菜单的一项，右侧自带箭头；图标放在文字前，可禁用。 */
export declare const ContextMenuSubTrigger: ForwardRefExoticComponent<ComponentPropsWithoutRef<'div'> & { disabled?: boolean } & RefAttributes<HTMLDivElement>>

/** 子菜单浮层。 */
export declare const ContextMenuSubContent: ForwardRefExoticComponent<ComponentPropsWithoutRef<'div'> & RefAttributes<HTMLDivElement>>

/** 上下文菜单的勾选项，勾选时左侧显示对勾；onSelect 里 preventDefault 后菜单不关，可连续勾选多项。 */
export declare const ContextMenuCheckboxItem: ForwardRefExoticComponent<Omit<ComponentPropsWithoutRef<'div'>, 'onSelect'> & { checked?: boolean; onCheckedChange?(checked: boolean): void; disabled?: boolean; onSelect?(event: Event): void } & RefAttributes<HTMLDivElement>>

/** 聊天区摘要卡片里的一个区块：标题、数量、操作和一组行。 */
export declare const ChatSummarySection: ComponentType<ChatSummarySectionProps>

/** 摘要卡片区块里的一行：图标、一行截断的文字、行尾信息和可选的行尾操作。 */
export declare const ChatSummaryRow: ComponentType<ChatSummaryRowProps>

/** 只读工作区；命令取值变化由插件显式 invalidate。 */
export declare const useWorkspace: () => AppWorkspace

/** 判断组合键是否由应用注册，避免插件抢走应用快捷键。 */
export declare const useAppShortcut: () => (combo: string) => boolean

/** 将原生键盘事件规范为应用组合键；不可识别时返回 null。 */
export declare const keyCombo: (event: KeyboardEvent) => string | null

/** 从拖入的 FileList 提取本机文件路径，不开放通用 IPC 或文件读取。 */
export declare const droppedFilePaths: (files: FileList | null | undefined) => string[]

/** 在当前应用外壳显示成功或失败提示，`page` 为页面模式（顶栏下方、按内容撑宽，弹窗与设置子页用）；组件内调用 hook。 */
export declare const useShellNotice: () => {
  showNotice(
    type: 'success' | 'error',
    message: string,
    options?: { page?: boolean; durationMs?: number; actions?: { label: string; onClick(): void }[] },
  ): void
}

/** 页面标题与可选说明、后缀和操作区域，均用 React 节点传递。 */
export declare const PageHeading: ComponentType<{ title: string; description?: ReactNode; titleSuffix?: ReactNode; actions?: ReactNode; onBack?(): void }>

/** 功能页外壳：整页滚动，列宽与设置页相同，页头右侧放设置入口等操作；ref 指向滚动容器。 */
export declare const FeaturePage: ForwardRefExoticComponent<FeaturePageProps & RefAttributes<HTMLDivElement>>

/** 功能页卡头的图标：20px 主色图标，不垫底色块。 */
export declare const FeatureBadge: ComponentType<{ icon: FeatureIcon }>

/** 名字首字的头像，给人、会话、团队和账户；前缀括号不算名字。 */
export declare const FeatureMonogram: ComponentType<{ name: string }>

/** 功能还没开始用时的首屏：图标、标题、说明、三个要点和一个主操作。 */
export declare const FeatureIntro: ComponentType<FeatureIntroProps>

/** 功能正在用时的第一张卡片：状态、说明和操作，children 是同一张卡片的下面几行。 */
export declare const FeatureStatus: ComponentType<FeatureStatusProps>

/** 卡片里并排的关键数字，可以点。 */
export declare const FeatureStats: ComponentType<FeatureStatsProps>

/** 用户要按顺序做的几步，行尾可放按钮。 */
export declare const FeatureSteps: ComponentType<FeatureStepsProps>

/** 并排的几块：可点的入口或用法说明。 */
export declare const FeatureTiles: ComponentType<FeatureTilesProps>

/** 弹出层根；open/onOpenChange 可受控。 */
export declare const Popover: ComponentType<{ open?: boolean; onOpenChange?(open: boolean): void; children?: ReactNode }>

/** 弹出层的独立定位锚点；不强制成为可点击按钮，转发 ref。 */
export declare const PopoverAnchor: ForwardRefExoticComponent<ComponentPropsWithoutRef<'div'> & { asChild?: boolean } & RefAttributes<HTMLDivElement>>

/** 弹出层按钮；asChild 合并到唯一子元素，转发 ref。 */
export declare const PopoverTrigger: ForwardRefExoticComponent<ComponentPropsWithoutRef<'button'> & { asChild?: boolean } & RefAttributes<HTMLButtonElement>>

/** 弹出层内容；支持定位（`sideOffset`、`collisionPadding` 默认均为 8）、焦点交接与可阻止的外部交互事件。 */
export declare const PopoverContent: ForwardRefExoticComponent<ComponentPropsWithoutRef<'div'> & { side?: 'top' | 'right' | 'bottom' | 'left'; align?: 'start' | 'center' | 'end'; sideOffset?: number; collisionPadding?: number | Partial<Record<'top' | 'right' | 'bottom' | 'left', number>>; onOpenAutoFocus?(event: Event): void; onCloseAutoFocus?(event: Event): void; onInteractOutside?(event: Event): void } & RefAttributes<HTMLDivElement>>

/** 悬停卡片根；悬停或聚焦触发区域延迟展开详情浮卡，支持受控与开合延迟。 */
export declare const HoverCard: ComponentType<{ open?: boolean; defaultOpen?: boolean; onOpenChange?(open: boolean): void; openDelay?: number; closeDelay?: number; children?: ReactNode }>

/** 悬停卡片触发区域；asChild 合并到唯一子元素，转发 ref。 */
export declare const HoverCardTrigger: ForwardRefExoticComponent<ComponentPropsWithoutRef<'a'> & { asChild?: boolean } & RefAttributes<HTMLAnchorElement>>

/** 悬停卡片内容；支持定位（`sideOffset` 默认 6、`collisionPadding` 默认 8）与标准 div props。盖在列表和卡片上时传 `solid`，实心底不透出下面的字。 */
export declare const HoverCardContent: ForwardRefExoticComponent<ComponentPropsWithoutRef<'div'> & { solid?: boolean; side?: 'top' | 'right' | 'bottom' | 'left'; align?: 'start' | 'center' | 'end'; sideOffset?: number; alignOffset?: number; collisionPadding?: number | Partial<Record<'top' | 'right' | 'bottom' | 'left', number>> } & RefAttributes<HTMLDivElement>>

/** 覆盖式滚动区域：滚动条浮在内容上、指针进入且溢出时显示；其余 div props 落在根上。 */
export declare const ScrollArea: ForwardRefExoticComponent<ScrollAreaProps & RefAttributes<HTMLDivElement>>

/** 当前应用版本，只读标量，不提供主进程对象。 */
export declare const appInfo: { readonly version: string }

/** 受控开关；使用 checked/onCheckedChange，转发按钮 ref。 */
export declare const Switch: ForwardRefExoticComponent<SwitchProps & RefAttributes<HTMLButtonElement>>

/** 受控复选框；label 用 htmlFor 指向它的 id 即可点击切换。 */
export declare const Checkbox: ForwardRefExoticComponent<CheckboxProps & RefAttributes<HTMLButtonElement>>

/** 状态与分类徽标（20px 胶囊、12px 字）；颜色只给需要用户留意的状态，className 只用于布局。 */
export declare const Badge: ComponentType<BadgeProps>

/** 6px 状态圆点；有 label 时朗读，否则对读屏隐藏。 */
export declare const StatusDot: ComponentType<StatusDotProps>

/** 加载转圈，颜色跟随文字；放进 Button 时尺寸由按钮档位决定。 */
export declare const Spinner: ComponentType<SpinnerProps>

/** 行内提示条：表单、卡片、面板里的结果与错误提示。 */
export declare const Notice: ComponentType<NoticeProps>

/** 空状态：列表、页面或搜索没有内容时显示。 */
export declare const EmptyState: ComponentType<EmptyStateProps>

/** 进度条；value 取 0–1，不给表示进行中但总量未知。用量类指标可传 role="meter"。 */
export declare const Progress: ComponentType<ProgressProps>

/** 加载占位条；尺寸由调用方给。 */
export declare const Skeleton: ComponentType<ComponentPropsWithoutRef<'div'>>

/** 合并 class 名；后写的 Tailwind 工具类覆盖先写的同类。只用于布局，组件外观交给组件自己。 */
export declare function cn(...inputs: Array<string | false | null | undefined | 0>): string

/** 提示根；子项组合触发器和内容，隐藏后撤销提示。 */
export declare const Tooltip: ComponentType<{ children?: ReactNode }>

/** 提示触发按钮；asChild 合并到唯一子元素，转发 ref。 */
export declare const TooltipTrigger: ForwardRefExoticComponent<ComponentPropsWithoutRef<'button'> & { asChild?: boolean } & RefAttributes<HTMLButtonElement>>

/** 提示浮层；支持方向与标准 div props。 */
export declare const TooltipContent: ForwardRefExoticComponent<ComponentPropsWithoutRef<'div'> & { side?: 'top' | 'right' | 'bottom' | 'left' } & RefAttributes<HTMLDivElement>>

/** 按钮；默认 type=button，使用 variant/size 与原生事件，asChild 转交唯一子元素。 */
export declare const Button: ForwardRefExoticComponent<ButtonProps & RefAttributes<HTMLButtonElement>>

/** 全胶囊分段切换控件；支持 `xs`/`sm`/`md` 尺寸、`group`/`tablist` 语义与等宽模式。 */
export declare const SegmentedControl: <T extends string>(props: SegmentedControlProps<T>) => ReactElement

/** 统一搜索框；默认 `pill` 全胶囊软凹槽（域 C 工具栏），`surface` 为柔和圆角实体面（域 B 页面/弹窗），转发 input ref。 */
export declare const SearchInput: ForwardRefExoticComponent<SearchInputProps & RefAttributes<HTMLInputElement>>

/** 全胶囊一体化拆分按钮容器；自动拼合左右相邻 Button（含 Tooltip/Dropdown 包装触发器）并折叠共享描边缝。 */
export declare const SplitButton: ForwardRefExoticComponent<SplitButtonProps & RefAttributes<HTMLDivElement>>

/** 域 B 表面卡片（浅纯白/深 `#1f1f1f`）：`section` 为 16px 分组卡（自动补内分隔线），`output` 为 12px 对话产出卡。 */
export declare const SurfaceCard: ForwardRefExoticComponent<SurfaceCardProps & RefAttributes<HTMLDivElement>>

/** 输入框；使用原生 value/onChange 或 defaultValue，转发 input ref。 */
export declare const Input: ForwardRefExoticComponent<InputProps & RefAttributes<HTMLInputElement>>

/** 多行输入框；使用原生表单 props，转发 textarea ref。 */
export declare const Textarea: ForwardRefExoticComponent<ComponentPropsWithoutRef<'textarea'> & RefAttributes<HTMLTextAreaElement>>

/** 对话框根；使用 open/onOpenChange 和 children。 */
export declare const Dialog: ComponentType<DialogProps>

/** 模态内容；管理焦点约束与恢复，支持 hideClose 与焦点事件。 */
export declare const DialogContent: ForwardRefExoticComponent<DialogContentProps & RefAttributes<HTMLDivElement>>

/** 对话框标题区，接收原生 div props 与 children。 */
export declare const DialogHeader: ComponentType<DialogHeaderProps>

/** 对话框操作区，接收原生 div props 与 children。 */
export declare const DialogFooter: ComponentType<ComponentPropsWithoutRef<'div'>>

/** 对话框语义标题，用于无障碍关联。 */
export declare const DialogTitle: ComponentType<ComponentPropsWithoutRef<'h2'>>

/** 对话框语义说明，用于无障碍关联。 */
export declare const DialogDescription: ComponentType<ComponentPropsWithoutRef<'p'>>

/** 沿用核心 Markdown 净化与链接处理，不执行插件自定义代码块。 */
export declare const MarkdownView: ComponentType<{ source: string; allowRemoteImages?: boolean; className?: string }>

/** 只允许 http(s)，经既有外链服务打开。 */
export declare const openExternal: (url: string) => Promise<void>

/** 只允许 http(s)，在当前视图的作用域打开内置浏览器；hook 卸载后失效。 */
export declare const useOpenInApp: () => (url: string) => Promise<void>

/** 创建带作用域的日志端口；debug/info/warn/error 接收消息与附加参数。 */
export declare const createLogger: (scope: string) => AppLogger

/** 设置页外壳；title 必填，说明、操作、返回和页脚以 props 传入。 */
export declare const SettingsPage: ComponentType<SettingsPageProps>

/** 设置分组；variant 为 rows/form/plain，内容放 children。 */
export declare const SettingsGroup: ComponentType<SettingsGroupProps>

/** 设置行；title 必填，action 为行右控件，content/children 为补充内容。 */
export declare const SettingsRow: ComponentType<SettingsRowProps>

/** 订阅后返回同一份私有文案作用域，不另建语言状态。 */
export declare const useMessages: (scope: MessageScope) => MessageScope

/** 最小聊天操作；只在应用组件树内使用，不公开 store、消息对象或服务。 */
export declare const useChat: () => AppChat

/** 当前标签作用域和本功能标签操作；修改校验注册代际，卸载后旧句柄失效。 */
export declare const useSidePanel: () => AppSidePanel

/** 自动加 feature:<id>: 前缀，禁止传入含冒号的功能 id。 */
export declare const preferences: (featureId: string) => AppPreferences

export type { StockChartInterval, StockChartPoint, StockChartCandle, StockChartSeries, StockChartPane, StockChartIntradayPane, StockChartIndicator, StockChartAdjust, StockChartCandleRange, StockChartIndicatorLine, StockChartIndicatorPane, StockChartIndicatorResult, StockChartZoomRange, StockChartOptions, StockChartMark, StockChartOverlay, StockChartOverlayStyle, StockChartEngine, StockChartStyle, StockChartPriceScaleMode, StockChartDrawing, StockChartDrawingPoint, StockChartDrawingTool, StockChartDrawingChange, StockChartDrawingMagnet, StockChartDrawingProps } from "./stock-chart.js"
import type { StockChartProps as BaseStockChartProps, StockChartCandle, StockChartCandleRange, StockChartZoomRange, StockChartOptions } from "./stock-chart.js"
export interface StockChartProps extends BaseStockChartProps {
  onCandleRangeChange?(range: StockChartCandleRange): void
  onCandleZoomRangeChange?(range: StockChartZoomRange | null): void
  /**
   * 可缩放 K 线的窗口左边剩不到一屏（缩放、拖动后，或没缩放过时范围超出已有数据）：可以往前翻一页。
   * 条件满足就会发，去重与在途由调用方判断。往 `series` 前面补 K 线时图表按补进的根数平移窗口，视野不动。
   */
  onReachStart?(): void
  /**
   * 详情 K 线（`detail` 且非 `compact`、可交互）的网格里双击了某一根：给出十字线所在的那根 K 线。
   * 任何周期都会发，要不要响应由调用方按周期判断；拖动缩放后紧跟的双击不发，单击仍只移动十字线。
   */
  onCandleDblclick?(candle: StockChartCandle): void
}
