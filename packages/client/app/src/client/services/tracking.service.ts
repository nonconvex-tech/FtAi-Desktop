/**
 * 用户行为埋点上报。
 *
 * 语义为「即发即忘」：所有方法同步返回 void，请求脱离调用方的 await 链，
 * 失败一律放弃且不重试、不排队、不落盘。这是有意的取舍——埋点不得以任何
 * 方式影响业务流程，宁可丢数据也不能拖慢或打断用户操作。
 *
 * 事件经宿主插件 ftai-account 发出，登录身份、平台与应用版本由它补上（令牌不出宿主）；
 * 这里只管事件目录与属性净化。
 */
import { accountHost } from "@/services/account-host";
import { AccountRemoteError } from "@/services/auth.service";
import type { ChatRequestUsage } from "@/services/chat.service";
import {
  sanitizeProperties,
  type TrackingProperties,
} from "@/services/tracking-properties";
import { logger } from "@/lib/logger";

/**
 * 核心视图的 feature_key。后端运营指标只认固定的几个取值（`ai_chat`、`skill_hub` 进看板），其余可入库查询。
 * 能力中心按 Tab 各报一个：`plugins` 是「插件」Tab（TS 插件），`packs` 是「能力包」Tab；0.12 只有能力包，那时它叫 `plugins`。
 */
export type TrackingFeatureKey = "ai_chat" | "automations" | "plugins" | "packs" | "skill_hub" | "mcp";

/** 一条已安排任务的形态：发到哪个对话、怎么重复、是不是从推荐模板建的。 */
export interface ScheduleTrackingShape {
  target: "existing_chat" | "new_chat";
  repeat: string;
  suggestionId?: string;
}

/** 一轮对话的模型请求统计（`done` 带的）：请求数含重试，用量是最后一次成功请求的。 */
export interface ChatTurnStats {
  samplingRequestCount?: number;
  samplingRetryCount?: number;
  usage?: ChatRequestUsage;
}

export interface TrackingService {
  trackFeatureEnter(featureKey: TrackingFeatureKey): void;
  /** 进入插件注册的一级视图：与核心视图同一个事件，feature_key 为功能 id。 */
  trackFeatureViewEnter(featureId: string): void;
  /** 一轮对话完成：`model` 是这一轮用的模型 id。 */
  trackChatSuccess(model: string, turn: ChatTurnStats): void;
  trackSkillInstall(skillId: string, source: string): void;
  trackSkillToggle(skillId: string, enabled: boolean): void;
  trackPluginToggle(pluginId: string, enabled: boolean): void;
  trackMcpToggle(serverName: string, enabled: boolean): void;
  /** 建好一个托管工作树：`chat` 是发首条消息时按启动选择建的，`handoff` 是从标题栏给已有对话建的。 */
  trackWorktreeCreateSuccess(source: "chat" | "handoff"): void;
  /** 对话在本地检出与托管工作树之间交接完成。 */
  trackWorktreeHandoffSuccess(direction: "managedToLocal" | "localToManaged"): void;
  /** 「功能与插件」页启用或停用一方功能；`pluginName` 是包名。 */
  trackFeatureToggle(pluginName: string, enabled: boolean): void;
  /** 能力中心「插件」Tab 的 TS 插件：装好、启停、卸载。`source` 区分从市场装还是按包名装。 */
  trackTsPluginInstall(pluginName: string, source: "market" | "spec"): void;
  trackTsPluginToggle(pluginName: string, enabled: boolean): void;
  trackTsPluginUninstall(pluginName: string, removeData: boolean): void;
  /** 设置「数据源」安装或更新、卸载、启停数据源（或一级分类），都在宿主确认成功后报。 */
  trackDataSourceInstall(sourceId: string, action: "install" | "update"): void;
  trackDataSourceUninstall(sourceId: string): void;
  trackDataSourceToggle(sourceId: string, enabled: boolean, categoryId?: string): void;
  /** 已安排：新建、修改、暂停或恢复、立即运行、删除，都在宿主确认之后报。 */
  trackScheduleCreate(shape: ScheduleTrackingShape): void;
  trackScheduleUpdate(): void;
  trackScheduleToggle(enabled: boolean): void;
  trackScheduleRunNow(): void;
  trackScheduleDelete(): void;
  /**
   * 插件注册的功能的埋点：事件名为 `<功能 id>.<name>`，由功能自己定义，
   * 核心不登记具体功能的事件，插件移除后这里不留残余。属性里统一带上 feature_key（功能 id），不可覆盖。
   */
  trackFeatureEvent(featureId: string, name: string, properties?: TrackingProperties): void;
}

