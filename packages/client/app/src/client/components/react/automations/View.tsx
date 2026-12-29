import { memo, useLayoutEffect, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { IconAdjustmentsHorizontal, IconAlertCircle, IconBell, IconClock, IconDots, IconFileSearch, IconFilter, IconNotebook, IconPlus, IconSparkles, IconX } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useColResize } from "@/composables/react/useColResize";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useSessionStates } from "@/composables/react/useSessionStates";
import { useShell } from "@/composables/react/useShell";
import { createMessages as createCoreMessages } from "@/i18n/core";
import { EFFORT_LABELS, modelLabel } from "@/lib/model-selection";
import { scheduleFrequencyLabel, systemTimeZone } from "@/lib/schedule-timing";
import type { SessionStatus } from "@/lib/sidebar-sessions";
import { cn } from "@/lib/utils";
import { automationSuggestions, unscheduledAutomationSuggestions, type AutomationSuggestionId } from "@/prompts/automation-suggestions";
import type { ScheduleCatalogEntry, ScheduleDeliveryRecord, ScheduleHistoryPage } from "@/services/schedule.service";
import { isTaskModelUnavailable, sharedSessionStatusOwners, shownSessionId, visibleTasks, type AutomationFilter } from "@/stores/react/automations";
import { SettingsGroup } from "../settings/SettingsGroup";
import { StatusMark } from "../sidebar/SidebarParts";
import { Button } from "../ui/Button";
import { ColResizeHandle } from "../ui/ColResizeHandle";
import { DetailItem } from "../ui/DetailList";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/DropdownMenu";
import { EmptyState } from "../ui/EmptyState";
import { IconButton } from "../ui/IconButton";
import { PageHeading } from "../ui/PageHeading";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/Popover";
import { RowFrame } from "../ui/RowFrame";
import { SearchInput } from "../ui/SearchInput";
import { Spinner } from "../ui/Spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";

/**
 * 建议项按中英双语标题共同去重；两份固定文案在模块级惰性读取并缓存，
 * 避免每次渲染都构造并销毁多份 Intlify 上下文（不修改全局语言）。
 */
let cachedSuggestionNames: Map<AutomationSuggestionId, readonly string[]> | null = null;
function suggestionNamesFor(id: AutomationSuggestionId): readonly string[] {
  if (!cachedSuggestionNames) {
    cachedSuggestionNames = new Map();
    const scopes = (["zh-CN", "en-US"] as const).map((locale) =>
      createCoreMessages(locale),
    );
    try {
      for (const item of automationSuggestions("zh-CN")) {
        cachedSuggestionNames.set(
          item.id,
          scopes.map((m) => m.t(`automations.suggestions.${item.id}.name`)),
        );
      }
    } finally {
      for (const m of scopes) m.dispose();
    }
  }
  return cachedSuggestionNames.get(id) ?? [];
}

const dateOptions = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" } as const;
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
    time: messages.d(Date.parse(task.scheduledAt), dateOptions),
    frequency: scheduleFrequencyLabel(task, messages.locale(), t, systemTimeZone()),
  };
}

function TaskRow({ task, ownsStatus, wide, active }: { task: ScheduleCatalogEntry; ownsStatus: boolean; wide: boolean; active: boolean }) {
  const automation = useApplication().automations!, { t } = useCoreMessages();
  const { status, modelUnavailable, time, frequency } = useTaskSummary(task, ownsStatus);
  const timing = modelUnavailable ? <span className="text-destructive">{t("automations.modelUnavailable")}</span>
    : task.status === "active" ? time : t(`automations.filters.${filters[task.status]}`);
  const mark = modelUnavailable ? <IconAlertCircle className="size-4 shrink-0 text-destructive" aria-hidden="true" /> : status && <StatusMark status={status} />;
  return <button type="button" aria-current={active || undefined} data-active={active || undefined} onClick={() => automation.select(task)}
    className={cn("focus-ring w-full border-b border-border/60 px-3 py-2.5 text-start text-sm -outline-offset-2 hover:bg-fill data-active:bg-fill-strong", wide ? COLUMNS : "flex items-center gap-2")}>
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
  </button>;
}
const COLUMNS = "grid grid-cols-[minmax(0,4fr)_minmax(0,2fr)_minmax(0,3fr)] items-center gap-4";

