import { isModelAvailable, supportedEffort } from "@/lib/model-selection";
import { onRemoteDevice } from "@/lib/session-location";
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
  scheduleFrequencyLabel,
  systemTimeZone,
  MAX_SCHEDULE_TITLE_LENGTH,
  type ScheduleForm,
} from "@/lib/schedule-timing";
import { automationCreateMessage } from "@/prompts/automation-create";
import { automationSetupPrompt } from "@/prompts/automation-setup";
import {
  automationSuggestions,
  applySuggestionSchedule,
  type AutomationSuggestionId,
} from "@/prompts/automation-suggestions";
import type { ScheduleSuggestion } from "@/types/host/schedule";
import type {
  scheduleService,
  ScheduleCatalogEntry,
} from "@/services/schedule.service";
import type { SessionService } from "@/services/session.service";
import type { TrackingService } from "@/services/tracking.service";
import type { ReactWorkspace } from "./workspace";
import { createScheduleSuggestions, type ScheduleSuggestionServices } from "./schedule-suggestions";
import type { createNotifications } from "./notifications";
import type { createMessages } from "@/i18n/react";
import type { NoticeController } from "./notices";
import type { ActiveChatReasoningEffort, Session } from "@/types";
import type { ProviderEntry } from "@/types/provider";

export type AutomationSource =
  /** 新建；从默认推荐或个性化推荐点进来时预填。 */
  | { mode: "create"; suggestionId?: AutomationSuggestionId; suggestion?: ScheduleSuggestion }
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
  /** 打开编辑器时的草稿快照；草稿不可变更新，故可直接保留引用比较。 */
  baseline: AutomationDraft;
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
  > & Partial<Pick<SessionService, "archive">>;
  /** 新建、修改、暂停或恢复、立即运行、删除的埋点；没给时不上报。 */
  tracking?: Pick<
    TrackingService,
    | "trackScheduleCreate"
    | "trackScheduleUpdate"
    | "trackScheduleToggle"
    | "trackScheduleRunNow"
    | "trackScheduleDelete"
  >;
  /** 个性化推荐；没给时只有默认推荐。 */
  suggestions?: ScheduleSuggestionServices;
}
type Pending =
  | { kind: "open"; source: AutomationSource }
  | { kind: "close" }
  | { kind: "reload" };
export type AutomationFilter = "all" | ScheduleCatalogEntry["status"];
/** 列表的先后：已开启、已暂停、已完成。 */
const STATUS_ORDER = ["active", "paused", "inactive"] as const satisfies readonly ScheduleCatalogEntry["status"][];
const byStatus = (a: ScheduleCatalogEntry, b: ScheduleCatalogEntry) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status);
const lastRun = (task: ScheduleCatalogEntry) => Date.parse(task.lastDelivery?.deliveredAt ?? "") || 0;
export const AUTOMATION_SORTS = ["default", "nextRun", "recentRun", "name"] as const;
export type AutomationSort = typeof AUTOMATION_SORTS[number];
const COMPARE: Record<AutomationSort, (a: ScheduleCatalogEntry, b: ScheduleCatalogEntry) => number> = {
  default: byStatus,
  // 暂停和已完成的没有下次运行，排在后面。
  nextRun: (a, b) => byStatus(a, b) || (a.status === "active" ? Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt) : 0),
  recentRun: (a, b) => lastRun(b) - lastRun(a),
  name: (a, b) => a.title.localeCompare(b.title),
};
/** 筛选、搜索后按所选方式排好；比不出先后的保持目录顺序。 */
export function visibleTasks(tasks: readonly ScheduleCatalogEntry[], filter: AutomationFilter, search: string, sort: AutomationSort = "default") {
  const query = search.trim().toLocaleLowerCase();
  return tasks.filter(task => (filter === "all" || task.status === filter)
    && (!query || task.title.toLocaleLowerCase().includes(query) || task.prompt.toLocaleLowerCase().includes(query)))
    .sort(COMPARE[sort]);
}
/** 已安排页右栏显示的会话：正在创建的那条聊天优先，否则是选中的任务或运行会话。 */
export function shownSessionId(state: { creationSessionId: string | null; selected: { sessionId: string } | null }) {
  return state.creationSessionId ?? state.selected?.sessionId ?? null;
}
const serialized = (value: unknown) => JSON.stringify(value);
const deliveryKey = (sessionId: string, messageId: string) => serialized([sessionId, messageId]);
/** 没起名时的占位任务名：说明的首行，超过 30 个字符截断。 */
const PLACEHOLDER_TITLE_LENGTH = 30;
export function placeholderTitle(prompt: string): string {
  const line = [...prompt.trim().split("\n")[0].trim()];
  return line.length > PLACEHOLDER_TITLE_LENGTH ? `${line.slice(0, PLACEHOLDER_TITLE_LENGTH).join("")}…` : line.join("");
}

