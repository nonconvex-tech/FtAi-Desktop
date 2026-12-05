/** 插件公开的 React 组件与窄操作；运行时由应用行以同名具名导出提供。 */
/// <reference lib="dom" />
import type { ComponentPropsWithoutRef, ComponentType, ForwardRefExoticComponent, PointerEventHandler, PointerEvent, ReactElement, ReactNode, Ref, RefAttributes, UIEventHandler } from 'react'
import type { FeatureIcon, MessageScope, TabSurface } from './features.js'

/** 按钮外观。一组操作里只放一个 `primary`，其余显式写 `secondary`、`outline` 或 `ghost`；不写时是 `secondary`。 */
export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'subtle' | 'destructive' | 'destructive-ghost' | 'link'
/** 控件高度五档：`xs` 24px、`sm` 28px、`md` 32px（默认）、`lg` 36px、`xl` 40px。同一行里的控件用同一档。 */
export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl'
export interface ButtonProps extends ComponentPropsWithoutRef<'button'> {
  variant?: ButtonVariant | null
  size?: ButtonSize | null
  /**
   * 异步操作进行中：立即拦截点击并保留焦点，等待超过 300ms 才显示转圈，显示后至少保持 400ms，按钮宽度不变。
   * 有异步状态的按钮始终传（空闲时传 `false`）：传了才有保留宽度的内容层，不传时图标与文字直接是按钮的子元素。
   */
  loading?: boolean
  /** 文字前的图标，随尺寸缩放。 */
  icon?: ReactNode
  asChild?: boolean
}
/**
 * 图标按钮的尺寸：五档之外另有 `inline`，外观 20px、图标 14px，点击区域补到 24px；
 * 只给嵌在内容里、放不下一整档控件的图标操作（消息操作行、列表预览里的行内删除、正文行尾的展开键），工具栏与表单里仍从 `xs` 起。
 */
export type IconButtonSize = 'inline' | ButtonSize
export interface IconButtonProps extends Omit<ButtonProps, 'icon' | 'children' | 'asChild' | 'size'> {
  /** 读屏名称（`aria-label`）。纯图标按钮另配 Tooltip 显示同一段文字。 */
  label: string
  icon: ReactNode
  /** 默认 `md`（32px）。 */
  size?: IconButtonSize
}
/**
 * 芯片的移除键：`onRemove` 与 `removeLabel` 要么都传、要么都不传。
 * `removeLabel` 是移除键的读屏名称与提示文字，如「移除 3 条批注」。
 */
export type ChipRemoval = { onRemove?: undefined; removeLabel?: undefined } | { onRemove: () => void; removeLabel: string }
export type ChipProps = Omit<ComponentPropsWithoutRef<'span'>, 'children'> &
  ChipRemoval & {
    /** 前置图标，14px，次级文字色。 */
    icon?: ReactNode
    /** 标签，一行截断；限宽用 `className`（落在芯片本体上）。 */
    children: ReactNode
  }
