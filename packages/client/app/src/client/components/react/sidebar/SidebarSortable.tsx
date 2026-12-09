import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type PointerEvent,
  type ReactNode
} from 'react'
import {
  DndContext,
  DragOverlay,
  MeasuringStrategy,
  closestCenter,
  pointerWithin,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
  type SensorInstance,
  type SensorProps
} from '@dnd-kit/core'
import { restrictToVerticalAxis } from '@dnd-kit/modifiers'
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'

const DRAG_ACTIVATION_DISTANCE = 5
/** 与 @dnd-kit PointerSensor 一致：松手后延迟 50ms 移除 document 级 click 抑制，拦截同次释放派发的 click。 */
const DOCUMENT_CLICK_CLEANUP_DELAY_MS = 50

const preventDefault = (event: Event) => {
  event.preventDefault()
}

const stopPropagation = (event: Event) => {
  event.stopPropagation()
}

function getOwnerDocument(target: EventTarget | null): Document {
  if (target && 'ownerDocument' in target && target.ownerDocument) {
    return target.ownerDocument as Document
  }
  return document
}

interface PointerPoint {
  x: number
  y: number
}

function pointerCoordinates(event: Event): PointerPoint {
  const pointer = event as globalThis.PointerEvent
  return {
    x: typeof pointer.clientX === 'number' ? pointer.clientX : 0,
    y: typeof pointer.clientY === 'number' ? pointer.clientY : 0
  }
}

/**
 * 鼠标指针在拖拽监听期间已松开主按钮（如 pointerup 被 macOS 截图遮罩层或外部窗口吞掉）：
 * 此时继续响应 pointermove 会在未按左键时误激活幽灵拖拽，应立即取消本次传感器。
 */
export function shouldCancelSidebarPointerMove(
  event: Pick<globalThis.PointerEvent, 'pointerType' | 'buttons'>
): boolean {
  return event.pointerType === 'mouse' && (event.buttons & 1) === 0
}

interface SidebarPointerSensorOptions {
  distance: number
  /** 向外暴露当前活跃传感器的强行终止句柄，供 DndContext 因禁用/卸载退场时同步清理全局监听。 */
  onRegisterCancel?: (cancel: (() => void) | null) => void
  /** 传感器收尾回调：兜底重置外部拖拽态，防止 @dnd-kit 内部竞态漏调 onDragEnd / onDragCancel。 */
  onFinish?: () => void
}

/**
 * 侧栏专用指针传感器：
 * 相比 @dnd-kit 内置 PointerSensor 补齐三项桌面端边界保护：
 * 1. 监听 window.blur：macOS 第三方截图遮罩等仅失焦不触发 visibilitychange 的场景下立即取消拖拽；
 * 2. 在 pointermove 中检测鼠标左键已松开（buttons & 1 === 0），防止外部窗口吞掉 pointerup 后回窗触发幽灵拖拽；
 * 3. 支持组件禁用/卸载时主动立即清理 document / window 监听，避免 @dnd-kit DndContext 卸载泄漏传感器。
 */
export class SidebarPointerSensor implements SensorInstance {
  public autoScrollEnabled = true
  private readonly props: SensorProps<SidebarPointerSensorOptions>
  private readonly ownerDocument: Document
  private readonly ownerWindow: Window | null
  private readonly initialCoordinates: PointerPoint
  private activated = false
  private finished = false
  private clickCleanupTimer: ReturnType<typeof setTimeout> | undefined
  private hasDocumentPostListeners = false

  static activators = [
    {
      eventName: 'onPointerDown' as const,
      handler: ({ nativeEvent: event }: PointerEvent) => {
        if (!event.isPrimary || event.button !== 0) {
          return false
        }
        return true
      }
    }
  ]

  constructor(props: SensorProps<SidebarPointerSensorOptions>) {
    this.props = props
    this.ownerDocument = getOwnerDocument(props.event.target)
    this.ownerWindow = this.ownerDocument.defaultView
    this.initialCoordinates = pointerCoordinates(props.event)

    this.handleMove = this.handleMove.bind(this)
    this.handleEnd = this.handleEnd.bind(this)
    this.handleCancel = this.handleCancel.bind(this)
    this.handleKeydown = this.handleKeydown.bind(this)
    this.removeTextSelection = this.removeTextSelection.bind(this)
    this.forceCancel = this.forceCancel.bind(this)

    this.attach()
  }

