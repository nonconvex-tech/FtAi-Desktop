import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { DndContext, DragOverlay, MouseSensor, useSensor, useSensors, type CollisionDetection, type Modifier } from "@dnd-kit/core";
import { restrictToHorizontalAxis } from "@dnd-kit/modifiers";
import { SortableContext, horizontalListSortingStrategy, useSortable } from "@dnd-kit/sortable";
import {
  cn,
  Button,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@ftai/plugin-sdk/app";
import { IconChevronLeft, IconChevronRight, IconFolders, IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import { groupDragTarget, type WatchlistGroup } from "../lib/watchlist-groups.ts";
import { SelectBox } from "./SelectBox.tsx";
import { useEnvironment, useMessages, useRuntimeSelector } from "./context.tsx";
import { arrayEqual, shallowEqual } from "./store-selector.ts";

const GROUP_NAME_MAX_LENGTH = 20;
/** 两端渐隐的宽度，经 --watchlist-group-fade-width 交给 .watchlist-group-tabs 的遮罩：翻页按钮叠在渐隐上，滚到选中分组时也让出这一段。 */
const GROUP_TABS_FADE = 40;
const GROUP_TABS_STYLE = { "--watchlist-group-fade-width": `${GROUP_TABS_FADE}px` } as CSSProperties;

/** 把宽 width 的拖拽块夹在轨道内，返回相对轨道左缘的位置；块比轨道宽时贴左缘。 */
function clampInTrack(blockLeft: number, trackLeft: number, trackWidth: number, width: number) {
  return Math.max(0, Math.min(trackWidth - width, blockLeft - trackLeft));
}

function SortableGroupTab({ group, selected, disabled, onSelect }: {
  group: WatchlistGroup;
  selected: boolean;
  disabled: boolean;
  onSelect(): void;
}) {
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({ id: group.id, disabled });
  return (
    <ContextMenuTrigger asChild>
      <Button
        ref={setNodeRef}
        size="sm"
        className={cn("shrink-0", isDragging && "opacity-0", !isDragging && !disabled && "cursor-grab active:cursor-grabbing")}
        style={{
          // 被拖动的标签原地占位，避免位移撑大 scrollWidth，让边缘滚动不断找到新的终点。
          transform: !isDragging && transform ? `translateX(${transform.x}px)` : undefined,
          transition,
        }}
        variant={selected ? "secondary" : "ghost"}
        aria-pressed={selected}
        onClick={onSelect}
        onMouseDown={(event) => {
          if (event.button === 0 && !event.ctrlKey) listeners?.onMouseDown?.(event);
        }}
      >
        {group.name}
      </Button>
    </ContextMenuTrigger>
  );
}

/** 工具行下方的分组标签条：「全部」、各分组（右键重命名、删除）与新建；actions 靠右放（批量管理入口）。 */
export function GroupBar({ actions }: { actions?: ReactNode } = {}) {
  const state = useRuntimeSelector(
      (value) => ({ groups: value.groups, activeGroupId: value.activeGroupId }),
      shallowEqual,
    ),
    { runtime } = useEnvironment(),
    messages = useMessages(),
    { t } = messages,
    locale = messages.locale();
  // 新建与重命名共用一个命名弹窗：renameId 为 null 时是新建。关闭动画期间标题与描述仍要有内容，开关与内容分开存。
  const [nameOpen, setNameOpen] = useState(false),
    [renameId, setRenameId] = useState<string | null>(null),
    [initialName, setInitialName] = useState(""),
    [deleteTarget, setDeleteTarget] = useState<WatchlistGroup | null>(null),
    [deleteOpen, setDeleteOpen] = useState(false),
    [manageOpen, setManageOpen] = useState(false);
  const openName = (id: string | null, name: string) => {
    setRenameId(id);
    setInitialName(name);
    setNameOpen(true);
  };
  // 只有分组标签区横向滚动，「+」与 actions 固定在右侧。两端是否还有未露出的分组决定渐隐与翻页按钮。
  const tabs = useRef<HTMLDivElement>(null),
    [overflow, setOverflow] = useState({ left: false, right: false });
  const [draggedGroupId, setDraggedGroupId] = useState<string | null>(null);
  const draggedGroup = state.groups.find(({ id }) => id === draggedGroupId);
  const groupIds = useMemo(() => state.groups.map((group) => group.id), [state.groups]);
  // 左键移动超过阈值才开始拖拽，普通点击和右键菜单继续按原方式工作。
  const sensors = useSensors(useSensor(MouseSensor, { activationConstraint: { distance: 5 } }));
  const groupCollision: CollisionDetection = ({ active, collisionRect, pointerCoordinates, droppableRects }) => {
    const node = tabs.current;
    if (!node || !pointerCoordinates) return [];
    const track = node.getBoundingClientRect();
    // 鼠标横向越界仍保留首尾放置意图；上下离开标签栏才取消放置。
    if (pointerCoordinates.y < track.top || pointerCoordinates.y > track.bottom) return [];
    const items = groupIds.flatMap((id) => {
      const rect = droppableRects.get(id);
      return rect ? [{ id, center: rect.left + rect.width / 2 }] : [];
    });
    if (items.length !== groupIds.length) return [];
    const right = track.left + node.clientWidth;
    const atRightEnd = collisionRect.right >= right && node.scrollLeft + node.clientWidth >= node.scrollWidth - 1;
    const atLeftEnd = collisionRect.left <= track.left && node.scrollLeft <= 1;
    const edge = atRightEnd ? "right" : atLeftEnd ? "left" : null;
    const center = track.left + clampInTrack(collisionRect.left, track.left, node.clientWidth, collisionRect.width) + collisionRect.width / 2;
    const target = groupDragTarget(items, String(active.id), center, edge);
    return target === undefined ? [] : [{ id: target }];
  };
  const constrainGroupOverlay: Modifier = ({ transform, draggingNodeRect }) => {
    const node = tabs.current;
    if (!node || !draggingNodeRect) return transform;
    const trackLeft = node.getBoundingClientRect().left;
    const left = clampInTrack(draggingNodeRect.left + transform.x, trackLeft, node.clientWidth, draggingNodeRect.width);
    return { ...transform, x: trackLeft + left - draggingNodeRect.left };
  };
  const measure = () => {
    const node = tabs.current;
    if (!node) return;
    const left = node.scrollLeft > 1,
      right = node.scrollLeft + node.clientWidth < node.scrollWidth - 1;
    setOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  };
  // 分组增删、改名或语言切换时内容宽度会变化；容器尺寸变化交由 ResizeObserver，避免无关重渲染触发同步布局读。
  useLayoutEffect(measure, [state.groups, locale]);
  useEffect(() => {
    const node = tabs.current;
    if (!node) return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    // 竖向滚轮转横向：Windows 普通鼠标没有横向滚动。React 的 onWheel 是被动监听，阻止默认滚动只能挂原生监听。
    const wheel = (event: WheelEvent) => {
      if (node.scrollWidth <= node.clientWidth || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      event.preventDefault();
      node.scrollLeft += event.deltaY;
    };
    node.addEventListener("wheel", wheel, { passive: false });
    return () => {
      observer.disconnect();
      node.removeEventListener("wheel", wheel);
    };
  }, []);
  // 选中分组变化（含新建后自动选中）时把它滚进可视区，并让出渐隐与翻页按钮那一段。
  // 不用 scrollIntoView：它会连带滚动外层容器。
  useEffect(() => {
    const node = tabs.current,
      target = node?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!node || !target) return;
    const box = node.getBoundingClientRect(),
      rect = target.getBoundingClientRect();
    if (rect.left < box.left + GROUP_TABS_FADE) {
      node.scrollLeft -= box.left + GROUP_TABS_FADE - rect.left;
      measure();
    } else if (rect.right > box.right - GROUP_TABS_FADE) {
      node.scrollLeft += rect.right - (box.right - GROUP_TABS_FADE);
      measure();
    }
  }, [state.activeGroupId, state.groups.length]);
  const page = (direction: 1 | -1) =>
    tabs.current?.scrollBy({
      left: direction * Math.max(tabs.current.clientWidth - GROUP_TABS_FADE * 2, GROUP_TABS_FADE),
      behavior: "smooth",
    });
  const pageButton = (direction: 1 | -1) => {
    const label = t(direction < 0 ? "groups.scrollLeft" : "groups.scrollRight");
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="icon-xs"
            variant="ghost"
            // 实底盖住渐隐里残留的半截文字。
            className={cn("absolute top-1/2 -translate-y-1/2 bg-background", direction < 0 ? "left-0" : "right-0")}
            aria-label={label}
            onClick={() => page(direction)}
          >
            {direction < 0 ? <IconChevronLeft /> : <IconChevronRight />}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{label}</TooltipContent>
      </Tooltip>
    );
  };
  return (
    <div
      className="watchlist-group-bar scrollbar-none"
      role="group"
      aria-label={t("groups.label")}
    >
      <div className="relative flex min-w-0 flex-[0_1_auto]">
      <DndContext
        sensors={sensors}
        modifiers={[restrictToHorizontalAxis]}
        collisionDetection={groupCollision}
        autoScroll={{ canScroll: (element) => element === tabs.current, threshold: { x: 0.2, y: 0 } }}
        accessibility={{
          screenReaderInstructions: { draggable: "" },
          announcements: {
            onDragStart: () => undefined,
            onDragOver: () => undefined,
            onDragCancel: () => undefined,
            onDragEnd: ({ active, over }) => {
              const group = state.groups.find(({ id }) => id === active.id);
              const targetIndex = state.groups.findIndex(({ id }) => id === over?.id);
              if (group && over?.id !== active.id && targetIndex >= 0) {
                return t("groups.dragMoved", { name: group.name, position: messages.n(targetIndex + 1) });
              }
            },
          },
        }}
        onDragStart={({ active }) => setDraggedGroupId(String(active.id))}
        onDragCancel={() => setDraggedGroupId(null)}
        onDragEnd={({ active, over }) => {
          setDraggedGroupId(null);
          if (over && active.id !== over.id) runtime.reorderGroup(String(active.id), String(over.id));
        }}
      >
      <SortableContext items={groupIds} strategy={horizontalListSortingStrategy}>
      <div
        ref={tabs}
        onScroll={measure}
        style={GROUP_TABS_STYLE}
        className={cn("watchlist-group-tabs scrollbar-none", overflow.left && "is-left-faded", overflow.right && "is-right-faded")}
      >
      <Button
        size="sm"
        className="shrink-0"
        variant={state.activeGroupId === null ? "secondary" : "ghost"}
        aria-pressed={state.activeGroupId === null}
        onClick={() => runtime.selectGroup(null)}
      >
        {t("groups.all")}
      </Button>
      {state.groups.map((group) => (
        <ContextMenu key={group.id}>
          <SortableGroupTab
            group={group}
            selected={state.activeGroupId === group.id}
            disabled={state.groups.length < 2}
            onSelect={() => runtime.selectGroup(group.id)}
          />
          <ContextMenuContent
            onCloseAutoFocus={(event) => {
              // 菜单与弹窗交接焦点时，不让退场菜单把焦点抢回分组标签。
              if (nameOpen || deleteOpen || manageOpen) event.preventDefault();
            }}
          >
            <ContextMenuItem onSelect={() => openName(group.id, group.name)}>
              <IconPencil />
              {t("groups.rename")}
            </ContextMenuItem>
            <ContextMenuItem
              variant="destructive"
              onSelect={() => {
                setDeleteTarget(group);
                setDeleteOpen(true);
              }}
            >
              <IconTrash />
              {t("groups.delete")}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => setManageOpen(true)}>
              <IconFolders />
              {t("groups.manage.open")}
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      ))}
      </div>
      </SortableContext>
      {/* 浮层在滚动区外渲染，视觉位置限制在可见的标签栏内。 */}
      <DragOverlay
        dropAnimation={null}
        modifiers={[constrainGroupOverlay]}
        style={{ pointerEvents: "none" }}
      >
        {draggedGroup && (
          <Button asChild size="sm" variant="secondary" className="w-full">
            <span aria-hidden="true">{draggedGroup.name}</span>
          </Button>
        )}
      </DragOverlay>
      </DndContext>
      {overflow.left && pageButton(-1)}
      {overflow.right && pageButton(1)}
      </div>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="icon-sm"
            variant="ghost"
            className="shrink-0"
            aria-label={t("groups.create")}
            onClick={() => openName(null, "")}
          >
            <IconPlus />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{t("groups.create")}</TooltipContent>
      </Tooltip>
      {actions && <div className="ml-auto flex shrink-0 items-center">{actions}</div>}

      <GroupNameDialog
        open={nameOpen}
        onOpenChange={setNameOpen}
        title={t(renameId === null ? "groups.createTitle" : "groups.renameTitle")}
        initialName={initialName}
        onSubmit={(name) => {
          if (renameId === null) runtime.createGroup(name);
          else runtime.renameGroup(renameId, name);
        }}
      />
      <ManageGroupsDialog open={manageOpen} onOpenChange={setManageOpen} />
      <Dialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{t("groups.deleteTitle")}</DialogTitle>
            <DialogDescription>
              {t("groups.deleteDescription", {
                name: deleteTarget?.name ?? "",
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDeleteOpen(false)}>
              {t("groups.cancel")}
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (deleteTarget) runtime.deleteGroup(deleteTarget.id);
                setDeleteOpen(false);
              }}
            >
              {t("groups.delete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * 「管理分组」：勾选几个分组一次删掉。先选（每行带组内现有自选数），再进确认步骤列出要删的名称；
 * 只删本机分组，不动自选、不发服务端请求。删掉的含当前分组时运行时回到「全部」。
 */
const sameSymbols = arrayEqual<string>();
function ManageGroupsDialog(props: { open: boolean; onOpenChange(open: boolean): void }) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent size="sm">
        {/* 内容随 DialogContent 打开才挂载，每次打开都从空选择、选择步骤开始。 */}
        <ManageGroupsBody onOpenChange={props.onOpenChange} />
      </DialogContent>
    </Dialog>
  );
}

function ManageGroupsBody(props: { onOpenChange(open: boolean): void }) {
  // 组内计数只看哪些代码还在自选里：取代码列表，报价批次不让弹窗重渲染。
  const groups = useRuntimeSelector((value) => value.groups),
    symbols = useRuntimeSelector(
      (value) => value.items.map((item) => item.symbol),
      sameSymbols,
    ),
    watchedSymbols = useMemo(() => new Set(symbols), [symbols]),
    { runtime } = useEnvironment(),
    { t, n } = useMessages();
  const [picked, setPicked] = useState<string[]>([]),
    [confirming, setConfirming] = useState(false),
    [listEnd, setListEnd] = useState(false);
  // 分组可能在弹窗开着时被别处删掉（如行右键菜单），已选里只算还在的。
  const chosen = groups.filter((group) => picked.includes(group.id));
  const allPicked = groups.length > 0 && chosen.length === groups.length;
  const toggle = (id: string) =>
    setPicked((ids) => (ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id]));
  return confirming ? (
        <>
          <DialogHeader className="text-center sm:text-center">
            <DialogTitle>
              {t("groups.manage.confirmTitle", { count: n(chosen.length) }, chosen.length)}
            </DialogTitle>
            <DialogDescription>{t("groups.manage.confirmDescription")}</DialogDescription>
          </DialogHeader>
          {/* 与批量删除自选的确认同一写法：每行 20px、行距 4px，最多露出 5 行，更多在列表内滚动，未到底时底部渐隐。 */}
          <ul
            className={cn(
              "scrollbar-visible max-h-29 space-y-1 overflow-y-auto text-sm",
              chosen.length > 5 && !listEnd && "[mask-image:linear-gradient(to_bottom,black_calc(100%-16px),transparent)]",
            )}
            onScroll={(event) => {
              const el = event.currentTarget;
              setListEnd(el.scrollTop + el.clientHeight >= el.scrollHeight - 1);
            }}
          >
            {chosen.map((group) => (
              <li key={group.id} className="h-5 truncate font-medium">
                {group.name}
              </li>
            ))}
          </ul>
          <DialogFooter>
            <Button variant="ghost" onClick={() => props.onOpenChange(false)}>
              {t("groups.cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={!chosen.length}
              onClick={() => {
                runtime.deleteGroups(chosen.map((group) => group.id));
                props.onOpenChange(false);
              }}
            >
              {t("groups.delete")}
            </Button>
          </DialogFooter>
        </>
      ) : (
        <>
          <DialogHeader>
            <DialogTitle>{t("groups.manage.title")}</DialogTitle>
            <DialogDescription>{t("groups.manage.description")}</DialogDescription>
          </DialogHeader>
          <ul className="scrollbar-visible -mx-1 max-h-72 overflow-y-auto">
            {groups.map((group) => {
              // 只数还在自选里的成员，与分组视图显示的行数一致。
              const count = group.symbols.filter((symbol) => watchedSymbols.has(symbol)).length;
              return (
              <li key={group.id}>
                <label className="flex h-8 min-w-0 cursor-default items-center gap-2 rounded-md px-1 text-sm hover:bg-accent/60">
                  <SelectBox
                    checked={picked.includes(group.id)}
                    label={t("groups.manage.select", { name: group.name })}
                    onChange={() => toggle(group.id)}
                  />
                  <span className="min-w-0 flex-1 truncate">{group.name}</span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {t("groups.manage.count", { count: n(count) }, count)}
                  </span>
                </label>
              </li>
              );
            })}
          </ul>
          <DialogFooter className="sm:justify-between">
            <Button
              variant="ghost"
              disabled={!groups.length}
              onClick={() => setPicked(allPicked ? [] : groups.map((group) => group.id))}
            >
              {t(allPicked ? "groups.manage.clearAll" : "groups.manage.selectAll")}
            </Button>
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => props.onOpenChange(false)}>
                {t("groups.cancel")}
              </Button>
              <Button variant="destructive" disabled={!chosen.length} onClick={() => setConfirming(true)}>
                {t("groups.manage.delete", { count: n(chosen.length) })}
              </Button>
            </div>
          </DialogFooter>
        </>
  );
}

/**
 * 分组命名弹窗：标签条的新建、重命名与行右键菜单的「新建分组…」共用。
 * 每次打开把输入重置为 initialName；hint 给了就作为可见说明（如「新分组会包含…」），否则说明只给读屏。
 */
export function GroupNameDialog(props: {
  open: boolean;
  onOpenChange(open: boolean): void;
  title: string;
  initialName?: string;
  hint?: string | undefined;
  onSubmit(name: string): void;
}) {
  const { t } = useMessages();
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
          <DialogDescription className={props.hint ? undefined : "sr-only"}>
            {props.hint ?? t("groups.nameDescription")}
          </DialogDescription>
        </DialogHeader>
        {/* 输入表单随 DialogContent 打开才挂载，草稿每次从 initialName 开始。 */}
        <GroupNameForm initialName={props.initialName ?? ""} onOpenChange={props.onOpenChange} onSubmit={props.onSubmit} />
      </DialogContent>
    </Dialog>
  );
}

function GroupNameForm(props: { initialName: string; onOpenChange(open: boolean): void; onSubmit(name: string): void }) {
  const { t } = useMessages();
  const [draft, setDraft] = useState(props.initialName);
  const trimmed = draft.trim();
  const submit = () => {
    if (!trimmed) return;
    props.onSubmit(trimmed);
    props.onOpenChange(false);
  };
  return (
    <>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Input
          value={draft}
          maxLength={GROUP_NAME_MAX_LENGTH}
          placeholder={t("groups.namePlaceholder")}
          aria-label={t("groups.namePlaceholder")}
          autoFocus
          onChange={(event) => setDraft(event.target.value)}
        />
      </form>
      <DialogFooter>
        <Button variant="ghost" onClick={() => props.onOpenChange(false)}>
          {t("groups.cancel")}
        </Button>
        <Button disabled={!trimmed} onClick={submit}>
          {t("groups.save")}
        </Button>
      </DialogFooter>
    </>
  );
}