/**
 * 判断任务的模型在当前账号下是否不可用：
 * 仅在工作区与模型目录就绪后、且会话为本机未归档会话并绑定了具体模型时检查，避免冷启动阶段误报红点。
 */
export function isTaskModelUnavailable(
  session: Pick<Session, "archived" | "device" | "selectedProviderName" | "selectedModel"> | undefined,
  providers: readonly ProviderEntry[],
  ready: boolean,
): boolean {
  if (!ready || !session || session.archived || onRemoteDevice(session)) return false;
  if (!session.selectedProviderName || !session.selectedModel) return false;
  return !isModelAvailable(providers.filter(provider => !provider.subscription), session.selectedProviderName, session.selectedModel);
}

/** 是否存在至少一个处于开启状态（active）且模型不可用的定时任务，用于侧边栏「已安排」图标的克制红点。 */
export function hasUnavailableActiveTask(
  tasks: readonly ScheduleCatalogEntry[],
  sessions: ReadonlyMap<string, Session>,
  providers: readonly ProviderEntry[],
  ready: boolean,
): boolean {
  if (!ready) return false;
  return tasks.some(
    (task) => task.status === "active" && isTaskModelUnavailable(sessions.get(task.sessionId), providers, ready),
  );
}

/**
 * 多个非「每次运行另开新聊天」的任务可能共享同一会话。返回应该承接共享会话状态标（运行中/出错/未读等）的任务 id 集合：
 * - 单任务独占会话：直接承接，新建确认或手动触发都能正常显示；
 * - 多任务共享会话：优先归属给当前在途投递（`activeDeliveries`）命中的任务，其次归属给该会话最近一次投递（含同批共用
 *   同一 `messageId` 的任务），避免点其中一个立即运行时所有共享会话的任务全部一起转圈。
 */