  private attach() {
    this.props.options.onRegisterCancel?.(this.forceCancel)
    this.ownerDocument.addEventListener('pointermove', this.handleMove, { passive: false })
    this.ownerDocument.addEventListener('pointerup', this.handleEnd)
    this.ownerDocument.addEventListener('pointercancel', this.handleCancel)
    this.ownerDocument.addEventListener('keydown', this.handleKeydown)

    if (this.ownerWindow) {
      // 失焦取消（如 macOS 截图遮罩弹出）不会产生同次松手的 click，立即清理全部监听。
      this.ownerWindow.addEventListener('blur', this.forceCancel)
      this.ownerWindow.addEventListener('resize', this.handleCancel)
      this.ownerWindow.addEventListener('visibilitychange', this.handleCancel)
      this.ownerWindow.addEventListener('dragstart', preventDefault)
      this.ownerWindow.addEventListener('contextmenu', preventDefault)
    }

    const distance = this.props.options.distance
    if (distance > 0) {
      this.props.onPending(this.props.active, { distance }, this.initialCoordinates)
      return
    }
    this.handleStart()
  }

  private removePostListeners() {
    clearTimeout(this.clickCleanupTimer)
    this.clickCleanupTimer = undefined
    if (!this.hasDocumentPostListeners) return
    this.hasDocumentPostListeners = false
    this.ownerDocument.removeEventListener('click', stopPropagation, { capture: true })
    this.ownerDocument.removeEventListener('selectionchange', this.removeTextSelection)
  }

  private detach(immediate: boolean) {
    this.props.options.onRegisterCancel?.(null)
    this.ownerDocument.removeEventListener('pointermove', this.handleMove)
    this.ownerDocument.removeEventListener('pointerup', this.handleEnd)
    this.ownerDocument.removeEventListener('pointercancel', this.handleCancel)
    this.ownerDocument.removeEventListener('keydown', this.handleKeydown)

    if (this.ownerWindow) {
      this.ownerWindow.removeEventListener('blur', this.forceCancel)
      this.ownerWindow.removeEventListener('resize', this.handleCancel)
      this.ownerWindow.removeEventListener('visibilitychange', this.handleCancel)
      this.ownerWindow.removeEventListener('dragstart', preventDefault)
      this.ownerWindow.removeEventListener('contextmenu', preventDefault)
    }

    if (immediate) {
      this.removePostListeners()
    } else if (this.hasDocumentPostListeners) {
      clearTimeout(this.clickCleanupTimer)
      this.clickCleanupTimer = setTimeout(() => {
        this.removePostListeners()
      }, DOCUMENT_CLICK_CLEANUP_DELAY_MS)
    }
  }

  private handleStart() {
    if (this.finished || this.activated) return
    this.activated = true
    this.hasDocumentPostListeners = true
    this.ownerDocument.addEventListener('click', stopPropagation, { capture: true })
    this.removeTextSelection()
    this.ownerDocument.addEventListener('selectionchange', this.removeTextSelection)
    this.props.onStart(this.initialCoordinates)
  }

  private handleMove(event: globalThis.PointerEvent) {
    if (this.finished) return
    if (shouldCancelSidebarPointerMove(event)) {
      this.finish('cancel', false)
      return
    }

    const coordinates = pointerCoordinates(event)
    const dx = this.initialCoordinates.x - coordinates.x
    const dy = this.initialCoordinates.y - coordinates.y

    if (!this.activated) {
      const distance = this.props.options.distance
      if (Math.hypot(dx, dy) >= distance) {
        this.handleStart()
        return
      }
      this.props.onPending(this.props.active, { distance }, this.initialCoordinates, { x: dx, y: dy })
      return
    }

    if (event.cancelable) {
      event.preventDefault()
    }
    this.props.onMove(coordinates)
  }

  private handleEnd() {
    this.finish('end', false)
  }