export interface SpinnerProps {
  /** 12 / 14 / 16 / 20px，默认 `md`（16px）。 */
  size?: 'xs' | 'sm' | 'md' | 'lg'
  className?: string
  /** 读屏文字；放在已有 `aria-busy` 的容器（如 loading 的按钮）里时不给。 */
  label?: string
}
/** 徽标色调：12% 语义色浅底加同色文字。 */
export type BadgeTone = 'neutral' | 'primary' | 'success' | 'warning' | 'danger' | 'info'
export interface BadgeProps extends ComponentPropsWithoutRef<'span'> {
  tone?: BadgeTone | null
  /** 前置圆点；`pulse` 表示进行中（运行、同步），圆点外圈缓慢呼吸。与 `icon` 二选一。 */
  dot?: boolean | 'pulse'
  /** 前置图标，12px。 */
  icon?: ReactNode
}
export interface CountBadgeProps extends Omit<ComponentPropsWithoutRef<'span'>, 'children'> {
  count: number
  /** 超过即显示「max+」，默认 99。 */
  max?: number
  tone?: BadgeTone | null
}
export interface SkeletonTextProps {
  /** 行数，默认 3；多于一行时末行缩到 60%。 */
  lines?: number
  className?: string
}
export interface PendingProps {
  /** 数据是否还没到。 */
  loading: boolean
  /** 等待超过 300ms 后显示的占位，通常是按内容形状拼的骨架。 */
  fallback: ReactNode
  children: ReactNode
  className?: string
}
export interface EmptyStateProps {
  /** 16–20px 线性图标，放在圆形底座里。 */
  icon: ReactNode
  title: ReactNode
  /** 一句话说明为什么是空的、怎么让它不空。 */
  description?: ReactNode
  /** 可选的引导操作，通常一个 Button：`default` 尺寸配 `md`，`compact` 配 `sm`。 */
  action?: ReactNode
  /** `default` 用于主列与整页，`compact` 用于右栏、弹层等窄面板。 */
  size?: 'default' | 'compact'
  className?: string
}
export type TabsSize = 'sm' | 'md'
export interface TabsProps {
  value?: string
  /** 非受控时的初始标签。`value` 与 `defaultValue` 至少给一个，否则没有标签能被 Tab 键聚焦。 */
  defaultValue?: string
  onValueChange?(value: string): void
  /** 标签高度：`md`（默认）36px、13px 字；`sm` 28px、12px 字，给放不下整档的紧凑顶栏。 */
  size?: TabsSize
  className?: string
  children: ReactNode
}
export interface TabsListProps {
  /** 是否画自己的底边线，默认 `true`。放进已有底边线的顶栏时传 `false`：列表撑满那一行，选中指示条压在顶栏的底边线上。 */
  divider?: boolean
  className?: string
  children: ReactNode
  'aria-label'?: string
  'aria-labelledby'?: string
}
export interface TabsTriggerProps {
  value: string
  disabled?: boolean
  /** 标签前的图标。 */
  icon?: ReactNode
  className?: string
  children: ReactNode
}
export interface TabsContentProps {
  value: string
  className?: string
  children: ReactNode
}
export interface SegmentedOption<T extends string = string> {
  value: T
  label: ReactNode
  icon?: ReactNode
  disabled?: boolean
}
export interface SegmentedControlProps<T extends string = string> {
  options: readonly SegmentedOption<T>[]
  value?: T
  defaultValue?: T
  onValueChange?(value: T): void
  /** 高度 28 / 32px，默认 `md`。 */
  size?: 'sm' | 'md'
  disabled?: boolean
  /** 单选框的 name，参与表单提交时传；不传自动生成。 */
  name?: string
  className?: string
  /** 分组的可访问名称，与 `aria-labelledby` 二选一必填。 */
  'aria-label'?: string
  'aria-labelledby'?: string
}
export interface CheckboxProps extends Omit<ComponentPropsWithoutRef<'input'>, 'type' | 'size' | 'children'> {
  /** 部分选中：显示横线，读屏读作「部分选中」。点击后浏览器会清掉它，受控用法要在 onChange 里同步。 */
  indeterminate?: boolean
  /** 错误态：未选时描边与焦点环变红，例如必须勾选的协议。 */
  invalid?: boolean
  /** 标签文字，点击文字同样切换。 */
  children?: ReactNode
}
export interface InputProps extends Omit<ComponentPropsWithoutRef<'input'>, 'size' | 'prefix'> {
  /** 高度 24 / 28 / 32 / 36 / 40px，与 Button 同名同高，默认 `md`；同一行的控件取同一档。 */
  size?: ButtonSize
  /** 无边框形态：只用在外层容器已给出边界的地方（工具栏里的查找框、设置行里的数字框）。 */
  borderless?: boolean
  /** 前缀：图标或短文字（如「https://」），颜色取次级文字。 */
  prefix?: ReactNode
  /** 后缀：单位、清除或显示密码按钮。 */
  suffix?: ReactNode
  /** 错误态；放在 Field 里时默认跟随 Field 的 error。 */
  invalid?: boolean
  /** 每次变化抖动一次，提交时提醒这一项有问题（通常配合 invalid）。 */
  shakeKey?: number
}
export interface NumberFieldProps
  extends Omit<InputProps, 'value' | 'defaultValue' | 'onChange' | 'type' | 'min' | 'max' | 'step' | 'suffix' | 'inputMode'> {
  /** 当前值（已提交的）。 */
  value: number
  /** 提交时调用，参数已按 `min`、`max`、`step` 校正；值没变时不调用。 */
  onValueChange(value: number): void
  min?: number
  max?: number
  /** 步长，默认 1；带小数时允许输入小数。 */
  step?: number
}
export type DisclosureSize = 'xs' | 'sm'
export interface DisclosureProps {
  /** 标题文字。 */
  label: ReactNode
  /** 受控的展开状态；不传时由组件自己管理。 */
  open?: boolean
  /** 非受控时的初始状态，默认收起；要随数据重置时配合 `key` 使用。 */
  defaultOpen?: boolean
  onOpenChange?(open: boolean): void
  /** 标题按钮的档位：`sm`（默认）28px、13px 字，给表单里的分组；`xs` 24px、12px 字，给卡片、消息里的附加信息。 */
  size?: DisclosureSize
  /** 落在外层容器上，只放布局类（外边距、宽度）。 */
  className?: string
  /** 落在内容容器上，只放布局类（与标题的间距、内边距）。 */
  contentClassName?: string
  children: ReactNode
}
export interface FieldButtonProps extends Omit<ComponentPropsWithoutRef<'button'>, 'children'> {
  /** 高度 24 / 28 / 32 / 36 / 40px，与 Input 同名同高，默认 `md`。 */
  size?: ButtonSize
  /** 无边框：没有描边和底色，保留悬停浅底与键盘焦点框；用在外层已给出边界的设置行、工具栏里，与 Input 的 `borderless` 同用法。 */
  borderless?: boolean
  /** 前置图标，次级文字色，尺寸随档位。 */
  icon?: ReactNode
  /** 当前值；为空时显示 `placeholder`。 */
  children?: ReactNode
  placeholder?: string
}
export interface TextareaProps extends ComponentPropsWithoutRef<'textarea'> {
  invalid?: boolean
  shakeKey?: number
  /** 随内容增高：rows 作最少行数（默认 3），超过 maxRows 后出现滚动条。 */
  autoGrow?: boolean
  /** 自动增高的上限，默认 8 行。 */
  maxRows?: number
}
export interface FieldProps {
  label: ReactNode
  /** 填写说明：格式、用途、限制。 */
  hint?: ReactNode
  /** 错误文字。有值即为错误态，替换提示文字显示。 */
  error?: ReactNode
  /** 指定控件 id；不传时自动生成。 */
  id?: string
  className?: string
  children: ReactNode
}
export interface SwitchProps extends Omit<ComponentPropsWithoutRef<'input'>, 'type' | 'size' | 'children' | 'role'> {
  /** 轨道 36×20（默认 `md`）或 28×16（`sm`）。 */
  size?: 'sm' | 'md'
  /** 标签文字，放在开关右侧，点击同样切换。 */
  children?: ReactNode
}
export interface CardProps extends ComponentPropsWithoutRef<'div'> {
  /** `plain` 描边（默认）、`raised` 浮起、`interactive` 整卡可点（渲染成按钮）。 */
  variant?: 'plain' | 'raised' | 'interactive'
  /** 把卡片样式交给唯一的子元素，用于整卡是链接的情况。 */
  asChild?: boolean
}
export interface KbdProps extends ComponentPropsWithoutRef<'kbd'> {
  /** 单个键，或一组同时按下的键，如 `['mod', 'shift', 'p']`。 */
  keys: string | string[]
}
export interface ListRowProps extends Omit<ComponentPropsWithoutRef<'div'>, 'children'> {
  /** 标题，单行截断。 */
  children: ReactNode
  /** 前置图标，16px。 */
  icon?: ReactNode
  /** 第二行描述，单行截断。 */
  description?: ReactNode
  /** 行尾的只读信息：时间、徽标、进度环。 */
  trailing?: ReactNode
  /** 悬停或键盘聚焦时才出现的操作按钮，出现时替换掉 trailing。 */
  actions?: ReactNode
  /** 当前项：选中底色、标题加粗，并设 `aria-current="page"`。 */
  selected?: boolean
  disabled?: boolean
  /** `default` 32px，`compact` 28px。 */
  density?: 'default' | 'compact'
  /** 传了就渲染成链接，否则是按钮。 */
  href?: string
}
export type ProgressTone = 'primary' | 'success' | 'warning' | 'danger'
export interface ProgressProps extends Omit<ComponentPropsWithoutRef<'div'>, 'children'> {
  /** 当前值，0 到 max；不传或传 null 为不确定进度。 */
  value?: number | null
  max?: number
  tone?: ProgressTone
}
export interface ProgressRingProps extends Omit<ComponentPropsWithoutRef<'svg'>, 'children'> {
  value: number
  max?: number
  /** 14 / 16 / 20px，与 Spinner 同档，可以在同一位置互换。 */
  size?: 'sm' | 'md' | 'lg'
  tone?: ProgressTone
}
export interface SettingsPageProps {
  title: string; description?: ReactNode; back?: boolean; onBack?: () => void
  titleSuffix?: ReactNode; action?: ReactNode; toolbar?: ReactNode; footer?: ReactNode; children?: ReactNode
}
export interface FeaturePageProps {
  title: string; description?: ReactNode; titleSuffix?: ReactNode; actions?: ReactNode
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
   * 经注册定义创建并激活功能标签；缺省使用声明的第一个面板。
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
/** 对话框宽度：`sm` 400px（确认与简单表单）、`md` 480px（默认）、`lg` 640px（列表、多段说明）。 */
export type DialogSize = 'sm' | 'md' | 'lg'
export interface DialogContentProps extends Omit<ComponentPropsWithoutRef<'div'>, 'title'> {
  /** 必填：标题，同时是读屏朗读的对话框名称。 */
  title: ReactNode
  /** 标题下的一句说明。 */
  description?: ReactNode
  size?: DialogSize
  /** 右上角关闭按钮，默认显示；提交进行中可以临时隐藏。 */
  showClose?: boolean
  onOpenAutoFocus?(event: Event): void
  onCloseAutoFocus?(event: Event): void
}
export interface ConfirmDialogProps {
  open: boolean
  onOpenChange(open: boolean): void
  title: ReactNode
  description?: ReactNode
  /** 补充内容，放在说明下方。 */
  children?: ReactNode
  /** 默认「确认」。 */
  confirmLabel?: string
  /** 默认「取消」。 */
  cancelLabel?: string
  /** 删除、清空等不可撤销的操作：确认按钮用实心危险色，打开时默认聚焦「取消」。 */
  destructive?: boolean
  /** 返回 Promise 时确认按钮转圈、对话框保持打开，完成后关闭；reject 时保持打开，错误照常抛出。 */
  onConfirm(): void | Promise<unknown>
}
export interface TooltipProps {
  /** 提示文字；为空时只渲染触发元素。 */
  content: ReactNode
  /** 快捷键提示，如 `⌘N`，以较淡的颜色跟在文字后面。 */
  shortcut?: string | undefined
  /** 触发元素：单个能转发 ref 的元素，如 Button、IconButton。 */
  children: ReactElement
  side?: 'top' | 'right' | 'bottom' | 'left'
  align?: 'start' | 'center' | 'end'
  /** 受控打开：和触发元素上的菜单互斥时用（菜单开着时传 false）。 */
  open?: boolean
  onOpenChange?(open: boolean): void
}
export interface InfoHintProps extends Omit<ComponentPropsWithoutRef<'button'>, 'children' | 'content'> {
  /** 读屏名称，说清解释的是什么，如「MACD 说明」。 */
  label: string
  /** 一两句的简短说明，悬停或键盘聚焦时显示；不传时提示显示 `label`，几段文字的说明由点击打开 Popover 或 Dialog。 */
  content?: ReactNode
  side?: TooltipProps['side']
  align?: TooltipProps['align']
}
/**
 * 各类菜单项共用的内容。文字默认一行、超长截断。
 * - `icon` 在文字前（勾选项、单选项排在对勾后面），`shortcut` 是右侧的快捷键提示，`destructive` 用危险色；
 * - `description` 是标题下的一行说明；
 * - `multiline` 是多行形态：标题与说明折行、不截断，所在菜单固定 320px 宽。只给读不全会误事的选项用。
 */
export interface MenuItemContentProps extends Omit<ComponentPropsWithoutRef<'div'>, 'onSelect'> {
  icon?: ReactNode
  shortcut?: string
  description?: ReactNode
  multiline?: boolean
  destructive?: boolean
  disabled?: boolean
  onSelect?(event: Event): void
}
/** 菜单操作项；`inset` 让没有图标的项与有图标的项对齐。onSelect 里 preventDefault 后菜单不关。 */
export interface MenuItemProps extends MenuItemContentProps {
  inset?: boolean
}
/** 菜单勾选项，勾选时左侧显示对勾；onSelect 里 preventDefault 后菜单不关，可连续勾选多项。 */
export interface MenuCheckboxItemProps extends MenuItemContentProps {
  /** `'indeterminate'` 是部分选中，显示横线；点它时 onCheckedChange 收到 true。 */
  checked?: boolean | 'indeterminate'
  onCheckedChange?(checked: boolean): void
  /** 画成复选框方框：长的多选清单里没勾的行也有框。 */
  box?: boolean
}
/** 菜单单选项，选中时左侧显示对勾；value 必填。 */
export interface MenuRadioItemProps extends MenuItemContentProps {
  value: string
}
/** 打开子菜单的一项，右侧自带箭头。 */
export interface MenuSubTriggerProps extends ComponentPropsWithoutRef<'div'> {
  icon?: ReactNode
  inset?: boolean
  disabled?: boolean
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

/** 下拉菜单触发器；asChild 合并到唯一子元素，转发 ref。用指针关闭菜单时焦点回到触发器但不显示焦点环。 */
export declare const DropdownMenuTrigger: ForwardRefExoticComponent<ComponentPropsWithoutRef<'button'> & { asChild?: boolean } & RefAttributes<HTMLButtonElement>>

/** 下拉菜单浮层；默认在触发器下方左对齐，`sideOffset` 默认 6、`collisionPadding` 默认 8。 */
export declare const DropdownMenuContent: ForwardRefExoticComponent<ComponentPropsWithoutRef<'div'> & { side?: 'top' | 'right' | 'bottom' | 'left'; align?: 'start' | 'center' | 'end'; sideOffset?: number; collisionPadding?: number | Partial<Record<'top' | 'right' | 'bottom' | 'left', number>>; onCloseAutoFocus?(event: Event): void } & RefAttributes<HTMLDivElement>>

/** 下拉菜单操作项，见 MenuItemProps。 */
export declare const DropdownMenuItem: ForwardRefExoticComponent<MenuItemProps & RefAttributes<HTMLDivElement>>

/** 下拉菜单勾选项，见 MenuCheckboxItemProps。 */
export declare const DropdownMenuCheckboxItem: ForwardRefExoticComponent<MenuCheckboxItemProps & RefAttributes<HTMLDivElement>>

/** 菜单单选组；使用 value/onValueChange。 */
export declare const DropdownMenuRadioGroup: ForwardRefExoticComponent<ComponentPropsWithoutRef<'div'> & { value?: string; onValueChange?(value: string): void } & RefAttributes<HTMLDivElement>>

/** 菜单单选项，见 MenuRadioItemProps。 */
export declare const DropdownMenuRadioItem: ForwardRefExoticComponent<MenuRadioItemProps & RefAttributes<HTMLDivElement>>

/** 菜单分组标题；`inset` 与有图标的项对齐。 */
export declare const DropdownMenuLabel: ForwardRefExoticComponent<ComponentPropsWithoutRef<'div'> & { inset?: boolean } & RefAttributes<HTMLDivElement>>

/** 下拉菜单分隔线。 */
export declare const DropdownMenuSeparator: ForwardRefExoticComponent<ComponentPropsWithoutRef<'div'> & RefAttributes<HTMLDivElement>>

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

/** 上下文菜单操作项，见 MenuItemProps。 */
export declare const ContextMenuItem: ForwardRefExoticComponent<MenuItemProps & RefAttributes<HTMLDivElement>>

/** 上下文菜单勾选项，见 MenuCheckboxItemProps。 */
export declare const ContextMenuCheckboxItem: ForwardRefExoticComponent<MenuCheckboxItemProps & RefAttributes<HTMLDivElement>>

/** 上下文菜单分隔线。 */
export declare const ContextMenuSeparator: ForwardRefExoticComponent<ComponentPropsWithoutRef<'div'> & RefAttributes<HTMLDivElement>>

/** 上下文菜单的子菜单根，包住 ContextMenuSubTrigger 与 ContextMenuSubContent；open/onOpenChange 可受控。 */
export declare const ContextMenuSub: ComponentType<{ children?: ReactNode; open?: boolean; onOpenChange?(open: boolean): void }>

/** 打开子菜单的一项，见 MenuSubTriggerProps。 */
export declare const ContextMenuSubTrigger: ForwardRefExoticComponent<MenuSubTriggerProps & RefAttributes<HTMLDivElement>>

/** 子菜单浮层。 */
export declare const ContextMenuSubContent: ForwardRefExoticComponent<ComponentPropsWithoutRef<'div'> & RefAttributes<HTMLDivElement>>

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

/** 在当前应用外壳显示成功或失败提示：同时最多叠放 3 条，第 4 条进来时最旧的一条退场；`page` 把提示区下移到顶栏下方（弹窗与设置子页用）；组件内调用 hook。 */
export declare const useShellNotice: () => { showNotice(type: 'success' | 'error', message: string, options?: { page?: boolean }): void }

/** 页面标题与可选说明、后缀和操作区域，均用 React 节点传递。 */
export declare const PageHeading: ComponentType<{ title: string; description?: ReactNode; titleSuffix?: ReactNode; actions?: ReactNode }>

/** 功能页外壳：整页滚动，列宽与设置页相同，页头右侧放设置入口等操作；ref 指向滚动容器。 */
export declare const FeaturePage: ForwardRefExoticComponent<FeaturePageProps & RefAttributes<HTMLDivElement>>

/** 功能页的图标底座。 */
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

/** 弹出层内容：默认宽 320px、内边距 12px；支持定位（`sideOffset` 默认 6、`collisionPadding` 默认 8）、焦点交接与可阻止的外部交互事件。 */
export declare const PopoverContent: ForwardRefExoticComponent<ComponentPropsWithoutRef<'div'> & { side?: 'top' | 'right' | 'bottom' | 'left'; align?: 'start' | 'center' | 'end'; sideOffset?: number; collisionPadding?: number | Partial<Record<'top' | 'right' | 'bottom' | 'left', number>>; onOpenAutoFocus?(event: Event): void; onCloseAutoFocus?(event: Event): void; onInteractOutside?(event: Event): void } & RefAttributes<HTMLDivElement>>

/** 覆盖式滚动区域：滚动条浮在内容上、指针进入且溢出时显示；其余 div props 落在根上。 */
export declare const ScrollArea: ForwardRefExoticComponent<ScrollAreaProps & RefAttributes<HTMLDivElement>>

/** 当前应用版本，只读标量，不提供主进程对象。 */
export declare const appInfo: { readonly version: string }

/** 开关：原生 checkbox（`role="switch"`）的语义与键盘操作，用 `checked`/`onChange`；`ref` 指向内部的 input，`className` 落在外层 label 上。 */
export declare const Switch: ForwardRefExoticComponent<SwitchProps & RefAttributes<HTMLInputElement>>

/**
 * 提示：`content` 是文字，`children` 是触发元素。首次悬停 400ms 出现，扫过相邻目标零延迟替换；
 * 只有键盘聚焦才因聚焦弹出；开着时按 Esc 只撤下提示，同一次按键继续交给下层。
 */
export declare const Tooltip: ComponentType<TooltipProps>

/**
 * 说明提示：跟在一个词、指标名或设置项后面的「?」，是注脚不是操作按钮；大小跟随所在文字，点击区域补到 24px。
 * 短说明传 `content` 悬停即看；长说明不传 `content`，点击打开 Popover 或 Dialog（可以套 `PopoverTrigger asChild`，也可以传 `onClick`）。
 */
export declare const InfoHint: ForwardRefExoticComponent<InfoHintProps & RefAttributes<HTMLButtonElement>>

/**
 * 按钮；默认 `type="button"`、`variant="secondary"`、`size="md"`。悬停瞬时变色，按下底色深一档并轻微缩小（减少动态效果时不缩），
 * `asChild` 把样式与行为交给唯一的子元素。
 */
export declare const Button: ForwardRefExoticComponent<ButtonProps & RefAttributes<HTMLButtonElement>>

/** 正圆图标按钮，默认 `variant="ghost"`；尺寸与 Button 同一套，按下缩小的幅度比文字按钮大。 */
export declare const IconButton: ForwardRefExoticComponent<IconButtonProps & RefAttributes<HTMLButtonElement>>

/**
 * 按钮组：把相邻的按钮连成一体，如分裂按钮（主操作加下拉箭头）。接缝去圆角、画分隔线，组内按下不缩放。
 * 子元素用同一个 variant 与 size；传 `aria-label` 说明这一组是什么。
 */
export declare const ButtonGroup: ForwardRefExoticComponent<ComponentPropsWithoutRef<'div'> & RefAttributes<HTMLDivElement>>

/**
 * 芯片：用户附加上去的一个对象（如输入框草稿里的引用、选区、目标），28px 高、胶囊形、标签一行截断；只读的状态用 Badge。
 * 传 `onRemove` 时末尾常驻移除键，焦点在芯片上时 Backspace / Delete 同样移除，移除后的焦点由调用方安排。
 * 芯片本体不可点击；要悬停看详情时把 Tooltip、HoverCard 的触发器套在芯片上并传 `tabIndex={0}`，`ref` 与其余属性落在芯片本体上。
 */
export declare const Chip: ForwardRefExoticComponent<ChipProps & RefAttributes<HTMLSpanElement>>

/** 转圈的等待指示，颜色跟随文字色；0.8s 一圈，减少动态效果时放慢到 1.6s。 */
export declare const Spinner: ComponentType<SpinnerProps>

/** 只读的状态徽标：不可点、没有悬停效果。 */
export declare const Badge: ComponentType<BadgeProps>

/** 计数徽标：数字等宽，一位数时是正圆，超过 `max` 显示「99+」；为 0 时照常显示，要不要隐藏由调用方决定。 */
export declare const CountBadge: ComponentType<CountBadgeProps>

/** 骨架块：带一道从左扫到右的光泽，尺寸由调用方给；减少动态效果时是一块静止的底色。 */
export declare const Skeleton: ComponentType<ComponentPropsWithoutRef<'div'>>

/** 多行文字骨架，对应正文 14/22 的一段文字。 */
export declare const SkeletonText: ComponentType<SkeletonTextProps>

/**
 * 首次加载时的占位节奏，与按钮的 loading 相同：300ms 内数据到达就不显示占位；超过 300ms 显示 `fallback`，
 * 至少停留 400ms 后换成内容。只用于还没有内容可显示的首次加载，刷新已有内容时保留旧内容。
 */
export declare const Pending: ComponentType<PendingProps>

/** 空状态：图标底座、标题、说明与操作，居中排列，出现时淡入。 */
export declare const EmptyState: ComponentType<EmptyStateProps>

/** 标签页根，用于同一对象的几个并列视图；`value`/`onValueChange` 可受控。互斥的筛选或时间粒度用 SegmentedControl。 */
export declare const Tabs: ComponentType<TabsProps>

/** 标签列表：Tab 键只停在选中的标签，←/→ 切换并直接选中，Home/End 到首尾，跳过禁用的标签；指示条滑到选中项。 */
export declare const TabsList: ComponentType<TabsListProps>

/** 一个标签；`value` 与对应的 TabsContent 一致。 */
export declare const TabsTrigger: ComponentType<TabsTriggerProps>

/** 标签面板：只渲染选中的那个，切换时淡入。 */
export declare const TabsContent: ComponentType<TabsContentProps>

/** 分段控件：2–5 个互斥选项、切换后当场生效；每段是原生单选框，方向键切换，滑块滑到选中项。 */
export declare const SegmentedControl: <T extends string = string>(props: SegmentedControlProps<T>) => ReactElement

/** 复选框：原生 checkbox 的语义与键盘操作，勾选时对勾描画出现；`ref` 指向内部的 input，`className` 落在外层 label 上。 */
export declare const Checkbox: ForwardRefExoticComponent<CheckboxProps & RefAttributes<HTMLInputElement>>

/** 单行输入框；`className` 落在外壳上（用来定宽），其余属性与 `ref` 交给内部的 input。聚焦时描边换强调色加柔光。 */
export declare const Input: ForwardRefExoticComponent<InputProps & RefAttributes<HTMLInputElement>>

/**
 * 数字输入框：Input 加一对步进键。键入时只改草稿，失焦或回车时提交；空值回到原值，超出 `min` / `max` 收到边界，按 `step` 对齐，
 * 所以 `onValueChange` 拿到的总是合法值。↑ / ↓ 一个步长、PageUp / PageDown 十个、Home / End 到上下限；不响应滚轮。
 */
export declare const NumberField: ForwardRefExoticComponent<NumberFieldProps & RefAttributes<HTMLInputElement>>

/**
 * 字段按钮：长得像输入框的按钮，给 Popover、DropdownMenu 当触发器，用在选项不是一张简单列表的地方（带搜索的列表、日期、多级选项）。
 * 左边是当前值（一行截断），右边一个下箭头；没有值时显示 `placeholder`。默认占满容器宽度，要定宽时写 `w-*`。
 */
export declare const FieldButton: ForwardRefExoticComponent<FieldButtonProps & RefAttributes<HTMLButtonElement>>

/**
 * 折叠：一行可点的标题，点开显示下面的内容，用于默认收起的次要内容（表单里的「高级」、错误卡片里的「技术详情」、展开看全部的列表）。
 * 标题是 subtle 按钮，前面的右箭头展开时转到朝下；收起时内容用 hidden 隐藏、不卸载，展开时淡入。
 * 要和上面的字段标签左对齐时，在 `className` 里写负的外边距（`sm` 档 `-ms-3`，`xs` 档 `-ms-2.5`），`contentClassName` 写对应的 `ps-*`。
 */
export declare const Disclosure: ComponentType<DisclosureProps>

/** 多行输入框；外观、错误态与抖动同 Input，`autoGrow` 随内容增高。 */
export declare const Textarea: ForwardRefExoticComponent<TextareaProps & RefAttributes<HTMLTextAreaElement>>

/** 表单字段：标签 + 控件 + 提示或错误；里面的 Input / Textarea 自动连好 id、`aria-describedby` 与错误态。 */
export declare const Field: ComponentType<FieldProps>

/** 卡片；`interactive` 渲染成按钮，其余渲染成 div。 */
export declare const Card: ForwardRefExoticComponent<CardProps & RefAttributes<HTMLElement>>
export declare const CardHeader: ComponentType<ComponentPropsWithoutRef<'div'>>
export declare const CardTitle: ComponentType<ComponentPropsWithoutRef<'div'>>
export declare const CardDescription: ComponentType<ComponentPropsWithoutRef<'div'>>
export declare const CardContent: ComponentType<ComponentPropsWithoutRef<'div'>>
export declare const CardFooter: ComponentType<ComponentPropsWithoutRef<'div'>>

/** 快捷键：每个键一个小方块，修饰键按固定顺序排列并换成符号。 */
export declare const Kbd: ComponentType<KbdProps>

/** 列表行：整行可点，行尾操作在悬停或键盘聚焦时出现；用于侧栏、设置导航与会话列表。 */
export declare const ListRow: ForwardRefExoticComponent<ListRowProps & RefAttributes<HTMLElement>>

/** 进度条，4px 高；必须给 `aria-label` 或 `aria-labelledby`。不传 value 为不确定进度。 */
export declare const Progress: ComponentType<ProgressProps>

/** 小号环形进度，放在列表行尾、按钮里；不知道进度时用 Spinner。 */
export declare const ProgressRing: ComponentType<ProgressRingProps>

/** 对话框根；使用 open/onOpenChange 和 children。 */
export declare const Dialog: ComponentType<DialogProps>

/** 模态内容：标题与说明由 `title`、`description` 画，正文放 DialogBody、按钮放 DialogFooter；管理焦点约束与恢复。 */
export declare const DialogContent: ForwardRefExoticComponent<DialogContentProps & RefAttributes<HTMLDivElement>>

/** 对话框正文：内容超出时只有这一段滚动。 */
export declare const DialogBody: ComponentType<ComponentPropsWithoutRef<'div'>>

/** 对话框底部操作：右对齐，次要在左、主要在右，按钮用 md 档。 */
export declare const DialogFooter: ComponentType<ComponentPropsWithoutRef<'div'>>

/** 确认框：sm 宽、没有右上角关闭，点遮罩不关闭，Esc 等同取消；按钮文字默认取应用的「确认」「取消」。 */
export declare const ConfirmDialog: ComponentType<ConfirmDialogProps>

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

export type { StockChartInterval, StockChartPoint, StockChartCandle, StockChartSeries, StockChartPane, StockChartIntradayPane, StockChartIndicator, StockChartAdjust, StockChartCandleRange, StockChartIndicatorLine, StockChartIndicatorPane, StockChartIndicatorResult, StockChartZoomRange, StockChartOptions, StockChartMark, StockChartEngine } from "./stock-chart.js"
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
