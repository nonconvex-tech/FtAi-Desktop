import { memo, useLayoutEffect, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createStore, useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { IconAdjustmentsHorizontal, IconAlertCircle, IconBell, IconChevronDown, IconClock, IconDots, IconFileSearch, IconFilter, IconHistory, IconNotebook, IconPencil, IconPlus, IconSparkles, IconX } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useColResize } from "@/composables/react/useColResize";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useSessionStates } from "@/composables/react/useSessionStates";
import { useShell } from "@/composables/react/useShell";
import { clockFrequencyLabel, scheduleFrequencyLabel, scheduleRepeatOf, systemTimeZone } from "@/lib/schedule-timing";
import type { SessionStatus } from "@/lib/sidebar-sessions";
import { formatShortDateTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import { automationSuggestions } from "@/prompts/automation-suggestions";
import type { ScheduleSuggestion } from "@/types/host/schedule";
import type { ScheduleCatalogEntry, ScheduleDeliveryRecord, ScheduleHistoryPage } from "@/services/schedule.service";
import { isTaskModelUnavailable, sharedSessionStatusOwners, shownSessionId, visibleTasks, AUTOMATION_SORTS, type AutomationFilter, type AutomationSort } from "@/stores/react/automations";
import { SettingsGroup } from "../settings/SettingsGroup";
import { StatusMark } from "../sidebar/SidebarParts";
import { Button } from "../ui/Button";
import { ColResizeHandle } from "../ui/ColResizeHandle";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "../ui/ContextMenu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/DropdownMenu";
import { EmptyState } from "../ui/EmptyState";
import { IconButton } from "../ui/IconButton";
import { LoadingRow } from "../ui/LoadingRow";
import { PageHeading } from "../ui/PageHeading";
import { Placeholder } from "../ui/Placeholder";
import { RowFrame } from "../ui/RowFrame";
import { SearchInput } from "../ui/SearchInput";
import { Spinner } from "../ui/Spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";

const filters = { all: "all", active: "enabled", paused: "paused", inactive: "completed" } as const;
/** 列表最窄 240，聊天至少留 480；两列放不下时右侧盖住列表。 */
const LIST_MIN = 240, CHAT_MIN = 480;

/**
 * 各会话的状态标，照主侧栏会话行的规则；没连上的设备上的会话不显示状态。
 * 已归档的运行不显示未读：自动归档的都是没人看过就跑成功的运行，用户开这个开关就是不想被它们打扰；
 * 出错、运行中等其余状态照常显示（手动归档的失败运行仍会标出错）。
 */
function useRunStatuses(sessionIds: readonly string[]) {
  const app = useApplication(), states = useSessionStates(app, useShell(), sessionIds);
  const archived = useStore(app.workspace.store, useShallow(state => sessionIds.filter(id => state.sessions.get(id)?.archived)));
  return (id: string): SessionStatus | null => {
    const state = states.get(id);
    return state && !state.offline && state.status !== "idle" && !(archived.includes(id) && state.status === "unread") ? state.status : null;
  };
}

/** 任务此刻的状态与时间文案。状态只看最近一次运行；多个任务共用一个会话时只标给 `ownsStatus` 的那个。 */
function useTaskSummary(task: ScheduleCatalogEntry, ownsStatus: boolean) {
  const app = useApplication(), messages = useCoreMessages(), { t } = messages;
  const statusId = task.newChatPerRun ? task.lastDelivery?.sessionId : ownsStatus ? task.sessionId : undefined;
  const statusOf = useRunStatuses(useMemo(() => statusId ? [statusId] : [], [statusId]));
  // 切换账号后若开启中的任务所绑定的模型不可用，直接提示手动更换模型。
  const modelUnavailable = useStore(app.workspace.store, state =>
    task.status === "active" && isTaskModelUnavailable(state.sessions.get(task.sessionId), state.models.providers, state.ready));
  return {
    status: statusId ? statusOf(statusId) : null,
    modelUnavailable,
    time: formatShortDateTime(Date.parse(task.scheduledAt), messages.locale()),
    // 开启中的一次性任务旁边已有下次运行时间，频率里不重复写。
    frequency: task.status === "active" && scheduleRepeatOf(task) === "once" ? t("automations.repeat.once")
      : scheduleFrequencyLabel(task, messages.locale(), t, systemTimeZone()),
  };
}

/** 任务的操作：页头「⋯」与列表右键共用，两处只差中间那一项（`children`）。 */
function TaskActions({ task, busy, Item, Separator, children }: { task: ScheduleCatalogEntry; busy: boolean; Item: typeof DropdownMenuItem | typeof ContextMenuItem; Separator: typeof DropdownMenuSeparator | typeof ContextMenuSeparator; children?: ReactNode }) {
  const automation = useApplication().automations!, { t } = useCoreMessages();
  return <>
    <Item disabled={busy} onSelect={() => void automation.runNow(task)}>{t("automations.actions.runNow")}</Item>
    {task.status !== "inactive" && <Item disabled={busy} onSelect={() => void automation.toggle(task)}>{t(task.status === "paused" ? "automations.actions.continue" : "automations.actions.pause")}</Item>}
    {children}
    <Separator />
    <Item variant="destructive" disabled={busy} onSelect={() => automation.requestDelete(task)}>{t("common.delete")}</Item>
  </>;
}

function TaskRow({ task, ownsStatus, wide, active }: { task: ScheduleCatalogEntry; ownsStatus: boolean; wide: boolean; active: boolean }) {
  const automation = useApplication().automations!, { t } = useCoreMessages();
  const { status, modelUnavailable, time, frequency } = useTaskSummary(task, ownsStatus);
  const busy = useStore(automation.store, state => !!state.busy || state.busyTasks.includes(task.id));
  const timing = modelUnavailable ? <span className="text-destructive">{t("automations.modelUnavailable")}</span>
    : task.status === "active" ? time : t(`automations.filters.${filters[task.status]}`);
  const mark = modelUnavailable ? <IconAlertCircle className="size-4 shrink-0 text-destructive" aria-hidden="true" /> : status && <StatusMark status={status} />;
  return <ContextMenu><ContextMenuTrigger asChild><button type="button" aria-current={active || undefined} data-active={active || undefined} onClick={() => automation.select(task)}
    className={cn("focus-ring w-full rounded-md px-3 py-2.5 text-start text-sm -outline-offset-2 hover:bg-fill data-[state=open]:bg-fill data-active:bg-fill-strong", wide ? COLUMNS : "flex items-center gap-2")}>
    {wide ? <>
      <span className="flex min-w-0 items-center gap-2"><span className="truncate font-medium">{task.title}</span>{mark}</span>
      <span className="truncate text-muted-foreground">{timing}</span>
      <span className="truncate text-muted-foreground">{frequency}</span>
    </> : <>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium">{task.title}</span>
        <span className="block truncate text-xs text-muted-foreground">{timing}{!modelUnavailable && ` · ${frequency}`}</span>
      </span>
      {mark}
    </>}
  </button></ContextMenuTrigger>
  <ContextMenuContent>
    <TaskActions task={task} busy={busy} Item={ContextMenuItem} Separator={ContextMenuSeparator}>
      {task.status !== "inactive" && <ContextMenuItem disabled={busy} onSelect={() => automation.open({ mode: "edit", automationId: task.id })}>{t("common.edit")}</ContextMenuItem>}
    </TaskActions>
  </ContextMenuContent></ContextMenu>;
}
const COLUMNS = "grid grid-cols-[minmax(0,4fr)_minmax(0,2fr)_minmax(0,3fr)] items-center gap-4";

function FilterMenu() {
  const automation = useApplication().automations!, { t } = useCoreMessages();
  const { filter, sort } = useStore(automation.store, useShallow(({ filter, sort }) => ({ filter, sort })));
  return <DropdownMenu>
    <Tooltip><DropdownMenuTrigger asChild><TooltipTrigger asChild>
      <IconButton size="lg" aria-label={t("automations.filters.label")}><IconFilter /></IconButton>
    </TooltipTrigger></DropdownMenuTrigger><TooltipContent>{t("automations.filters.label")}</TooltipContent></Tooltip>
    <DropdownMenuContent align="end">
      <DropdownMenuLabel>{t("automations.filters.status")}</DropdownMenuLabel>
      <DropdownMenuRadioGroup value={filter} onValueChange={value => automation.setFilter(value as AutomationFilter)}>
        {(Object.keys(filters) as AutomationFilter[]).map(key => <DropdownMenuRadioItem key={key} value={key}>{t(`automations.filters.${filters[key]}`)}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator />
      <DropdownMenuLabel>{t("automations.sort.label")}</DropdownMenuLabel>
      <DropdownMenuRadioGroup value={sort} onValueChange={value => automation.setSort(value as AutomationSort)}>
        {AUTOMATION_SORTS.map(key => <DropdownMenuRadioItem key={key} value={key}>{t(`automations.sort.${key}`)}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>;
}

/** 打开页面时取到的个性化推荐；看着的时候不换。 */
const NO_SUGGESTIONS = createStore(() => ({ shown: [] as readonly ScheduleSuggestion[] }));
function useSuggestions() {
  return useStore(useApplication().automations!.suggestions?.store ?? NO_SUGGESTIONS, state => state.shown);
}

function NewTaskMenu() {
  const automation = useApplication().automations!, { t } = useCoreMessages(), busy = useStore(automation.store, state => !!state.busy);
  // 还没有任务时首页已经列出推荐，菜单不重复。
  const hasTasks = useStore(automation.store, state => state.tasks.length > 0), personal = useSuggestions();
  return <DropdownMenu>
    <DropdownMenuTrigger asChild><Button disabled={busy}><IconPlus />{t("common.add")}<IconChevronDown /></Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      <DropdownMenuItem onSelect={() => void automation.startGuided()}><IconSparkles />{t("automations.actions.createWithFtAi")}</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => automation.open({ mode: "create" })}><IconAdjustmentsHorizontal />{t("automations.actions.manualSetup")}</DropdownMenuItem>
      {hasTasks && personal.length > 0 && <>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{t("automations.suggestions.title")}</DropdownMenuLabel>
        {personal.map((item, index) => <DropdownMenuItem key={index} onSelect={() => automation.open({ mode: "create", suggestion: item })}><IconClock />{item.title}</DropdownMenuItem>)}
      </>}
    </DropdownMenuContent>
  </DropdownMenu>;
}

function TaskList({ wide }: { wide: boolean }) {
  const automation = useApplication().automations!, { t } = useCoreMessages();
  const { tasks, filter, sort, search, status, activeDeliveries, selected } = useStore(automation.store);
  const entries = visibleTasks(tasks, filter, search, sort);
  // 多个非「每次运行另开新聊天」任务共享同一会话时，只把会话状态标归属给当前在途或最近一次投递的任务，避免全员转圈。
  const owners = useMemo(() => sharedSessionStatusOwners(tasks, activeDeliveries), [tasks, activeDeliveries]);
  const tools = tasks.length > 0 && <>
    <FilterMenu />
    <div className={wide ? "w-52" : "min-w-0 flex-1"}><SearchInput variant="surface" size="md" value={search} onValueChange={automation.setSearch} aria-label={t("automations.search.label")} placeholder={t("automations.search.placeholder")} /></div>
  </>;
  return <div className="flex h-full min-h-0 flex-col px-4 pt-4">
    <PageHeading title={t("automations.title")} className={wide ? undefined : "flex-nowrap items-center"} actions={<>{wide && tools}<NewTaskMenu /></>} />
    {!wide && <div className="mt-3 flex items-center gap-1.5">{tools}</div>}
    <div className="mt-3 min-h-0 flex-1 overflow-y-auto pb-4">
      {wide && entries.length > 0 && <div className={cn(COLUMNS, "border-b border-border-subtle px-3 py-2 text-xs text-muted-foreground")}>
        <span>{t("automations.columns.task")}</span><span>{t("automations.columns.nextRun")}</span><span>{t("automations.columns.frequency")}</span>
      </div>}
      {entries.map(task => <TaskRow key={task.id} task={task} ownsStatus={owners.has(task.id)} wide={wide} active={selected?.taskId === task.id} />)}
      {status === "loading" ? <LoadingRow label={t("automations.loading")} />
        : !tasks.length ? <Start />
          : !entries.length && <Placeholder plain>{t(search ? "automations.search.empty" : "automations.filters.empty")}</Placeholder>}
    </div>
  </div>;
}

const MAX_SUGGESTIONS = 3;
const SUGGESTION_ICONS = { dailyBrief: IconBell, weeklyReview: IconNotebook, blockerCheck: IconFileSearch };
/** 还没有任务时给三条推荐：个性化的在前，不够的用默认的补；读不到目录时说明原因。 */
function Start() {
  const automation = useApplication().automations!, messages = useCoreMessages(), { t } = messages, locale = messages.locale();
  const unavailable = useStore(automation.store, state => state.status === "unavailable"), personal = useSuggestions();
  if (unavailable) return <EmptyState icon={<IconClock />} title={t("automations.unavailable.title")} description={t("automations.unavailable.description")} />;
  const rows = [
    ...personal.map((item, index) => ({ key: `personal-${index}`, icon: IconClock, name: item.title, description: item.description, schedule: item.schedule,
      source: { mode: "create" as const, suggestion: item } })),
    ...automationSuggestions(locale).map(({ id, schedule }) => ({ key: id, icon: SUGGESTION_ICONS[id], name: t(`automations.suggestions.${id}.name`), description: t(`automations.suggestions.${id}.description`), schedule,
      source: { mode: "create" as const, suggestionId: id } })),
  ].slice(0, MAX_SUGGESTIONS);
  return <div className="mx-auto w-full max-w-lg py-10">
    <EmptyState tone="intro" icon={<IconClock />} title={t("automations.start.title")} description={t("automations.start.description")} className="px-0 pt-0 pb-8" />
    <SettingsGroup>
      {rows.map(({ key, icon: Icon, name, description, schedule, source }) => <RowFrame as="button" key={key} className="justify-start gap-3" onClick={() => automation.open(source)}>
        <Icon className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0"><span className="block text-sm font-medium">{name}</span><span className="mt-0.5 block text-xs text-muted-foreground">{clockFrequencyLabel(schedule, locale, t)} · {description}</span></span>
      </RowFrame>)}
    </SettingsGroup>
  </div>;
}

/** 运行记录：打开菜单时读第一页，有新投递时重读。用同一个聊天的运行只有最近一次能标状态。 */
function RunItems({ task, taskStatus }: { task: ScheduleCatalogEntry; taskStatus: SessionStatus | null }) {
  const app = useApplication(), automation = app.automations!, messages = useCoreMessages(), { t } = messages;
  const selected = useStore(automation.store, state => state.selected);
  const [page, setPage] = useState<ScheduleHistoryPage | null>(null);
  const [failed, setFailed] = useState(false);
  const [more, setMore] = useState(false);
  const { id, sessionId } = task, latest = task.lastDelivery?.messageId;
  useEffect(() => {
    let active = true;
    void automation.history({ id, sessionId }, 100).then(result => { if (active) { setFailed(false); setPage(result); } }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [automation, id, sessionId, latest]);
  function loadMore() {
    if (!page?.nextBefore || more) return;
    setMore(true);
    void automation.history(task, 100, page.nextBefore).then(result => {
      setFailed(false);
      setPage(current => current === page ? { ...result, records: [...current.records, ...result.records] } : current);
    }, () => setFailed(true)).finally(() => setMore(false));
  }
  // 会话目录读好之后，不在其中的运行会话已被删除，不再列出；没读好时照旧列出，免得把正常会话误判为已删除。
  const ready = useStore(app.catalogs, state => state.sessions.ready);
  const listed = useStore(app.workspace.store, useShallow(state => (page?.records ?? [])
    .filter(record => !record.sessionId || !ready || state.sessions.has(record.sessionId)).map(record => record.messageId)));
  const runs = useMemo(() => page?.records.filter(record => listed.includes(record.messageId)) ?? [], [page, listed]);
  const statusOf = useRunStatuses(useMemo(() => runs.flatMap(record => record.sessionId ?? []), [runs]));
  const current = selected?.messageId ?? runs.find(record => (record.sessionId ?? sessionId) === selected?.sessionId)?.messageId;
  const item = (record: ScheduleDeliveryRecord) => {
    const status = record.sessionId ? statusOf(record.sessionId) : record.messageId === latest && !task.newChatPerRun ? taskStatus : null;
    return <DropdownMenuRadioItem key={record.messageId} value={record.messageId} onSelect={() => automation.select(task, record.sessionId ?? sessionId, record.messageId)}>
      <span className="min-w-0 flex-1 truncate tabular-nums">{formatShortDateTime(Date.parse(record.deliveredAt), messages.locale())}</span>{status && <StatusMark status={status} />}
    </DropdownMenuRadioItem>;
  };
  return <>
    <DropdownMenuRadioGroup value={current ?? ""}>{runs.map(item)}</DropdownMenuRadioGroup>
    {failed ? <Placeholder plain tone="destructive">{t("automations.history.failed")}</Placeholder>
      : !page ? <LoadingRow label={t("automations.history.loading")} />
        : !page.nextBefore && !runs.length && <Placeholder plain>{t("automations.history.empty")}</Placeholder>}
    {page?.nextBefore && <DropdownMenuItem disabled={more} onSelect={event => { event.preventDefault(); loadMore(); }}>{t("automations.history.more")}</DropdownMenuItem>}
  </>;
}

/** 右侧页头。正在用 FtAi 新建任务时还没有任务，只有名称和关闭。 */
function TaskHeader({ task, shown }: { task: ScheduleCatalogEntry | undefined; shown: string }) {
  const automation = useApplication().automations!, { t } = useCoreMessages();
  return <header className="flex shrink-0 items-center gap-1 border-b border-border-subtle py-2 ps-4 pe-2">
    {task ? <TaskHeading key={task.id} task={task} shown={shown} /> : <h2 className="min-w-0 flex-1 truncate text-base font-semibold">{t("automations.actions.newTask")}</h2>}
    <Tooltip><TooltipTrigger asChild><IconButton aria-label={t("common.close")} onClick={automation.showList}><IconX /></IconButton></TooltipTrigger><TooltipContent>{t("common.close")}</TooltipContent></Tooltip>
  </header>;
}

function TaskHeading({ task, shown }: { task: ScheduleCatalogEntry; shown: string }) {
  const automation = useApplication().automations!, { t } = useCoreMessages();
  const { tasks, activeDeliveries, busy: anyBusy, busyTasks } = useStore(automation.store);
  const ownsStatus = useMemo(() => sharedSessionStatusOwners(tasks, activeDeliveries).has(task.id), [tasks, activeDeliveries, task.id]);
  const { status, modelUnavailable, time, frequency } = useTaskSummary(task, ownsStatus);
  const busy = !!anyBusy || busyTasks.includes(task.id), more = t("automations.actions.more", { name: task.title });
  // 正在看较早的一次时，最近一次的未读、出错等标在「运行记录」旁；运行中已写在副标题里。
  const unseen = task.newChatPerRun && task.lastDelivery?.sessionId !== shown && status !== "running" ? status : null;
  return <>
    <div className="min-w-0 flex-1">
      <h2 className="truncate text-base font-semibold">{task.title}</h2>
      <p className={cn("flex items-center gap-1.5 text-xs", modelUnavailable ? "text-destructive" : "text-muted-foreground")}>
        {!modelUnavailable && status === "running" && <Spinner />}
        <span className="truncate">{modelUnavailable ? t("automations.modelUnavailable")
          : status === "running" ? t("sidebar.status.running")
            : task.status === "active" ? `${frequency} · ${t("automations.nextRun", { time })}`
              : task.status === "paused" ? `${t("automations.filters.paused")} · ${frequency}` : t("automations.endedAt", { time })}</span>
      </p>
    </div>
    <DropdownMenu>
      <Tooltip><DropdownMenuTrigger asChild><TooltipTrigger asChild><IconButton wide={!!unseen} aria-label={t("automations.history.title")}><IconHistory />{unseen && <StatusMark status={unseen} />}</IconButton></TooltipTrigger></DropdownMenuTrigger><TooltipContent>{t("automations.history.title")}</TooltipContent></Tooltip>
      <DropdownMenuContent align="end"><RunItems task={task} taskStatus={status} /></DropdownMenuContent>
    </DropdownMenu>
    {task.status !== "inactive" && <Tooltip><TooltipTrigger asChild><IconButton aria-label={t("common.edit")} disabled={busy} onClick={() => automation.open({ mode: "edit", automationId: task.id })}><IconPencil /></IconButton></TooltipTrigger><TooltipContent>{t("common.edit")}</TooltipContent></Tooltip>}
    <DropdownMenu>
      <Tooltip><DropdownMenuTrigger asChild><TooltipTrigger asChild><IconButton aria-label={more}><IconDots /></IconButton></TooltipTrigger></DropdownMenuTrigger><TooltipContent>{more}</TooltipContent></Tooltip>
      <DropdownMenuContent align="end">
        <TaskActions task={task} busy={busy} Item={DropdownMenuItem} Separator={DropdownMenuSeparator}>
          {task.newChatPerRun && <DropdownMenuItem disabled={shown === task.sessionId} onSelect={() => automation.select(task, task.sessionId)}>{t("automations.actions.openCreationChat")}</DropdownMenuItem>}
        </TaskActions>
      </DropdownMenuContent>
    </DropdownMenu>
  </>;
}

/** 没选任务时是全宽列表；选中后左侧列表、右侧聊天。聊天（children）始终在同一位置，两种摆法切换时不重新挂载。 */
export const AutomationsView = memo(function AutomationsView({ children }: { children?: ReactNode }) {
  const application = useApplication(), automation = application.automations!, { t, locale } = useCoreMessages();
  const state = useStore(automation.store), shown = shownSessionId(state);
  const language = locale(), account = useStore(application.identity, state => state.account?.user?.id);
  const task = state.creationSessionId ? undefined : state.tasks.find(item => item.id === state.selected?.taskId);
  const root = useRef<HTMLElement>(null);
  // 设置盖在上面时这一页不卸载：换了语言或账号要重新取，旧的推荐不能留着。
  useLayoutEffect(() => automation.suggestions?.show(), [automation, language, account]);
  const [available, setAvailable] = useState(0);
  useLayoutEffect(() => {
    // 视图切走时宽度为 0，不量。
    const measure = () => { if (root.current?.clientWidth) setAvailable(root.current.clientWidth); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root.current!);
    return () => observer.disconnect();
  }, []);
  const max = Math.max(LIST_MIN, available - CHAT_MIN), width = Math.min(state.listWidth, max);
  const resize = useColResize({ edge: () => "right", width: () => width, min: () => LIST_MIN, max: () => max, onResize: automation.setListWidth });
  const covered = !!shown && (available < LIST_MIN + CHAT_MIN || !state.tasks.length);
  return <main ref={root} className="flex h-full min-h-0">
    {!covered && <div className={cn("relative min-w-0", shown ? "shrink-0" : "flex-1")} style={shown ? { width } : undefined}>
      <TaskList wide={!shown} />
      {shown && <ColResizeHandle edge="right" tooltip={t("automations.resize")} tabIndex={0} aria-valuemin={LIST_MIN} aria-valuemax={max} aria-valuenow={width}
        onKeyDown={event => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          automation.setListWidth(Math.min(max, Math.max(LIST_MIN, width + (event.key === "ArrowRight" ? 10 : -10))));
        }}
        onPointerDown={resize.startResize} onPointerMove={resize.resize} onPointerUp={resize.finishResize} onPointerCancel={resize.finishResize} />}
    </div>}
    {shown && <section key="chat" className="flex min-w-0 flex-1 flex-col">
      <TaskHeader task={task} shown={shown} />
      <div className="min-h-0 flex-1">{children}</div>
    </section>}
  </main>;
});