  private handleCancel() {
    this.finish('cancel', false)
  }

  private forceCancel() {
    this.finish('cancel', true)
  }

  private finish(kind: 'end' | 'cancel', immediate: boolean) {
    if (this.finished) return
    this.finished = true
    this.detach(immediate)

    if (!this.activated) {
      this.props.onAbort(this.props.active)
    }
    if (kind === 'end') {
      this.props.onEnd()
    } else {
      this.props.onCancel()
    }
    this.props.options.onFinish?.()
  }

  private handleKeydown(event: KeyboardEvent) {
    if (event.code === 'Escape' || event.key === 'Escape') {
      this.handleCancel()
    }
  }

  private removeTextSelection() {
    this.ownerDocument.getSelection()?.removeAllRanges()
  }
}

/** 挂到实际拖拽把手（行主按钮）上的属性：不覆写原按钮的 role / aria-expanded / aria-current。 */
export interface SidebarDragHandleProps {
  'aria-roledescription'?: string
  'aria-describedby'?: string
  'data-sortable-handle'?: ''
  onPointerDown?: (event: PointerEvent<HTMLElement>) => void
}

const DraggingContext = createContext(false)

/** 当前所在的侧栏排序域是否正处于拖拽中（用于抑制悬浮卡片与行尾操作闪烁）。 */
export function useSidebarDragging(): boolean {
  return useContext(DraggingContext)
}

const MEASURING_CONFIG = {
  droppable: {
    strategy: MeasuringStrategy.Always
  }
} as const

/**
 * 变高纵向列表的碰撞检测：优先按指针真实所在容器（`pointerWithin`）命中，
 * 避免展开态项目（高约 96px）配紧凑单行 DragOverlay（28px）时，仅靠中心点距离（`closestCenter`）
 * 在原地微移就被误判离上方单行会话更近；指针落在间隙或列表外时再回退 `closestCenter`。
 */
const verticalPointerCollision: CollisionDetection = (args) => {
  const pointerCollisions = pointerWithin(args)
  return pointerCollisions.length > 0 ? pointerCollisions : closestCenter(args)
}

/**
 * 侧边栏单域纵向拖拽容器（基于 @dnd-kit）：
 * - 使用 SidebarPointerSensor + 5px 激活距离，避免误触单击、双击重命名与右键菜单，并补齐失焦/丢 pointerup 兜底；
 * - 使用 restrictToVerticalAxis 限制纵向拖拽；
 * - 仅在拖拽刚结束时单次消费同一次指针释放可能派发的 click，避免漏回调导致后续点击永久卡死。
 */