export function sharedSessionStatusOwners(
  tasks: readonly ScheduleCatalogEntry[],
  activeDeliveries: readonly string[],
): Set<string> {
  const bySession = new Map<string, ScheduleCatalogEntry[]>();
  for (const task of tasks) {
    if (task.newChatPerRun) continue;
    const list = bySession.get(task.sessionId);
    if (list) list.push(task);
    else bySession.set(task.sessionId, [task]);
  }
  const activeSet = new Set(activeDeliveries);
  const owners = new Set<string>();
  for (const [sessionId, group] of bySession) {
    if (group.length === 1) {
      owners.add(group[0].id);
      continue;
    }
    const inFlight = group.filter(
      (entry) =>
        entry.lastDelivery &&
        activeSet.has(deliveryKey(entry.lastDelivery.sessionId ?? sessionId, entry.lastDelivery.messageId)),
    );
    if (inFlight.length > 0) {
      for (const entry of inFlight) owners.add(entry.id);
      continue;
    }
    let latestAt = -Infinity;
    let latestMessageId: string | undefined;
    for (const entry of group) {
      if (!entry.lastDelivery) continue;
      const at = Date.parse(entry.lastDelivery.deliveredAt);
      if (at > latestAt) {
        latestAt = at;
        latestMessageId = entry.lastDelivery.messageId;
      }
    }
    if (latestMessageId !== undefined) {
      for (const entry of group) {
        if (
          entry.lastDelivery &&
          (entry.lastDelivery.messageId === latestMessageId ||
            Date.parse(entry.lastDelivery.deliveredAt) === latestAt)
        ) {
          owners.add(entry.id);
        }
      }
    }
  }
  return owners;
}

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
  locate: (sessionId: string, deliveryId: string) => void = () => {},
  account: () => string | null = () => null,
) {
  const lifetime = createLifetime((error) =>
    logger.warn("[react:automations] cleanup failed", error),
  );
  const store = createStore(() => ({
    tasks: [] as readonly ScheduleCatalogEntry[],
    status: "loading" as "loading" | "ready" | "unavailable",
    catalogError: false,
    filter: "all" as AutomationFilter,
    sort: "default" as AutomationSort,
    /** `messageId` 是选中的那次投递；没指定哪一次时没有。 */
    selected: null as { taskId: string; sessionId: string; messageId?: string } | null,
    creationSessionId: null as string | null,
    search: "",
    /** 选中任务后左侧列表的宽度，只在应用运行期间保留。 */
    listWidth: 320,
    editor: null as Editor | null,
    pending: null as Pending | null,
    deleteTarget: null as ScheduleCatalogEntry | null,
    /** 进行中的全局操作（保存、引导新建）：期间整页不可操作。 */
    busy: null as string | null,
    /** 进行中的单个任务操作（暂停/继续、立即运行、删除）：只禁用这些任务自己的行，其他任务照常可操作。 */
    busyTasks: [] as readonly string[],
    /** 正在等待本轮结局的投递键（`JSON.stringify([sessionId, messageId])`），用于共享会话精准归属运行态。 */
    activeDeliveries: [] as readonly string[],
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
  /** 从任务页新建、还没在目录里出现任务的聊天 → 建它时用的推荐（埋点用，个性化的不记标题与内容）。 */
  const createdHere = new Map<string, AutomationSuggestionId | "personalized" | undefined>();
  /** 这里新建、没起名的任务所在的会话：名字由宿主跟随会话标题，不能把会话改成占位名（改名会定住标题）。 */
  const untitled = new Set<string>();
  const t = messages.t;
  const suggestions = services.suggestions && createScheduleSuggestions(services.suggestions, workspace, account, t, messages.locale);
  /** 去已安排页并做页内的改动。外壳接上后两者是同一次导航（attachOpener）；没有外壳时只做页内的改动。 */
  const insideOnly = (inside: () => void) => inside();
  let openPage = insideOnly;
  /** 点过「立即运行」、还没在目录里看到新一次投递的任务。 */
  let runRequested: string | null = null;
  /** 点开任务看哪个会话：每次开新聊天的看最近一次运行，还没运行过或那条聊天已删除时看主会话。 */
  function defaultSession(entry: ScheduleCatalogEntry) {
    const run = entry.newChatPerRun ? entry.lastDelivery?.sessionId : undefined;
    return run && workspace.getSession(run) ? run : entry.sessionId;
  }
  /**
   * 只有用户点选（或通知跳转、新建成功）才选中任务，从不自动选中：首次进入、删除任务、再点左侧入口都回到全宽列表。
   * 选中状态归应用实例，离开页面再回来仍停在原任务。给出 `messageId` 时滚到主会话里的那次投递。
   */
  function select(entry: ScheduleCatalogEntry | null, sessionId = entry ? defaultSession(entry) : undefined, messageId?: string) {
    runRequested = null;
    store.setState({
      selected: entry && sessionId ? { taskId: entry.id, sessionId, ...(messageId === undefined ? {} : { messageId }) } : null,
      creationSessionId: null,
    });
    if (!sessionId) return;
    if (messageId !== undefined && sessionId === entry?.sessionId) locate(sessionId, messageId);
    void ensureHistory(sessionId);
  }
  /** 点系统通知：到已安排页选中这次投递的任务与会话（另开聊天时是那次的运行会话），首页的当前会话不动。 */
  function focus(taskId: string, sessionId: string, messageId: string) {
    const entry = task(taskId);
    if (lifetime.disposed || !entry) return;
    if (!visibleTasks([entry], store.getState().filter, store.getState().search).length) store.setState({ filter: "all", search: "" });
    openPage(() => select(entry, sessionId, messageId));
  }
  // 正在看的运行聊天被永久删除时按重新点开这个任务处理；这里新建的聊天被删除时回到全宽列表。
  lifetime.add(workspace.onSessionsRemoved((ids) => {
    const { selected, creationSessionId } = store.getState();
    if (creationSessionId) { if (ids.includes(creationSessionId)) select(null); }
    else if (selected && ids.includes(selected.sessionId)) select(task(selected.taskId) ?? null);
  }));
  const task = (id: string) =>
    store.getState().tasks.find((entry) => entry.id === id);
  const dirty = () => {
    const e = store.getState().editor;
    return !!e && serialized(e.draft) !== serialized(e.baseline);
  };
  function report(error: unknown) {
    if (lifetime.disposed) return;
    const key = scheduleErrorKey(error);
    store.setState({ error: key });
    notices.showNotice("error", t(key));
    logger.warn("[react:automations] operation failed", { error });
  }
  function followDeliveries(catalog: readonly ScheduleCatalogEntry[]) {
    const fresh = new Map<string, { sessionId: string; messageId: string; names: string[]; taskId: string }>();
    for (const entry of catalog) {
      const id = entry.lastDelivery?.messageId;
      if (!id || deliveries.get(entry.id) === id) continue;
      deliveries.set(entry.id, id);
      if (!primed) continue;
      const sessionId = entry.lastDelivery?.sessionId ?? entry.sessionId;
      const key = deliveryKey(sessionId, id),
        group = fresh.get(key) ?? { sessionId, messageId: id, names: [], taskId: entry.id };
      group.names.push(entry.title);
      fresh.set(key, group);
    }
    primed = true;
    for (const [key, group] of fresh) {
      if (following.has(key)) continue;
      following.add(key);
      store.setState({ activeDeliveries: [...following] });
      void services.schedules
        .deliveryOutcome(group.sessionId, group.messageId)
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
            }, () => focus(group.taskId, group.sessionId, group.messageId))
            .catch(() => {});
        })
        .catch((error) => {
          if (!lifetime.disposed)
            logger.warn("[react:automations] outcome unavailable", {
              key,
              error,
            });
        })
        .finally(() => {
          following.delete(key);
          if (!lifetime.disposed) store.setState({ activeDeliveries: [...following] });
        });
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
      store.setState({ tasks, selected, status: "ready", catalogError: false });
      if (selected && selected !== before.selected) void ensureHistory(selected.sessionId);
      // 宿主不返回这次运行的 id，操作结束时的目录也可能还是旧的：等目录里出现新的一次投递再切过去。
      const started = nextTask?.lastDelivery;
      if (started && nextTask.id === runRequested && started.messageId !== previousTask?.lastDelivery?.messageId)
        select(nextTask, started.sessionId ?? nextTask.sessionId, started.messageId);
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
        // 手动表单由界面直接建、引导新建由模型建，都在目录里第一次看到时才算建成；只统计任务页发起的创建（同旧版只统计表单保存）。
        // target 沿用旧取值：每次另开聊天记 new_chat，投进这条聊天记 existing_chat。
        services.tracking?.trackScheduleCreate({
          target: entry.newChatPerRun ? "new_chat" : "existing_chat",
          repeat: scheduleRepeatOf(entry),
          suggestionId,
        });
        if (!untitled.delete(entry.sessionId))
          void services.session.rename(entry.sessionId, entry.title).catch(report);
        if (store.getState().creationSessionId === entry.sessionId) {
          // 新任务可能被旧筛选隐藏；仍然停在刚创建的主会话。
          store.setState({ filter: "all", search: "" });
          select(entry);
        }
      }
      if (before.selected && !nextTask && !store.getState().creationSessionId) select(null);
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
    const personal = source.mode === "create" ? source.suggestion : undefined;
    // 推荐只带项目名；对不上本机项目时留空，由用户选。
    const personalProject = personal?.project && workspace.store.getState().projects.find((project) => !project.device && project.name === personal.project)?.id;
    const preset =
      source.mode === "create"
        ? automationSuggestions(messages.locale()).find(
            (item) => item.id === source.suggestionId,
          )
        : undefined;
    const suggestion = personal
      ? { name: personal.title, prompt: personal.content, schedule: personal.schedule }
      : preset && { name: t(`automations.suggestions.${preset.id}.name`), prompt: preset.prompt, schedule: preset.schedule };
    const name = current?.title ?? suggestion?.name ?? "";
    const bound = current ? workspace.getSession(current.sessionId) : undefined;
    // 只在会话从未选择模型时采用非订阅默认值；旧记录的两项必须成对使用，不从另一条路由拼接。
    const choice = bound && (bound.selectedProviderName !== undefined || bound.selectedModel !== undefined)
      ? { providerName: bound.selectedProviderName ?? "", model: bound.selectedModel ?? "" } : selection;
    const draft: AutomationDraft = {
      name,
      prompt: current?.prompt ?? suggestion?.prompt ?? "",
      newChatPerRun: current?.newChatPerRun === true,
      archiveSuccessfulRuns: current?.archiveSuccessfulRuns === true,
      session: {
        projectId: bound?.projectId ?? (personalProject || null),
        ...choice,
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
        baseline: draft,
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
    if (d.name.trim().length > MAX_SCHEDULE_TITLE_LENGTH) return "automations.validation.nameTooLong";
    if (!d.prompt.trim()) return "automations.validation.prompt";
    if (!e.expected && d.session.projectId && (!state.projects.some(p => p.id === d.session.projectId && !p.device) || state.blockedProjects.has(d.session.projectId)))
      return "automations.validation.projectUnavailable";
    if (state.models.providers.some(p => p.subscription && p.name === d.session.providerName)) return "automations.validation.modelUnavailable";
    if (!e.expected || serialized(d.session) !== serialized(e.baseline.session)) {
      if (!d.session.providerName || !d.session.model) return "automations.validation.model";
      if (!state.models.providers.find(p => !p.subscription && p.name === d.session.providerName)?.models.some(m => m.id === d.session.model))
        return "automations.validation.modelUnavailable";
    }
    return scheduleFormProblem(d.schedule);
  }
  /**
   * 一次操作：`taskId` 给了是只锁这个任务的操作，与其他任务的操作可以并行；没给是全局操作（保存、引导新建），
   * 进行中不接任何新操作；同一任务的操作进行中不再接第二个。
   */
  async function operation(
    scope: string | { taskId: string },
    run: () => Promise<void>,
    success?: string,
  ) {
    const taskId = typeof scope === "object" ? scope.taskId : undefined;
    const state = store.getState();
    if (lifetime.disposed || state.busy) return false;
    if (taskId) {
      if (state.busyTasks.includes(taskId)) return false;
      store.setState({ busyTasks: [...state.busyTasks, taskId], error: null });
    } else store.setState({ busy: scope as string, error: null });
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
      if (!lifetime.disposed) store.setState(taskId
        ? s => ({ busyTasks: s.busyTasks.filter(id => id !== taskId) })
        : { busy: null });
    }
  }
  function taskModelBlocked(entry: ScheduleCatalogEntry) {
    const state = workspace.store.getState();
    if (!isTaskModelUnavailable(state.sessions.get(entry.sessionId), state.models.providers, state.ready)) return false;
    store.setState({ error: "automations.errors.modelUnavailable" });
    return true;
  }
  function modelChoice(settings: AutomationDraft["session"]) {
    const { providerName, model, reasoningEffort } = settings;
    const spec = workspace.store.getState().models.providers.find(p => p.name === providerName)?.models.find(m => m.id === model);
    return { providerName, model, reasoningEffort: supportedEffort(spec, reasoningEffort) };
  }
  /**
   * 手动表单的创建：在所选项目建好聊天、写入运行设置，由界面直接建任务（输入不对时在这里报错，不打开聊天），
   * 再发一条用户口吻的确认消息。没起名时先用说明的首行占位，宿主在会话第一次由模型起好标题时改用那个标题。
   */
  async function startChat(draft: AutomationDraft, { suggestionId, suggestion }: Extract<AutomationSource, { mode: "create" }>) {
    const sessionId = `session-${crypto.randomUUID()}`;
    const settings = draft.session;
    const choice = modelChoice(settings);
    await services.session.create(sessionId, settings.projectId);
    if (lifetime.disposed) return;
    const name = draft.name.trim(), prompt = draft.prompt.trim();
    const newChatPerRun = draft.newChatPerRun, archiveSuccessfulRuns = newChatPerRun && draft.archiveSuccessfulRuns;
    let record;
    try {
      // 主会话的配置先落盘，首条消息才可以按同一套权限与模型执行。
      await services.session.selectModel(sessionId, choice);
      await services.session.setPermissionMode(sessionId, "autoReview");
      await services.session.setWebSearchEnabled(sessionId, true);
      await services.session.setDataSourceSelections(sessionId, []);
      // 建任务前先登记：目录刷新可能在 create 返回前就带上新任务，晚登记会漏掉统计与改名。
      if (!name) untitled.add(sessionId);
      createdHere.set(sessionId, suggestion ? "personalized" : suggestionId);
      record = await services.schedules.create(sessionId, {
        title: name || placeholderTitle(prompt),
        prompt,
        ...scheduleCreateSelector(scheduleTiming(draft.schedule, draft.timeZone)),
        new_chat_per_run: newChatPerRun,
        archive_successful_runs: archiveSuccessfulRuns,
      }, { titleFromChat: !name });
    } catch (error) {
      // 配置或建任务校验失败时撤掉登记并归档刚建的空会话，避免重试反复产生孤儿空聊天。
      untitled.delete(sessionId);
      createdHere.delete(sessionId);
      void services.session.archive?.(sessionId).catch(() => {});
      throw error;
    }
    if (suggestion) suggestions?.remove(suggestion);
    if (lifetime.disposed) return;
    if (!workspace.adoptCreatedChat({ id: sessionId, title: t("session.newChat"), projectId: settings.projectId,
      selectedProviderName: choice.providerName, selectedModel: choice.model, reasoningEffort: choice.reasoningEffort,
      permissionMode: "autoReview", webSearchEnabled: true, dataSourceSelections: [], updatedAt: Date.now() })) return;
    store.setState({ creationSessionId: sessionId });
    close(true);
    const text = automationCreateMessage(messages.locale(), {
      prompt,
      // 列表上只写「自定义」，这里要让模型知道具体时间。
      frequency: record.kind === "cron" ? `Cron ${record.expression}` : scheduleFrequencyLabel(record, messages.locale(), t, systemTimeZone()),
      newChatPerRun,
      archiveSuccessfulRuns,
    });
    // 任务已建好、聊天已打开，确认消息只是让模型回一句；发不出去不报失败，免得用户以为没建成再建一个。
    if (!await ensureHistory(sessionId) || !await send(sessionId, text))
      logger.warn("[react:automations] create confirmation not sent", { sessionId });
  }
  async function save() {
    const editor = store.getState().editor;
    // 同一任务的暂停、立即运行、删除进行中不接保存（按钮已置灰，这里兜住快捷键提交）
    if (!editor || lifetime.disposed || store.getState().busy
      || (editor.expected && store.getState().busyTasks.includes(editor.expected.id))) return false;
    const problem = validate(editor);
    if (problem) { store.setState({ error: problem }); return false; }
    const { draft, expected } = editor;
    const { baseline } = editor;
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
      } else if (editor.source.mode === "create") {
        await startChat(draft, editor.source);
      }
    }, expected ? "automations.notices.saved" : undefined);
    if (ok && expected) { services.tracking?.trackScheduleUpdate(); close(true); }
    return ok;
  }
  return {
    store,
    suggestions,
    task,
    dirty,
    refresh,
    open,
    close,
    patch,
    save,
    select,
    /** 会话被接替（编辑重发）：正在看旧会话时跟到新会话。 */
    follow(oldId: string, newId: string) {
      const { selected } = store.getState();
      if (selected?.sessionId === oldId) store.setState({ selected: { taskId: selected.taskId, sessionId: newId } });
    },
    /** 取消选中，回到全宽列表（在定时任务页再点左侧入口）。 */
    showList() {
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
    /** 从别的页面打开任务弹窗：先去已安排页。 */
    reveal(source: AutomationSource) {
      if (!lifetime.disposed) openPage(() => open(source));
    },
    attachOpener(opener: typeof openPage) {
      openPage = opener;
      return () => { if (openPage === opener) openPage = insideOnly; };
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
      if (!lifetime.disposed) store.setState({ filter });
    },
    setSort(sort: AutomationSort) { store.setState({ sort }); },
    setListWidth(listWidth: number) { store.setState({ listWidth }); },
    setSearch(search: string) {
      if (!lifetime.disposed) store.setState({ search });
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
      if (enabled && taskModelBlocked(entry)) return false;
      const ok = await operation({ taskId: entry.id }, () =>
        enabled
          ? services.schedules.resume(entry)
          : services.schedules.pause(entry),
      );
      if (ok) services.tracking?.trackScheduleToggle(enabled);
      return ok;
    },
    async runNow(entry: ScheduleCatalogEntry) {
      if (taskModelBlocked(entry)) return false;
      runRequested = entry.id;
      const ok = await operation(
        { taskId: entry.id },
        () => services.schedules.trigger(entry),
        "automations.notices.runStarted",
      );
      if (ok) services.tracking?.trackScheduleRunNow();
      else runRequested = null;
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
        { taskId: entry.id },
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
        // 删除后不选中任何行，回到全宽列表。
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
        busyTasks: [],
        activeDeliveries: [],
      });
      deliveries.clear();
      following.clear();
      createdHere.clear();
      untitled.clear();
    },
  };
}
export type ReactAutomations = ReturnType<typeof createAutomations>;