function FilterMenu() {
  const automation = useApplication().automations!, { t } = useCoreMessages(), filter = useStore(automation.store, state => state.filter);
  return <DropdownMenu>
    <Tooltip><DropdownMenuTrigger asChild><TooltipTrigger asChild>
      <IconButton aria-label={t("automations.filters.label")}><IconFilter /></IconButton>
    </TooltipTrigger></DropdownMenuTrigger><TooltipContent>{t("automations.filters.label")}</TooltipContent></Tooltip>
    <DropdownMenuContent align="end">
      <DropdownMenuRadioGroup value={filter} onValueChange={value => automation.setFilter(value as AutomationFilter)}>
        {(Object.keys(filters) as AutomationFilter[]).map(key => <DropdownMenuRadioItem key={key} value={key}>{t(`automations.filters.${filters[key]}`)}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>;
}

function NewTaskMenu() {
  const automation = useApplication().automations!, { t } = useCoreMessages(), busy = useStore(automation.store, state => !!state.busy);
  return <DropdownMenu>
    <DropdownMenuTrigger asChild><Button disabled={busy}><IconPlus />{t("automations.actions.newTask")}</Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      <DropdownMenuItem onSelect={() => void automation.startGuided()}><IconSparkles />{t("automations.actions.createWithFtAi")}</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => automation.open({ mode: "create" })}><IconAdjustmentsHorizontal />{t("automations.actions.manualSetup")}</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>;
}

function TaskList({ wide }: { wide: boolean }) {
  const automation = useApplication().automations!, { t } = useCoreMessages();
  const { tasks, filter, search, status, activeDeliveries, selected } = useStore(automation.store);
  const entries = visibleTasks(tasks, filter, search);
  // 多个非「每次运行另开新聊天」任务共享同一会话时，只把会话状态标归属给当前在途或最近一次投递的任务，避免全员转圈。
  const owners = useMemo(() => sharedSessionStatusOwners(tasks, activeDeliveries), [tasks, activeDeliveries]);
  const tools = tasks.length > 0 && <>
    <FilterMenu />
    <div className={wide ? "w-52" : "min-w-0 flex-1"}><SearchInput value={search} onValueChange={automation.setSearch} aria-label={t("automations.search.label")} placeholder={t("automations.search.placeholder")} /></div>
  </>;
  return <div className={cn("mx-auto flex h-full min-h-0 w-full flex-col pt-4", wide ? "max-w-200 px-6 lg:px-8" : "px-4")}>
    <PageHeading title={t("automations.title")} className={wide ? undefined : "flex-nowrap items-center"} actions={<>{wide && tools}<NewTaskMenu /></>} />
    {!wide && <div className="mt-3 flex items-center gap-1.5">{tools}</div>}
    <div className="mt-3 min-h-0 flex-1 overflow-y-auto pb-4">
      {wide && entries.length > 0 && <div className={cn(COLUMNS, "border-b border-border/60 px-3 py-2 text-xs text-muted-foreground")}>
        <span>{t("automations.columns.task")}</span><span>{t("automations.columns.nextRun")}</span><span>{t("automations.columns.frequency")}</span>
      </div>}
      {entries.map(task => <TaskRow key={task.id} task={task} ownsStatus={owners.has(task.id)} wide={wide} active={selected?.taskId === task.id} />)}
      {status === "loading" ? <div className="flex justify-center p-6 text-muted-foreground" role="status"><Spinner size="md" /><span className="sr-only">{t("automations.loading")}</span></div>
        : !tasks.length ? <Start />
          : !entries.length && <p className="px-3 py-3 text-sm text-muted-foreground">{t(search ? "automations.search.empty" : "automations.filters.empty")}</p>}
    </div>
  </div>;
}

/** 还没有任务时给工作建议；读不到目录时说明原因。 */
function Start() {
  const automation = useApplication().automations!, messages = useCoreMessages(), { t } = messages;
  const unavailable = useStore(automation.store, state => state.status === "unavailable");
  if (unavailable) return <EmptyState icon={<IconClock />} title={t("automations.unavailable.title")} description={t("automations.unavailable.description")} />;
  const suggestions = unscheduledAutomationSuggestions(automationSuggestions(messages.locale()), [], suggestionNamesFor, Date.now(), systemTimeZone());
  const icons = { dailyBrief: IconBell, weeklyReview: IconNotebook, blockerCheck: IconFileSearch };
  return <div className="mx-auto w-full max-w-lg py-10">
    <EmptyState tone="intro" icon={<IconClock />} title={t("automations.start.title")} description={t("automations.start.description")} className="px-0 pt-0 pb-8" />
    {suggestions.length > 0 && <SettingsGroup title={t("automations.suggestions.title")}>
      {suggestions.map(item => { const Icon = icons[item.id]; return <RowFrame as="button" key={item.id} className="justify-start gap-3" onClick={() => automation.open({ mode: "create", suggestionId: item.id })}>
        <Icon className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0"><span className="block text-sm font-medium">{t(`automations.suggestions.${item.id}.name`)}</span><span className="mt-0.5 block text-xs text-muted-foreground">{t(`automations.suggestions.${item.id}.description`)}</span></span>
      </RowFrame>; })}
    </SettingsGroup>}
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
      <span className="min-w-0 flex-1 truncate tabular-nums">{messages.d(Date.parse(record.deliveredAt), dateOptions)}</span>{status && <StatusMark status={status} />}
    </DropdownMenuRadioItem>;
  };
  const note = failed ? "failed" : !page ? "loading" : !page.nextBefore && !runs.length ? "empty" : null;
  return <>
    <DropdownMenuRadioGroup value={current ?? ""}>{runs.map(item)}</DropdownMenuRadioGroup>
    {note && <p role="status" className="px-2 py-1.5 text-sm text-muted-foreground">{t(`automations.history.${note}`)}</p>}
    {page?.nextBefore && <DropdownMenuItem disabled={more} onSelect={event => { event.preventDefault(); loadMore(); }}>{t("automations.history.more")}</DropdownMenuItem>}
  </>;
}