export function SidebarSortableList({
  items,
  disabled = false,
  className = 'flex flex-col gap-px',
  onReorder,
  renderOverlay,
  children,
  ...rest
}: {
  items: readonly string[]
  disabled?: boolean
  className?: string
  onReorder(activeId: string, overId: string): void
  renderOverlay(activeId: string): ReactNode
  children: ReactNode
} & Omit<HTMLAttributes<HTMLDivElement>, 'children'>) {
  const [activeId, setActiveId] = useState<string | null>(null)
  const suppressClickRef = useRef(false)
  const suppressTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const activeCancelRef = useRef<(() => void) | null>(null)

  const clearSuppress = useCallback(() => {
    clearTimeout(suppressTimerRef.current)
    suppressTimerRef.current = undefined
    suppressClickRef.current = false
  }, [])

  const suppressNextClick = useCallback(() => {
    clearTimeout(suppressTimerRef.current)
    suppressClickRef.current = true
    suppressTimerRef.current = setTimeout(() => {
      suppressTimerRef.current = undefined
      suppressClickRef.current = false
    }, 0)
  }, [])

  const sensorOptions = useMemo<SidebarPointerSensorOptions>(
    () => ({
      distance: DRAG_ACTIVATION_DISTANCE,
      onRegisterCancel: (cancel) => {
        activeCancelRef.current = cancel
      },
      onFinish: () => {
        // 兜底清理：若 @dnd-kit 因同帧竞态跳过 onDragEnd / onDragCancel，仍确保退出拖拽态。
        setActiveId(null)
      }
    }),
    []
  )

  const sensors = useSensors(useSensor(SidebarPointerSensor, sensorOptions))

  const sortableItems = useMemo(() => [...items], [items])
  const effectiveDisabled = disabled || items.length <= 1

  // 当 DndContext 因进入多选或置顶项数量 <= 1 卸载时，主动终止进行中的传感器并复位全部状态，
  // 防止旧监听或抑制标记在重新启用后残留卡死置顶区点击。
  useEffect(() => {
    if (!effectiveDisabled) return
    const cancel = activeCancelRef.current
    activeCancelRef.current = null
    cancel?.()
    clearSuppress()
    setActiveId(null)
  }, [effectiveDisabled, clearSuppress])

  useEffect(
    () => () => {
      const cancel = activeCancelRef.current
      activeCancelRef.current = null
      cancel?.()
      clearSuppress()
    },
    [clearSuppress]
  )

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      clearSuppress()
      setActiveId(String(event.active.id))
    },
    [clearSuppress]
  )

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      setActiveId(null)
      suppressNextClick()
      const { active, over } = event
      if (!over || active.id === over.id) return
      onReorder(String(active.id), String(over.id))
    },
    [suppressNextClick, onReorder]
  )

  const handleDragCancel = useCallback(() => {
    setActiveId(null)
    suppressNextClick()
  }, [suppressNextClick])

  if (effectiveDisabled) {
    return (
      <div className={className} {...rest}>
        {children}
      </div>
    )
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={verticalPointerCollision}
      modifiers={[restrictToVerticalAxis]}
      measuring={MEASURING_CONFIG}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
    >
      <DraggingContext.Provider value={activeId !== null}>
        <SortableContext items={sortableItems} strategy={verticalListSortingStrategy}>
          <div
            className={className}
            data-dragging-active={activeId !== null ? 'true' : undefined}
            onClickCapture={(event) => {
              if (!suppressClickRef.current) return
              // 单次消费，避免拖拽结束未触发浏览器 click 之外的后续点击被误吞。
              clearSuppress()
              event.preventDefault()
              event.stopPropagation()
            }}
            {...rest}
          >
            {children}
          </div>
        </SortableContext>
        <DragOverlay dropAnimation={null}>
          {activeId !== null ? renderOverlay(activeId) : null}
        </DragOverlay>
      </DraggingContext.Provider>
    </DndContext>
  )
}

/**
 * 单个可排序条目包装器：
 * - 外层承接 `setNodeRef` 与 `CSS.Translate` 位移（不用 `CSS.Transform`，避免展开项目与单行对话混排时纵向拉伸变形）；
 * - 仅将过滤后的 `dragHandleProps` 传给行主按钮，确保点击修饰键多选与行内子对话/操作按钮不会误触发拖拽。
 */
export function SidebarSortableItem({
  id,
  disabled = false,
  children
}: {
  id: string
  disabled?: boolean
  children: (props: { dragHandleProps: SidebarDragHandleProps; isDragging: boolean }) => ReactNode
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled
  })

  const dragHandleProps = useMemo<SidebarDragHandleProps>(() => {
    if (disabled) return {}
    const pointerDown = listeners?.onPointerDown
    return {
      'aria-roledescription': attributes['aria-roledescription'],
      'aria-describedby': attributes['aria-describedby'],
      'data-sortable-handle': '',
      onPointerDown: pointerDown
        ? (event: PointerEvent<HTMLElement>) => {
            // 仅主鼠标键且未按多选修饰键时启动拖拽，保证 Shift / ⌘ / Ctrl 多选与右键菜单不受影响。
            if (event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return
            pointerDown(event)
          }
        : undefined
    }
  }, [attributes, disabled, listeners])

  const style = useMemo(
    () => ({
      transform: CSS.Translate.toString(transform),
      transition
    }),
    [transform, transition]
  )

  return (
    <div
      ref={setNodeRef}
      style={style}
      data-sortable-id={id}
      data-dragging={isDragging ? 'true' : undefined}
      className={isDragging ? 'opacity-30' : undefined}
    >
      {children({ dragHandleProps, isDragging })}
    </div>
  )
}
