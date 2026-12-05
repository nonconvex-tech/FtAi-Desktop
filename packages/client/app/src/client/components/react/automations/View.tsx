import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import { IconAlertCircle, IconBell, IconChevronDown, IconChevronRight, IconClock, IconDots, IconFileSearch, IconFilter, IconLoader2, IconNotebook, IconPlus, IconSearch, IconSparkles, IconAdjustmentsHorizontal } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useShell } from "@/composables/react/useShell";
import { useSessionStates } from "@/composables/react/useSessionStates";
import type { SessionState, SessionStatus } from "@/lib/sidebar-sessions";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { scheduleFrequencyLabel, systemTimeZone } from "@/lib/schedule-timing";
import { cn } from "@ftai/design-system";
import { automationGroups, isTaskModelUnavailable, sharedSessionStatusOwners, shownSessionId, visibleTasks, type AutomationFilter, type ReactAutomations } from "@/stores/react/automations";
import type { ScheduleCatalogEntry, ScheduleDeliveryRecord, ScheduleHistoryPage } from "@/services/schedule.service";
import { automationSuggestions, unscheduledAutomationSuggestions, type AutomationSuggestionId } from "@/prompts/automation-suggestions";
import { createMessages as createCoreMessages } from "@/i18n/core";
import { sidebarMenuButtonVariants } from "@/components/ui/sidebar/variants";
import { Button, IconButton } from "@ftai/design-system";
import { Input } from "../ui/Input";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator } from "../ui/DropdownMenu";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
import { StatusMark } from "../sidebar/SidebarParts";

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