const EVENT_FEATURE_ENTER = "feature.enter";
// 桌面端对话走本地 agent 运行时，与 Web 端经 /api/v1/completion 的对话是两回事，
// 因此独立命名而非复用 ai.chat.success，避免两类对话在分析时被合并。
const EVENT_CHAT_SUCCESS = "desktop.chat.success";
const EVENT_SKILL_INSTALL = "skill.install.copy";
const EVENT_SKILL_TOGGLE = "skill.enable.toggle";
const EVENT_PLUGIN_TOGGLE = "plugin.enable.toggle";
const EVENT_MCP_TOGGLE = "mcp.enable.toggle";
const EVENT_WORKTREE_CREATE_SUCCESS = "worktree.create.success";
const EVENT_WORKTREE_HANDOFF_SUCCESS = "worktree.handoff.success";
const EVENT_FEATURE_TOGGLE = "feature.enable.toggle";
const EVENT_TS_PLUGIN_INSTALL = "ts_plugin.install.success";
const EVENT_TS_PLUGIN_TOGGLE = "ts_plugin.enable.toggle";
const EVENT_TS_PLUGIN_UNINSTALL = "ts_plugin.uninstall.success";
const EVENT_DATA_SOURCE_INSTALL = "data_source.install.success";
const EVENT_DATA_SOURCE_UNINSTALL = "data_source.uninstall.success";
const EVENT_DATA_SOURCE_TOGGLE = "data_source.enable.toggle";
const EVENT_SCHEDULE_CREATE = "schedule.create.success";
const EVENT_SCHEDULE_UPDATE = "schedule.update.success";
const EVENT_SCHEDULE_TOGGLE = "schedule.enable.toggle";
const EVENT_SCHEDULE_RUN_NOW = "schedule.run_now";
const EVENT_SCHEDULE_DELETE = "schedule.delete.success";

/**
 * 发出一条埋点事件。
 *
 * 开发构建不发（避免污染正式统计）、属性不合规不发，拦下时只记 debug 日志；
 * 未登录时由宿主丢弃（事件无法归属，后端也会 401）。
 */
function sendEvent(event: string, properties: TrackingProperties): void {
  const sanitized = sanitizeProperties(properties);
  if (!sanitized) {
    logger.debug("[tracking] 事件属性不合规，已丢弃", { event });
    return;
  }

  // Vite 会在生产构建中静态消除该分支，因此生产包内不存在跳过上报的代码路径。
  // 开发期回显完整载荷，便于直接核对事件名与属性是否符合预期。
  if (import.meta.env.DEV) {
    logger.debug(`[tracking] 开发构建不上报：${event}`, sanitized);
    return;
  }

  // 不 await：宿主立即返回，请求的成败也不回到业务流程。
  void accountHost.track(event, sanitized).catch((error: unknown) => {
    if (error instanceof AccountRemoteError) logger.debug("[tracking] 宿主未受理", { event, code: error.code });
    else logger.debug("[tracking] 交给宿主失败", { event });
  });
}

/** 自动化（定时任务）事件统一归在这个功能下，看板按 feature_key 统计。 */
function sendScheduleEvent(event: string, properties: TrackingProperties = {}): void {
  sendEvent(event, { feature_key: "automations", ...properties });
}

/**
 * 埋点事件目录。调用方只传业务参数，事件名与属性形状在此集中定义，
 * 避免在调用处即兴拼装导致事件名漂移。
 */
