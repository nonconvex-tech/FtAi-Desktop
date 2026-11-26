import { supportedEffort } from "@/lib/model-selection";
import { createStore } from "zustand/vanilla";
import { createLifetime } from "@/lib/lifetime";
import { logger } from "@/lib/logger";
import { ScheduleFailure, scheduleErrorKey } from "@/lib/schedule-errors";
import {
  defaultScheduleForm,
  scheduleFormFromRecord,
  scheduleFormProblem,
  scheduleRepeatOf,
  scheduleTimeZoneOf,
  scheduleTiming,
  scheduleCreateSelector,
  systemTimeZone,
  MAX_SCHEDULE_TITLE_LENGTH,
  type ScheduleForm,
} from "@/lib/schedule-timing";
import { automationCreatePrompt } from "@/prompts/automation-create";
import { automationSetupPrompt } from "@/prompts/automation-setup";
import {
  automationSuggestions,
  applySuggestionSchedule,
  type AutomationSuggestionId,
} from "@/prompts/automation-suggestions";
import type {
  scheduleService,
  ScheduleCatalogEntry,
} from "@/services/schedule.service";
import type { SessionService } from "@/services/session.service";
import type { TrackingService } from "@/services/tracking.service";
import type { ReactWorkspace } from "./workspace";
import type { createNotifications } from "./notifications";
import type { createMessages } from "@/i18n/react";
import type { NoticeController } from "./notices";
import type { ActiveChatReasoningEffort } from "@/types";

export type AutomationSource =
  | { mode: "create"; suggestionId?: AutomationSuggestionId }
  | { mode: "edit"; automationId: string };
export interface AutomationDraft {
  name: string;
  prompt: string;
  newChatPerRun: boolean;
  archiveSuccessfulRuns: boolean;
  session: {
    projectId: string | null;
    providerName: string;
    model: string;
    reasoningEffort: ActiveChatReasoningEffort;
  };
  timeZone: string;
  schedule: ScheduleForm;
}
interface Editor {
  serial: number;
  source: AutomationSource;
  draft: AutomationDraft;
  baseline: string;
  expected?: ScheduleCatalogEntry;
}
export interface AutomationServices {
  schedules: typeof scheduleService;
  session: Pick<
    SessionService,
    | "create"
    | "rename"
    | "selectModel"
    | "setPermissionMode"
    | "setWebSearchEnabled"
    | "setDataSourceSelections"
  >;
  /** 新建、修改、暂停或恢复、立即运行、删除的埋点；没给时不上报。 */
  tracking?: Pick<
    TrackingService,
    | "trackScheduleCreate"
    | "trackScheduleUpdate"
    | "trackScheduleToggle"
    | "trackScheduleRunNow"
    | "trackScheduleDelete"
  >;
}
type Pending =
  | { kind: "open"; source: AutomationSource }
  | { kind: "close" }
  | { kind: "reload" };
export type AutomationFilter = "all" | ScheduleCatalogEntry["status"];
/** 侧栏分组的先后：已开启、已暂停、已结束。 */
export const automationGroups = ["active", "paused", "inactive"] as const satisfies readonly ScheduleCatalogEntry["status"][];
/** 按侧栏分组的先后排好（组内保持目录顺序），删除后按下标选中邻近任务时与界面顺序一致。 */
export function visibleTasks(tasks: readonly ScheduleCatalogEntry[], filter: AutomationFilter, search: string) {
  const query = search.trim().toLocaleLowerCase();
  return tasks.filter(task => (filter === "all" || task.status === filter)
    && (!query || task.title.toLocaleLowerCase().includes(query) || task.prompt.toLocaleLowerCase().includes(query)))
    .sort((a, b) => automationGroups.indexOf(a.status) - automationGroups.indexOf(b.status));
}
/** 已安排页右栏显示的会话：正在创建的那条聊天优先，否则是选中的任务或运行会话。 */
export function shownSessionId(state: { creationSessionId: string | null; selected: { sessionId: string } | null }) {
  return state.creationSessionId ?? state.selected?.sessionId ?? null;
}
const serialized = (value: unknown) => JSON.stringify(value);