export const AutomationSidebar = memo(function AutomationSidebar() {
  const app = useApplication(), automation = app.automations!, messages = useCoreMessages(), { t } = messages;
  const { tasks, filter, search, status, busy, busyTasks, activeDeliveries, selected, collapsed } = useStore(automation.store);
  const [searchOpen, setSearchOpen] = useState(false);
  const entries = visibleTasks(tasks, filter, search);
  // 多个非「每次运行另开新聊天」任务共享同一会话时，只把会话状态标归属给当前在途或最近一次投递的任务，避免全员转圈。
  const sharedStatusOwners = useMemo(() => sharedSessionStatusOwners(tasks, activeDeliveries), [tasks, activeDeliveries]);
  return <aside className="window-drag-region flex h-full min-h-0 flex-col px-1 pb-1 text-sidebar-foreground" aria-label={t("automations.listTitle")}>
    <div className="px-1 pb-1">
      <div className="app-shell-context-header">
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{t("automations.listTitle")}</h2>
        <DropdownMenu>
          <Tooltip><TooltipTrigger asChild><DropdownMenuTrigger asChild>
            <IconButton variant="ghost" size="sm" className="window-no-drag" label={t("automations.filters.label")} icon={<IconFilter />} />
          </DropdownMenuTrigger></TooltipTrigger><TooltipContent>{t("automations.filters.label")}</TooltipContent></Tooltip>
          <DropdownMenuContent align="end">
            <DropdownMenuRadioGroup value={filter} onValueChange={value => automation.setFilter(value as AutomationFilter)}>
              {(Object.keys(filters) as AutomationFilter[]).map(key => <DropdownMenuRadioItem key={key} value={key}>{t(`automations.filters.${filters[key]}`)}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <Tooltip><TooltipTrigger asChild><IconButton variant="ghost" size="sm" className="window-no-drag" label={t("automations.search.label")} aria-expanded={searchOpen} onClick={() => {
          setSearchOpen(!searchOpen);
          if (searchOpen) automation.setSearch("");
        }} icon={<IconSearch />} /></TooltipTrigger><TooltipContent>{t("automations.search.label")}</TooltipContent></Tooltip>
      </div>
      {searchOpen && <Input autoFocus type="search" className="window-no-drag mb-1 h-8" aria-label={t("automations.search.label")} placeholder={t("automations.search.placeholder")} value={search} onChange={event => automation.setSearch(event.target.value)} />}
      <DropdownMenu>
        <DropdownMenuTrigger asChild><Button type="button" variant="ghost" size="lg" className="window-no-drag w-full justify-start" disabled={!!busy}>
          <IconPlus />{t("automations.actions.newTask")}
        </Button></DropdownMenuTrigger>
        {/* 菜单与「新建任务」按钮同宽，不再缩成默认最小宽度挂在按钮左下角。 */}
        <DropdownMenuContent align="start" className="w-[var(--radix-dropdown-menu-trigger-width)]">
          <DropdownMenuItem onSelect={() => void automation.startGuided()}><IconSparkles className="size-4" />{t("automations.actions.createWithFtAi")}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => automation.open({ mode: "create" })}><IconAdjustmentsHorizontal className="size-4" />{t("automations.actions.manualSetup")}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
    <div className="window-no-drag min-h-0 flex-1 overflow-y-auto px-1">
      {status === "loading" ? <div className="flex justify-center p-3" role="status"><IconLoader2 className="size-4 animate-spin" /><span className="sr-only">{t("automations.loading")}</span></div>
        : !entries.length && tasks.length > 0 ? <p className="px-2 py-3 text-xs text-muted-foreground">{t(search ? "automations.search.empty" : "automations.filters.empty")}</p> : null}
      {automationGroups.map(group => {
        const items = entries.filter(task => task.status === group);
        // 空分组不显示；搜索时忽略折叠，免得匹配项藏在收起的分组里。
        if (!items.length) return null;
        const open = !!search || !collapsed[group];
        return <section key={group} className="group/section">
          {/* 搜索时分组强制展开，点标题不切换（否则清空搜索后才突然收起）。整行就是折叠按钮；展开时箭头悬浮才出现，折叠时常显并转向右，与主侧栏的分组标题一致。 */}
          <button type="button" className="app-shell-context-section-title group/row soft-ring flex w-full items-center gap-1 rounded-md px-2 text-left text-nav font-medium leading-5 text-text-tertiary/75 focus-visible:soft-ring-active" aria-expanded={open} onClick={() => { if (!search) automation.toggleGroup(group); }}>
            <span className="min-w-0 truncate">{t(`automations.groups.${group}`)}</span>
            <IconChevronDown className={cn("size-3.5 shrink-0", open ? "opacity-0 group-hover/row:opacity-100 group-focus-visible/row:opacity-100" : "-rotate-90")} />
          </button>
          {open && items.map(task => <TaskRow key={task.id} task={task} automation={automation} activeId={selected?.taskId === task.id ? selected.sessionId : undefined} busy={!!busy || busyTasks.includes(task.id)} ownsSharedStatus={!!task.newChatPerRun || sharedStatusOwners.has(task.id)} />)}
        </section>;
      })}
    </div>
  </aside>;
});

/**
 * 状态标照主侧栏会话行的规则画；没连上的设备上的会话不显示状态。
 * 已归档的运行不显示未读：自动归档的都是没人看过就跑成功的运行，用户开这个开关就是不想被它们打扰；
 * 出错、运行中等其余状态照常显示（手动归档的失败运行仍会标出错）。
 */
const shown = (state: SessionState | undefined, archived: boolean) =>
  state && !state.offline && state.status !== "idle" && !(archived && state.status === "unread") ? state.status : null;

/**
 * 重读的最新一页并入已加载的记录：新页在前，旧记录里不在新页的接在后面（都是更早的），按消息 id 去重；
 * 之前加载过更早的页时沿用旧游标，没加载过就用新页的。
 */
function mergeHistory(latest: ScheduleHistoryPage, current: ScheduleHistoryPage | null): ScheduleHistoryPage {
  if (!current) return latest;
  const seen = new Set(latest.records.map(record => record.messageId));
  const older = current.records.filter(record => !seen.has(record.messageId));
  if (!older.length) return latest;
  const { nextBefore: _latestCursor, ...rest } = latest;
  const records = [...latest.records, ...older];
  return current.nextBefore === undefined ? { ...rest, records } : { ...rest, records, nextBefore: current.nextBefore };
}

function TaskRow({ task, automation, activeId, busy, ownsSharedStatus }: { task: ScheduleCatalogEntry; automation: ReactAutomations; activeId?: string; busy: boolean; ownsSharedStatus: boolean }) {
  const app = useApplication(), shell = useShell(), messages = useCoreMessages(), { t } = messages;
  const [expanded, setExpanded] = useState(false);
  const [page, setPage] = useState<ScheduleHistoryPage | null>(null);
  const [failed, setFailed] = useState(false);
  const [more, setMore] = useState(false);
  const id = task.id, sessionId = task.sessionId, latest = task.lastDelivery?.messageId, perRun = task.newChatPerRun, showRuns = expanded && perRun;
  // 切换账号后若开启中的任务所绑定的模型不可用，行上直接提示手动更换模型。
  const modelUnavailable = useStore(app.workspace.store, state =>
    task.status === "active" && isTaskModelUnavailable(state.sessions.get(sessionId), state.models.providers, state.ready));
  // 每次开新对话的任务收起时也读第一页：任务行的状态标要看各次运行会话的状态。
  useEffect(() => {
    if (!perRun) return;
    let active = true;
    // 有新投递时重读最新一页，但不先清空：列表不闪「正在读取」，已加载的更早记录也接在后面保留。
    void automation.history({ id, sessionId }, 100).then(result => {
      if (!active) return;
      setFailed(false);
      setPage(current => mergeHistory(result, current));
    }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [automation, perRun, id, sessionId, latest]);
  function loadMore() {
    if (!page?.nextBefore || more) return;
    setMore(true);
    void automation.history(task, 100, page.nextBefore).then(result => {
      setPage(current => current === page ? { ...result, records: [...current.records, ...result.records] } : current);
    }, () => {
      // 游标可能已被宿主按保留设置裁掉（找不到这条就报错）：退回只看最新一页，免得卡在失败上。
      void automation.history(task, 100).then(result => { setFailed(false); setPage(result); }, () => setFailed(true));
    }).finally(() => setMore(false));
  }
  // 会话目录读好之后，不在其中的运行会话已被删除，不再列出；没读好时照旧列出，免得把正常会话误判为已删除。
  const ready = useStore(app.catalogs, state => state.sessions.ready);
  const listed = useStore(app.workspace.store, state => (page?.records ?? [])
    .filter(record => record.sessionId && (!ready || state.sessions.has(record.sessionId)))
    .map(record => record.messageId).join("\n"));
  const runs = page?.records.filter(record => listed.split("\n").includes(record.messageId)) ?? [];
  // 每次开新对话：看各次运行会话（第一页没读到时先看最近一次投递）；否则仅在拥有共享会话状态归属时看主会话。
  const lastRun = task.lastDelivery?.sessionId;
  const statusIds = useMemo(() => !perRun ? (ownsSharedStatus ? [sessionId] : []) : page ? runs.map(record => record.sessionId!) : lastRun ? [lastRun] : [],
    // runs 由 page 与 listed 决定，不另列依赖
    [perRun, ownsSharedStatus, sessionId, page, listed, lastRun]);
  const states = useSessionStates(app, shell, statusIds);
  const archived = useStore(app.workspace.store, state => statusIds.filter(sid => state.sessions.get(sid)?.archived).join("\n")).split("\n");
  const status = (sid: string) => shown(states.get(sid), archived.includes(sid));
  // 运行记录从新到旧：取最近一条有状态的运行。
  const rowStatus = statusIds.map(status).find(Boolean) ?? null;
  const mainSelected = activeId === task.sessionId;
  const time = messages.d(Date.parse(task.scheduledAt), dateOptions);
  const frequency = scheduleFrequencyLabel(task, messages.locale(), t, systemTimeZone());
  return <div>
    {/* 展开箭头与「更多」叠在行按钮两端，行按钮占满整行并在悬浮整行时高亮，两端按钮落在高亮框内。 */}
    <div className="group/menu-item relative">
      {task.newChatPerRun && <Tooltip><TooltipTrigger asChild><IconButton type="button" variant="ghost" size="sm" className="absolute start-0.5 top-1/2 z-10 -translate-y-1/2 hover:bg-sidebar-row-fill-strong" label={t(expanded ? "automations.history.collapse" : "automations.history.expand")} aria-expanded={expanded} onClick={() => setExpanded(!expanded)} icon={<IconChevronRight className={expanded ? "rotate-90" : ""} />} /></TooltipTrigger><TooltipContent>{t(expanded ? "automations.history.collapse" : "automations.history.expand")}</TooltipContent></Tooltip>}
      <button type="button" data-sidebar="menu-button" data-active={mainSelected} aria-current={mainSelected || undefined} className={`${sidebarMenuButtonVariants({ size: "sm" })} h-auto min-h-10 py-1 pe-8 text-left group-hover/menu-item:bg-sidebar-row-fill group-hover/menu-item:text-sidebar-accent-foreground data-[active=true]:group-hover/menu-item:bg-sidebar-row-fill-strong ${task.newChatPerRun ? "ps-7" : ""}`} onClick={() => automation.select(task)}>
        <span className="min-w-0 flex-1"><span className="block truncate font-medium">{task.title}</span><span className={cn("block truncate text-xs", modelUnavailable ? "text-destructive" : "text-muted-foreground")}>
          {/* 模型不可用时明确提示更换模型；否则按状态展示下次运行/暂停/结束。 */}
          {modelUnavailable ? t("automations.modelUnavailable")
            : task.status === "inactive" ? t("automations.endedAt", { time })
              : t("automations.rowTiming", { time: task.status === "active" ? t("automations.nextRun", { time }) : t("automations.groups.paused"), frequency })}
        </span></span>
        {/* 悬浮时让位给「更多」按钮；模型不可用优先提示，其余按主侧栏规则画状态标。 */}
        {modelUnavailable ? <Tooltip><TooltipTrigger asChild><span className="flex shrink-0 items-center group-hover/menu-item:hidden">
          <IconAlertCircle className="size-4 text-destructive" aria-label={t("automations.modelUnavailable")} />
        </span></TooltipTrigger><TooltipContent>{t("automations.modelUnavailable")}</TooltipContent></Tooltip>
          : rowStatus && <span className="flex shrink-0 items-center group-hover/menu-item:hidden">
            <StatusMark status={rowStatus} />
          </span>}
      </button>
      <DropdownMenu>
        {/* 菜单触发器放在外层，保留按钮的 data-state=open，避免 Tooltip 的状态覆盖菜单常显态。 */}
        <Tooltip><DropdownMenuTrigger asChild><TooltipTrigger asChild><IconButton variant="ghost" size="sm" label={t("automations.actions.more", { name: task.title })} className="absolute end-1 top-1/2 z-10 -translate-y-1/2 opacity-0 hover:bg-sidebar-row-fill-strong group-hover/menu-item:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100" icon={<IconDots />} /></TooltipTrigger></DropdownMenuTrigger><TooltipContent>{t("automations.actions.more", { name: task.title })}</TooltipContent></Tooltip>
        <DropdownMenuContent align="end">
          <DropdownMenuItem disabled={busy || task.status === "inactive"} onSelect={() => void automation.toggle(task)}>{t(task.status === "paused" ? "automations.actions.continue" : "automations.actions.pause")}</DropdownMenuItem>
          <DropdownMenuItem disabled={busy} onSelect={() => void automation.runNow(task)}>{t("automations.actions.runNow")}</DropdownMenuItem>
          <DropdownMenuItem disabled={busy} onSelect={() => automation.open({ mode: "edit", automationId: task.id })}>{t("automations.editor.editTitle")}</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem className="text-destructive data-[highlighted]:text-destructive" disabled={busy} onSelect={() => automation.requestDelete(task)}>{t("common.delete")}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
    {showRuns && <div className="ms-5">
      {runs.map(record => <RunRow key={record.messageId} record={record} status={status(record.sessionId!)} selected={activeId === record.sessionId} open={() => automation.select(task, record.sessionId)} />)}
      <p role="status" className="px-2 text-xs text-muted-foreground">{failed ? t("automations.history.failed") : !page ? t("automations.history.loading") : !page.nextBefore && !runs.length ? t("automations.history.empty") : null}</p>
      {page?.nextBefore && <Button variant="ghost" size="md" disabled={more} onClick={loadMore}>{t("automations.history.more")}</Button>}
    </div>}
  </div>;
}

function RunRow({ record, status, selected, open }: { record: ScheduleDeliveryRecord; status: SessionStatus | null; selected: boolean; open: () => void }) {
  const messages = useCoreMessages(), { t } = messages;
  const time = messages.d(Date.parse(record.deliveredAt), dateOptions);
  // 按钮的 aria-label 会盖住行内状态标的说明，状态并进按钮的名称里。
  const label = status ? t("automations.history.openWithStatus", { time, status: t(status === "unread" ? "sidebar.unreadReply" : `sidebar.status.${status}`) }) : t("automations.history.open", { time });
  return <button type="button" data-sidebar="menu-button" data-active={selected} aria-current={selected || undefined} aria-label={label} className={sidebarMenuButtonVariants({ size: "sm" })} onClick={open}>
    <span className="min-w-0 flex-1 truncate">{time}</span>{status && <StatusMark status={status} />}
  </button>;
}

export const AutomationsView = memo(function AutomationsView({ children }: { children?: ReactNode }) {
  const app = useApplication(), automation = app.automations!, messages = useCoreMessages(), { t } = messages;
  const state = useStore(automation.store);
  const sessionId = shownSessionId(state);
  // 选中的会话由 children（HostedChat）画，历史也由它读
  if (sessionId) return children;
  if (state.status === "loading") return null;
  const locale = messages.locale();
  const suggestions = unscheduledAutomationSuggestions(automationSuggestions(locale), state.tasks, suggestionNamesFor, Date.now(), systemTimeZone());
  // 右栏给工作建议时（没有任务或没选中任务）只用一套「安排任务」文案；读不到目录时另有说明。
  const copy = state.status === "unavailable" ? "unavailable" : "start";
  const icons = { dailyBrief: IconBell, weeklyReview: IconNotebook, blockerCheck: IconFileSearch };
  return <main className="flex h-full min-h-0 flex-col items-center justify-center overflow-y-auto p-5">
    <div className="w-full max-w-lg">
      <IconClock className="mx-auto size-9 text-muted-foreground" />
      <h2 className="mt-3 text-center text-base font-semibold">{t(`automations.${copy}.title`)}</h2>
      <p className="mt-1 text-center text-sm text-muted-foreground">{t(`automations.${copy}.description`)}</p>
      {state.status === "ready" && suggestions.length > 0 && <section className="mt-6 border-t border-border/60 pt-3">
        <h3 className="text-sm font-semibold">{t("automations.suggestions.title")}</h3>
        {suggestions.map(item => { const Icon = icons[item.id]; return <button key={item.id} type="button" className="soft-ring flex w-full items-start gap-3 py-3 text-left hover:bg-accent/20 focus-visible:soft-ring-active" onClick={() => automation.open({ mode: "create", suggestionId: item.id })}>
          <Icon className="mt-0.5 size-4 shrink-0" aria-hidden="true" /><span><span className="block text-sm font-medium">{t(`automations.suggestions.${item.id}.name`)}</span><span className="block text-xs text-muted-foreground">{t(`automations.suggestions.${item.id}.description`)}</span></span>
        </button>; })}
      </section>}
    </div>
  </main>;
});