export const trackingService: TrackingService = {
  trackFeatureEnter(featureKey) {
    sendEvent(EVENT_FEATURE_ENTER, { feature_key: featureKey });
  },

  trackFeatureViewEnter(featureId) {
    sendEvent(EVENT_FEATURE_ENTER, { feature_key: featureId });
  },

  // 用量与缓存率取这一轮最后一次成功请求（同旧版，不是整轮合计）；成功请求数是落盘的回复数，失败请求数是重试次数。
  trackChatSuccess(model, turn) {
    const usage = turn.usage;
    const retries = turn.samplingRetryCount ?? 0;
    const requests = turn.samplingRequestCount ?? retries + 1;
    sendEvent(EVENT_CHAT_SUCCESS, {
      feature_key: "ai_chat",
      model,
      total_tokens: usage?.totalTokens,
      input_tokens: usage?.inputTokens,
      cached_input_tokens: usage?.cachedInputTokens,
      cache_rate: usage && usage.inputTokens > 0 ? Math.round((usage.cachedInputTokens / usage.inputTokens) * 10000) / 10000 : 0,
      success_request_count: Math.max(0, requests - retries),
      failed_request_count: retries,
    });
  },

  trackSkillInstall(skillId, source) {
    sendEvent(EVENT_SKILL_INSTALL, { feature_key: "skill_hub", skill_id: skillId, source });
  },

  trackSkillToggle(skillId, enabled) {
    sendEvent(EVENT_SKILL_TOGGLE, { skill_id: skillId, enabled });
  },

  trackPluginToggle(pluginId, enabled) {
    sendEvent(EVENT_PLUGIN_TOGGLE, { plugin_id: pluginId, enabled });
  },

  trackMcpToggle(serverName, enabled) {
    sendEvent(EVENT_MCP_TOGGLE, { server_name: serverName, enabled });
  },


  trackWorktreeCreateSuccess(source) {
    sendEvent(EVENT_WORKTREE_CREATE_SUCCESS, { source });
  },

  trackWorktreeHandoffSuccess(direction) {
    sendEvent(EVENT_WORKTREE_HANDOFF_SUCCESS, { direction });
  },

  trackFeatureToggle(pluginName, enabled) {
    sendEvent(EVENT_FEATURE_TOGGLE, { plugin_name: pluginName, enabled });
  },

  trackTsPluginInstall(pluginName, source) {
    sendEvent(EVENT_TS_PLUGIN_INSTALL, { feature_key: "plugins", plugin_name: pluginName, source });
  },

  trackTsPluginToggle(pluginName, enabled) {
    sendEvent(EVENT_TS_PLUGIN_TOGGLE, { plugin_name: pluginName, enabled });
  },

  trackTsPluginUninstall(pluginName, removeData) {
    sendEvent(EVENT_TS_PLUGIN_UNINSTALL, { plugin_name: pluginName, remove_data: removeData });
  },

  trackDataSourceInstall(sourceId, action) {
    sendEvent(EVENT_DATA_SOURCE_INSTALL, { source_id: sourceId, action });
  },

  trackDataSourceUninstall(sourceId) {
    sendEvent(EVENT_DATA_SOURCE_UNINSTALL, { source_id: sourceId });
  },

  trackDataSourceToggle(sourceId, enabled, categoryId) {
    sendEvent(EVENT_DATA_SOURCE_TOGGLE, {
      source_id: sourceId,
      enabled,
      scope: categoryId ? "category" : "source",
      category_id: categoryId,
    });
  },

  trackScheduleCreate({ target, repeat, suggestionId }) {
    sendScheduleEvent(EVENT_SCHEDULE_CREATE, { target, repeat, suggestion_id: suggestionId });
  },

  trackScheduleUpdate() {
    sendScheduleEvent(EVENT_SCHEDULE_UPDATE);
  },

  trackScheduleToggle(enabled) {
    sendScheduleEvent(EVENT_SCHEDULE_TOGGLE, { enabled });
  },

  trackScheduleRunNow() {
    sendScheduleEvent(EVENT_SCHEDULE_RUN_NOW);
  },

  trackScheduleDelete() {
    sendScheduleEvent(EVENT_SCHEDULE_DELETE);
  },

  trackFeatureEvent(featureId, name, properties = {}) {
    sendEvent(`${featureId}.${name}`, { ...properties, feature_key: featureId });
  },
};