function TaskDetails({ task, frequency, time }: { task: ScheduleCatalogEntry; frequency: string; time: string }) {
  const app = useApplication(), automation = app.automations!, { t } = useCoreMessages();
  const [open, setOpen] = useState(false);
  const session = useStore(app.workspace.store, state => state.sessions.get(task.sessionId));
  const providers = useStore(app.workspace.store, state => state.models.providers);
  const project = useStore(app.workspace.store, state => state.projects.find(item => item.id === session?.projectId)?.name);
  const close = (action: () => void) => () => { setOpen(false); action(); };
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild><Button variant="ghost" size="sm">{t("automations.details.title")}</Button></PopoverTrigger>
    <PopoverContent align="end" className="flex max-h-(--radix-popover-content-available-height) w-90 flex-col gap-3 overflow-y-auto p-4">
      <section>
        <h3 className="text-xs text-muted-foreground">{t("automations.fields.prompt")}</h3>
        <p className="mt-1 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{task.prompt}</p>
      </section>
      <dl>
        <DetailItem label={t("automations.columns.frequency")}>{frequency}</DetailItem>
        <DetailItem label={t("automations.columns.nextRun")}>{task.status === "active" ? time : t(`automations.filters.${filters[task.status]}`)}</DetailItem>
        <DetailItem label={t("automations.details.runMode")}>{t(task.newChatPerRun ? "automations.fields.newChatPerRun" : "automations.details.sameChat")}</DetailItem>
        {task.newChatPerRun && <DetailItem label={t("automations.fields.archiveSuccessfulRuns")}>{t(task.archiveSuccessfulRuns ? "automations.details.on" : "automations.details.off")}</DetailItem>}
        <DetailItem label={t("automations.fields.model")}>{session?.selectedModel && session.selectedProviderName && modelLabel(providers, { providerName: session.selectedProviderName, model: session.selectedModel })}</DetailItem>
        <DetailItem label={t("automations.fields.reasoningEffort")}>{session?.reasoningEffort && t(EFFORT_LABELS[session.reasoningEffort])}</DetailItem>
        <DetailItem label={t("automations.fields.project")}>{project ?? t("automations.fields.noProject")}</DetailItem>
        {task.newChatPerRun && <DetailItem label={t("automations.details.creationChat")}>
          <Button variant="link" size="sm" className="px-0" onClick={close(() => automation.select(task, task.sessionId))}>{t("automations.details.open")}</Button>
        </DetailItem>}
      </dl>
      {task.status !== "inactive" && <Button variant="outline" className="self-start" onClick={close(() => automation.open({ mode: "edit", automationId: task.id }))}>{t("automations.details.edit")}</Button>}
    </PopoverContent>
  </Popover>;
}

/** 右侧页头。正在用 FtAi 新建任务时还没有任务，只有名称和关闭。 */
function TaskHeader({ task, shown }: { task: ScheduleCatalogEntry | undefined; shown: string }) {
  const automation = useApplication().automations!, { t } = useCoreMessages();
  return <header className="flex shrink-0 items-center gap-1 border-b border-border/60 py-2 ps-4 pe-2">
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
      <DropdownMenuTrigger asChild><Button variant="ghost" size="sm">{t("automations.history.title")}{unseen && <StatusMark status={unseen} />}</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60"><RunItems task={task} taskStatus={status} /></DropdownMenuContent>
    </DropdownMenu>
    <TaskDetails task={task} frequency={frequency} time={time} />
    <DropdownMenu>
      <Tooltip><DropdownMenuTrigger asChild><TooltipTrigger asChild><IconButton aria-label={more}><IconDots /></IconButton></TooltipTrigger></DropdownMenuTrigger><TooltipContent>{more}</TooltipContent></Tooltip>
      <DropdownMenuContent align="end">
        <DropdownMenuItem disabled={busy} onSelect={() => void automation.runNow(task)}>{t("automations.actions.runNow")}</DropdownMenuItem>
        {task.status !== "inactive" && <>
          <DropdownMenuItem disabled={busy} onSelect={() => void automation.toggle(task)}>{t(task.status === "paused" ? "automations.actions.continue" : "automations.actions.pause")}</DropdownMenuItem>
          <DropdownMenuItem disabled={busy} onSelect={() => automation.open({ mode: "edit", automationId: task.id })}>{t("automations.details.edit")}</DropdownMenuItem>
        </>}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" disabled={busy} onSelect={() => automation.requestDelete(task)}>{t("common.delete")}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </>;
}

/** 没选任务时是全宽列表；选中后左侧列表、右侧聊天。聊天（children）始终在同一位置，两种摆法切换时不重新挂载。 */
export const AutomationsView = memo(function AutomationsView({ children }: { children?: ReactNode }) {
  const automation = useApplication().automations!, { t } = useCoreMessages();
  const state = useStore(automation.store), shown = shownSessionId(state);
  const task = state.creationSessionId ? undefined : state.tasks.find(item => item.id === state.selected?.taskId);
  const root = useRef<HTMLElement>(null);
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