/** 宿主是唯一调度者；目录、单例编辑草稿和投递提示归应用实例，页面只订阅。 */
export function createAutomations(
  services: AutomationServices,
  workspace: ReactWorkspace,
  messages: ReturnType<typeof createMessages>,
  notices: NoticeController,
  notifications: Pick<ReturnType<typeof createNotifications>, "notifyAutomationCompleted">,
  send: (id: string, text: string) => Promise<boolean>,
  ensureHistory: (id: string) => Promise<boolean>,
  focusComposer: (id: string) => void = () => {},
) {
  const lifetime = createLifetime((error) =>
    logger.warn("[react:automations] cleanup failed", error),
  );
  const store = createStore(() => ({
    tasks: [] as readonly ScheduleCatalogEntry[],
    status: "loading" as "loading" | "ready" | "unavailable",
    catalogError: false,
    revealRevision: 0,
    revealSource: null as AutomationSource | null,
    /** 递增时外壳切到已安排页（不打开弹窗）。 */
    pageRevision: 0,
    filter: "all" as AutomationFilter,
    /** 侧栏分组的折叠状态：只在应用运行期间保留，重启恢复默认（已开启展开，其余折叠）。 */
    collapsed: { active: false, paused: true, inactive: true } as Record<ScheduleCatalogEntry["status"], boolean>,
    selected: null as { taskId: string; sessionId: string } | null,
    creationSessionId: null as string | null,
    search: "",
    editor: null as Editor | null,
    pending: null as Pending | null,
    deleteTarget: null as ScheduleCatalogEntry | null,
    busy: null as string | null,
    error: null as string | null,
    notices: [] as readonly {
      key: string;
      names: string[];
      status: "completed" | "failed";
    }[],
  }));
  let generation = 0,
    serial = 0,
    connected = false,
    primed = false;
  const deliveries = new Map<string, string>(),
    following = new Set<string>();
  /** 从任务页新建、还没在目录里出现任务的聊天 → 建它时用的工作建议（埋点用）。 */
  const createdHere = new Map<string, AutomationSuggestionId | undefined>();
  const t = messages.t;
  /**
   * 只有用户点选（或通知跳转、新建成功）才选中任务，从不自动选中：首次进入、删除任务、再点左侧入口，
   * 以及选中的任务被筛选、搜索或目录刷新隐藏时，右侧都回到工作建议。选中状态归应用实例，离开页面再回来仍停在原任务。
   */
  function select(entry: ScheduleCatalogEntry | null, sessionId = entry?.sessionId) {
    // 选中的任务所在分组若是收起的就展开：通知跳转、新建成功可能落到默认收起的「已暂停」「已结束」里，左侧要看得到高亮。
    store.setState(state => ({
      selected: entry && sessionId ? { taskId: entry.id, sessionId } : null,
      creationSessionId: null,
      ...(entry && state.collapsed[entry.status] ? { collapsed: { ...state.collapsed, [entry.status]: false } } : {}),
    }));
    if (sessionId) void ensureHistory(sessionId);
  }
  /** 点系统通知：到已安排页选中这次投递的任务与会话（另开聊天时是那次的运行会话），首页的当前会话不动。 */
  function focus(taskId: string, sessionId: string) {
    const entry = task(taskId);
    if (lifetime.disposed || !entry) return;
    if (!visibleTasks([entry], store.getState().filter, store.getState().search).length) store.setState({ filter: "all", search: "" });
    select(entry, sessionId);
    store.setState((state) => ({ pageRevision: state.pageRevision + 1 }));
  }
  /** 选中的任务看不到了（被筛选、搜索隐藏或已不在目录里）就回到工作建议；新建聊天停留期间不动。 */
  function reconcile() {
    const { tasks, filter, search, selected, creationSessionId } = store.getState();
    if (creationSessionId || !selected) return;
    if (!visibleTasks(tasks, filter, search).some(entry => entry.id === selected.taskId)) select(null);
  }
  const task = (id: string) =>
    store.getState().tasks.find((entry) => entry.id === id);
  const dirty = () => {
    const e = store.getState().editor;
    return !!e && serialized(e.draft) !== e.baseline;
  };
  function report(error: unknown) {
    if (lifetime.disposed) return;
    const key = scheduleErrorKey(error);
    store.setState({ error: key });
    notices.showNotice("error", t(key));
    logger.warn("[react:automations] operation failed", { error });
  }
  function followDeliveries(catalog: readonly ScheduleCatalogEntry[]) {
    const fresh = new Map<string, { sessionId: string; names: string[]; taskId: string }>();
    for (const entry of catalog) {
      const id = entry.lastDelivery?.messageId;
      if (!id || deliveries.get(entry.id) === id) continue;
      deliveries.set(entry.id, id);
      if (!primed) continue;
      const sessionId = entry.lastDelivery?.sessionId ?? entry.sessionId;
      const key = serialized([sessionId, id]),
        group = fresh.get(key) ?? { sessionId, names: [], taskId: entry.id };
      group.names.push(entry.title);
      fresh.set(key, group);
    }
    primed = true;
    for (const [key, group] of fresh) {
      if (following.has(key)) continue;
      following.add(key);
      const [, messageId] = JSON.parse(key) as [string, string];
      void services.schedules
        .deliveryOutcome(group.sessionId, messageId)
        .then((outcome) => {
          if (lifetime.disposed || outcome === "stopped") return;
          store.setState((state) => ({
            notices: [
              ...state.notices,
              { key, names: group.names, status: outcome },
            ],
          }));
          void notifications
            .notifyAutomationCompleted({
              sessionId: group.sessionId,
              name: group.names.join(t("automations.notices.nameSeparator")),
              status: outcome,
            }, () => focus(group.taskId, group.sessionId))
            .catch(() => {});
        })
        .catch((error) => {
          if (!lifetime.disposed)
            logger.warn("[react:automations] outcome unavailable", {
              key,
              error,
            });
        })
        .finally(() => following.delete(key));
    }
  }
  async function refresh() {
    const current = ++generation;
    try {
      const tasks = await services.schedules.catalog();
      if (lifetime.disposed || current !== generation) return;
      const before = store.getState();
      const previousTask = before.tasks.find(entry => entry.id === before.selected?.taskId);
      const nextTask = tasks.find(entry => entry.id === before.selected?.taskId);
      // 只跟随仍在查看的旧主会话，不切走历史运行或新建聊天；与目录一起更新，面板不会读到新绑定配旧选择。
      const selected = !before.creationSessionId && previousTask && nextTask
        && before.selected?.sessionId === previousTask.sessionId && nextTask.sessionId !== previousTask.sessionId
        ? { taskId: nextTask.id, sessionId: nextTask.sessionId } : before.selected;
      // 选中的任务换了分组（暂停、恢复，或只执行一次的跑完变成已结束）：展开它进入的分组，免得左侧这一行消失。
      // 只在状态变化这一次展开，用户之后手动收起不会被下一次刷新撑开。
      const moved = nextTask && previousTask && nextTask.status !== previousTask.status && before.collapsed[nextTask.status]
        ? { collapsed: { ...before.collapsed, [nextTask.status]: false } } : {};
      store.setState({ tasks, selected, status: "ready", catalogError: false, ...moved });
      if (selected && selected !== before.selected) void ensureHistory(selected.sessionId);
      const previous = before.editor;
      // 接替会话只改任务寻址，保留打开编辑时记录的核对基线。
      if (previous?.expected) {
        const next = task(previous.expected.id);
        if (next && next.sessionId !== previous.expected.sessionId)
          store.setState({ editor: { ...previous, expected: { ...previous.expected, sessionId: next.sessionId } } });
      }
      for (const entry of tasks) {
        if (!createdHere.has(entry.sessionId)) continue;
        const suggestionId = createdHere.get(entry.sessionId);
        createdHere.delete(entry.sessionId);
        // 任务由模型在宿主建，界面在目录里第一次看到它时才算建成；只统计任务页发起的创建（同旧版只统计表单保存）。
        // target 沿用旧取值：每次另开聊天记 new_chat，投进这条聊天记 existing_chat。
        services.tracking?.trackScheduleCreate({
          target: entry.newChatPerRun ? "new_chat" : "existing_chat",
          repeat: scheduleRepeatOf(entry),
          suggestionId,
        });
        void services.session.rename(entry.sessionId, entry.title).catch(report);
        if (store.getState().creationSessionId === entry.sessionId) {
          // 新任务可能被旧筛选隐藏；仍然停在刚创建的主会话。
          store.setState({ filter: "all", search: "" });
          select(entry);
        }
      }
      reconcile();
      followDeliveries(tasks);
    } catch (error) {
      if (lifetime.disposed || current !== generation) return;
      store.setState({
        status: store.getState().status === "ready" ? "ready" : "unavailable",
        catalogError: true,
      });
      logger.warn("[react:automations] catalog unavailable", { error });
    }
  }
  function replace(source: AutomationSource) {
    const current =
      source.mode === "edit" ? task(source.automationId) : undefined;
    if (source.mode === "edit" && !current) {
      report(new ScheduleFailure("schedule_not_found"));
      return;
    }
    const selection = workspace.store.getState().selection,
      timeZone = current
        ? scheduleTimeZoneOf(current) ?? systemTimeZone()
        : systemTimeZone();
    const suggestion =
      source.mode === "create"
        ? automationSuggestions(messages.locale()).find(
            (item) => item.id === source.suggestionId,
          )
        : undefined;
    const name =
      current?.title ??
      (suggestion ? t(`automations.suggestions.${suggestion.id}.name`) : "");
    const bound = current ? workspace.getSession(current.sessionId) : undefined;
    const draft: AutomationDraft = {
      name,
      prompt: current?.prompt ?? suggestion?.prompt ?? "",
      newChatPerRun: current?.newChatPerRun === true,
      archiveSuccessfulRuns: current?.archiveSuccessfulRuns === true,
      session: {
        projectId: bound?.projectId ?? null,
        providerName: bound?.selectedProviderName ?? selection.providerName,
        model: bound?.selectedModel ?? selection.model,
        reasoningEffort: bound?.reasoningEffort ?? workspace.store.getState().defaultEffort,
      },
      timeZone,
      schedule: current
        ? scheduleFormFromRecord(current, Date.now(), timeZone)
        : suggestion
          ? applySuggestionSchedule(
              defaultScheduleForm(Date.now(), timeZone),
              suggestion,
            )
          : defaultScheduleForm(Date.now(), timeZone),
    };
    store.setState({
      editor: {
        serial: ++serial,
        source,
        draft,
        baseline: serialized(draft),
        expected: current,
      },
      error: null,
      pending: null,
    });
  }
  function open(source: AutomationSource) {
    if (lifetime.disposed || store.getState().busy) return;
    if (serialized(store.getState().editor?.source) === serialized(source))
      return;
    if (dirty()) store.setState({ pending: { kind: "open", source } });
    else replace(source);
  }
  function close(force = false) {
    if (lifetime.disposed || (!force && store.getState().busy)) return false;
    if (!force && dirty()) {
      store.setState({ pending: { kind: "close" } });
      return false;
    }
    store.setState({
      editor: null,
      pending: null,
      error: null,
    });
    return true;
  }
  function patch(change: Partial<AutomationDraft>) {
    const editor = store.getState().editor;
    if (lifetime.disposed || !editor || store.getState().busy) return;
    store.setState({
      editor: { ...editor, draft: { ...editor.draft, ...change } },
      error: null,
    });
  }
  function validate(e: Editor): string | null {
    const d = e.draft,
      state = workspace.store.getState();
    if (e.expected && !d.name.trim()) return "automations.validation.name";
    if (e.expected && d.name.trim().length > MAX_SCHEDULE_TITLE_LENGTH) return "automations.validation.nameTooLong";
    if (!d.prompt.trim()) return "automations.validation.prompt";
    if (!e.expected && d.session.projectId && (!state.projects.some(p => p.id === d.session.projectId && !p.device) || state.blockedProjects.has(d.session.projectId)))
      return "automations.validation.projectUnavailable";
    if (!e.expected || serialized(d.session) !== serialized((JSON.parse(e.baseline) as AutomationDraft).session)) {
      if (!d.session.providerName || !d.session.model) return "automations.validation.model";
      if (!state.models.providers.find(p => p.name === d.session.providerName)?.models.some(m => m.id === d.session.model))
        return "automations.validation.modelUnavailable";
    }
    if (
      d.schedule.repeat === "hourly" &&
      (!Number.isInteger(d.schedule.minute) ||
        d.schedule.minute < 0 ||
        d.schedule.minute > 59)
    )
      return "automations.errors.invalidSchedule";
    if (
      ["daily", "weekly", "weekdays", "once"].includes(d.schedule.repeat) &&
      !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(d.schedule.time)
    )
      return "automations.errors.invalidSchedule";
    return scheduleFormProblem(d.schedule);
  }
  async function operation(
    key: string,
    run: () => Promise<void>,
    success?: string,
  ) {
    if (lifetime.disposed || store.getState().busy) return false;
    store.setState({ busy: key, error: null });
    try {
      await run();
      if (lifetime.disposed) return false;
      await refresh();
      if (lifetime.disposed) return false;
      if (success) notices.showNotice("success", t(success));
      return true;
    } catch (error) {
      report(error);
      return false;
    } finally {
      if (!lifetime.disposed) store.setState({ busy: null });
    }
  }
  function modelChoice(settings: AutomationDraft["session"]) {
    const { providerName, model, reasoningEffort } = settings;
    const spec = workspace.store.getState().models.providers.find(p => p.name === providerName)?.models.find(m => m.id === model);
    return { providerName, model, reasoningEffort: supportedEffort(spec, reasoningEffort) };
  }
  /** 手动表单的创建：在所选项目建好聊天、写入运行设置，再直接发出带确切工具参数的消息。 */
  async function startChat(settings: AutomationDraft["session"], text: string, suggestionId?: AutomationSuggestionId) {
    const sessionId = `session-${crypto.randomUUID()}`;
    const choice = modelChoice(settings);
    await services.session.create(sessionId, settings.projectId);
    if (lifetime.disposed) return;
    // 主会话的配置先落盘，首条消息才可以按同一套权限与模型执行。
    await services.session.selectModel(sessionId, choice);
    await services.session.setPermissionMode(sessionId, "autoReview");
    await services.session.setWebSearchEnabled(sessionId, true);
    await services.session.setDataSourceSelections(sessionId, []);
    if (!workspace.adoptCreatedChat({ id: sessionId, title: t("session.newChat"), projectId: settings.projectId,
      selectedProviderName: choice.providerName, selectedModel: choice.model, reasoningEffort: choice.reasoningEffort,
      permissionMode: "autoReview", webSearchEnabled: true, dataSourceSelections: [], updatedAt: Date.now() })) return;
    createdHere.set(sessionId, suggestionId);
    store.setState({ creationSessionId: sessionId });
    close(true);
    if (!await ensureHistory(sessionId) || !await send(sessionId, text)) throw new ScheduleFailure("setup_message_not_sent");
  }
  async function save() {
    const editor = store.getState().editor;
    if (!editor || lifetime.disposed || store.getState().busy) return false;
    const problem = validate(editor);
    if (problem) { store.setState({ error: problem }); return false; }
    const { draft, expected } = editor;
    const baseline = JSON.parse(editor.baseline) as AutomationDraft;
    const timing = () => scheduleTiming(draft.schedule, draft.timeZone);
    const ok = await operation("save", async () => {
      if (expected) {
        if (!task(expected.id)) throw new ScheduleFailure("schedule_not_found");
        const updated = await services.schedules.update(expected, {
          ...(draft.name.trim() === expected.title ? {} : { title: draft.name.trim() }),
          ...(draft.prompt.trim() === expected.prompt ? {} : { prompt: draft.prompt.trim() }),
          ...(serialized(draft.schedule) === serialized(baseline.schedule) ? {} : { timing: timing() }),
          newChatPerRun: draft.newChatPerRun,
          archiveSuccessfulRuns: draft.newChatPerRun && draft.archiveSuccessfulRuns,
        });
        if (serialized(draft.session) !== serialized(baseline.session)) {
          // 任务已写入；如果模型设置失败，重试时须用宿主确认的版本核对。
          const current = store.getState().editor;
          if (current?.expected && current.serial === editor.serial) {
            const { newChatPerRun: _newChat, archiveSuccessfulRuns: _archive, ...previous } = current.expected;
            store.setState({ editor: { ...current, expected: { ...previous, ...updated } } });
          }
          await services.session.selectModel(expected.sessionId, modelChoice(draft.session));
        }
      } else {
        await startChat(draft.session, automationCreatePrompt(messages.locale(), {
          prompt: draft.prompt,
          ...scheduleCreateSelector(timing()),
          new_chat_per_run: draft.newChatPerRun,
          archive_successful_runs: draft.newChatPerRun && draft.archiveSuccessfulRuns,
        }), editor.source.mode === "create" ? editor.source.suggestionId : undefined);
      }
    }, expected ? "automations.notices.saved" : undefined);
    if (ok && expected) { services.tracking?.trackScheduleUpdate(); close(true); }
    return ok;
  }
  return {
    store,
    task,
    dirty,
    refresh,
    open,
    close,
    patch,
    save,
    select,
    /** 取消选中并回到工作建议（在已安排页再点左侧入口）。 */
    showSuggestions() {
      if (!lifetime.disposed) select(null);
    },
    history: services.schedules.history,
    startGuided() {
      // 「使用 FtAi 设置」：开一份待发新对话，默认不选项目，输入框上方可以像首页新对话一样选本机项目；
      // 再点一次回到同一份草稿，改过的内容不覆盖，输入框空了才重新填入。引导提示词只填进输入框，用户改写后自己发送，
      // 第一次发送才在所选项目里建会话，之后在那里建的任务就属于该项目。
      // 右栏是这条会话的普通聊天区，与首页共用会话与草稿，发出后首页侧栏同样可见；没发就不会在首页留下空聊天。
      return operation("guided", async () => {
        const sessionId = workspace.detachedChat();
        if (!sessionId || (!workspace.drafts.get(sessionId).draft?.trim() && !workspace.updateLocal(sessionId, { draft: automationSetupPrompt(messages.locale()) })))
          throw new ScheduleFailure("setup_message_not_sent");
        createdHere.set(sessionId, undefined);
        close(true);
        store.setState({ creationSessionId: sessionId });
        await ensureHistory(sessionId);
        focusComposer(sessionId);
      });
    },
    reveal(source: AutomationSource) {
      if (!lifetime.disposed)
        store.setState((s) => ({
          revealSource: source,
          revealRevision: s.revealRevision + 1,
        }));
    },
    connect() {
      if (!connected && !lifetime.disposed) {
        connected = true;
        lifetime.add(
          services.schedules.onChanged(() => {
            void refresh();
          }),
        );
        void refresh();
      }
    },
    setFilter(filter: AutomationFilter) {
      if (!lifetime.disposed) { store.setState({ filter }); reconcile(); }
    },
    toggleGroup(group: ScheduleCatalogEntry["status"]) {
      if (!lifetime.disposed) store.setState(state => ({ collapsed: { ...state.collapsed, [group]: !state.collapsed[group] } }));
    },
    setSearch(search: string) {
      if (!lifetime.disposed) { store.setState({ search }); reconcile(); }
    },
    reload() {
      if (dirty()) store.setState({ pending: { kind: "reload" } });
      else if (store.getState().editor)
        replace(store.getState().editor!.source);
    },
    cancelDiscard() {
      store.setState({ pending: null });
    },
    confirmDiscard() {
      const p = store.getState().pending;
      if (!p || store.getState().busy) return;
      if (p.kind === "close") close(true);
      else
        replace(p.kind === "open" ? p.source : store.getState().editor!.source);
    },
    async toggle(entry: ScheduleCatalogEntry) {
      const enabled = entry.status === "paused";
      const ok = await operation(entry.id, () =>
        enabled
          ? services.schedules.resume(entry)
          : services.schedules.pause(entry),
      );
      if (ok) services.tracking?.trackScheduleToggle(enabled);
      return ok;
    },
    async runNow(entry: ScheduleCatalogEntry) {
      const ok = await operation(
        entry.id,
        () => services.schedules.trigger(entry),
        "automations.notices.runStarted",
      );
      if (ok) services.tracking?.trackScheduleRunNow();
      return ok;
    },
    requestDelete(entry: ScheduleCatalogEntry | null) {
      if (!store.getState().busy)
        store.setState({ deleteTarget: entry, error: null });
    },
    async remove() {
      const requested = store.getState().deleteTarget;
      const entry = requested ? task(requested.id) ?? requested : null;
      if (!entry) return false;
      const ok = await operation(
        entry.id,
        () => services.schedules.remove(entry),
        "automations.notices.deleted",
      );
      if (ok) services.tracking?.trackScheduleDelete();
      if (ok && !lifetime.disposed) {
        if (
          store.getState().editor?.source.mode === "edit" &&
          store.getState().editor!.expected?.id === entry.id
        )
          close(true);
        // 删除后不选中任何行，右侧回到工作建议。
        store.setState({ deleteTarget: null, selected: null, creationSessionId: null });
      }
      return ok;
    },
    consumeNotice(key: string) {
      if (!lifetime.disposed && store.getState().notices[0]?.key === key)
        store.setState((state) => ({ notices: state.notices.slice(1) }));
    },
    dispose() {
      lifetime.dispose();
      generation++;
        store.setState({
        editor: null,
        pending: null,
        deleteTarget: null,
        notices: [],
        busy: null,
      });
      deliveries.clear();
      following.clear();
      createdHere.clear();
    },
  };
}
export type ReactAutomations = ReturnType<typeof createAutomations>;
