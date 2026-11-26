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
  PointerSensor,
  closestCenter,
  pointerWithin,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent
} from '@dnd-kit/core'
import { restrictToVerticalAxis } from '@dnd-kit/modifiers'
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'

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
 * - 使用 PointerSensor + 5px 激活距离，避免误触单击、双击重命名与右键菜单；
 * - 使用 restrictToVerticalAxis 限制纵向拖拽；
 * - 拖拽刚结束时吃掉同一次指针释放可能派发的 click，防止拖回原位松手触发折叠或切换对话。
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

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 5 }
    })
  )

  const clearSuppressLater = useCallback(() => {
    clearTimeout(suppressTimerRef.current)
    suppressTimerRef.current = setTimeout(() => {
      suppressClickRef.current = false
    }, 0)
  }, [])

  useEffect(() => () => clearTimeout(suppressTimerRef.current), [])

  const handleDragStart = useCallback((event: DragStartEvent) => {
    clearTimeout(suppressTimerRef.current)
    suppressClickRef.current = true
    setActiveId(String(event.active.id))
  }, [])

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      setActiveId(null)
      clearSuppressLater()
      const { active, over } = event
      if (!over || active.id === over.id) return
      onReorder(String(active.id), String(over.id))
    },
    [clearSuppressLater, onReorder]
  )

  const handleDragCancel = useCallback(() => {
    setActiveId(null)
    clearSuppressLater()
  }, [clearSuppressLater])

  const sortableItems = useMemo(() => [...items], [items])
  const effectiveDisabled = disabled || items.length <= 1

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
