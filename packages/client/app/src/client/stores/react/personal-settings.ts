import { createStore } from "zustand/vanilla";
import { AccountRemoteError, type AuthService, type AccountSnapshot } from "@/services/auth.service";
import {
  AutoMemoryError,
  type autoMemoryService,
} from "@/services/auto-memory.service";
import { AiQuotaError, type AiQuotaUsage } from "@/services/ai-quota-usage";
import type { fetchAiQuotaUsage, fetchCreditOverview, fetchCreditRecords } from "@/services/ai-quota.service";
import type {
  InternalSsoAdapter,
  InternalSsoStatus,
} from "@ftai/plugin-sdk-internal/app";
import type {
  networkProxyService,
  ProbeView,
} from "@/services/network-proxy.service";
import type { LoginSubjectSubscriptions } from "@/lib/login-subject";
import type { NoticeController } from "./notices";
import { logger } from "@/lib/logger";
import type { AppAccountFlow } from "./account-flow";

export interface PersonalSettingsServices {
  auth: AuthService;
  memory: Pick<typeof autoMemoryService, "isEnabled" | "setEnabled"> &
    Partial<Pick<typeof autoMemoryService, "isAutoConsolidateEnabled" | "setAutoConsolidateEnabled">>;
  quota: typeof fetchAiQuotaUsage;
  /** 使用记录按页面生命周期读取，由 `credit-records.ts` 的读取器调用，不进这里的 store。 */
  creditRecords: { page: typeof fetchCreditRecords; overview: typeof fetchCreditOverview };
  plans(signal?: AbortSignal): Promise<LoginSubjectSubscriptions>;
  /** 静态注入的可选 SSO 适配器（单测常用）；运行时优先走动态解析 `getSso`。 */
  sso?: InternalSsoAdapter;
  /** 动态读取由插件注册的可选内部 SSO 适配器；未注册时返回 null。 */
  getSso?: () => InternalSsoAdapter | null;
  probe: typeof networkProxyService.probe;
  openExternal(url: string): Promise<unknown>;
  version(): Promise<string>;
}

/** 账号操作由应用持有，换页不会重复提交；所有异步结果同时校验账号和操作代次。 */
export function createPersonalSettings(
  services: PersonalSettingsServices,
  account: () => AccountSnapshot | null,
  notices: NoticeController,
  t: (key: string, params?: Record<string, unknown>) => string,
  flow?: Pick<AppAccountFlow, "startLogin" | "logout">,
) {
  const store = createStore(() => ({
    memoryEnabled: false,
    memoryLoaded: false,
    memoryLoading: false,
    memoryUpdating: false,
    autoConsolidateEnabled: true,
    autoConsolidateLoaded: false,
    autoConsolidateLoading: false,
    autoConsolidateUpdating: false,
    busy: false,
    switchOpen: false,
    aboutOpen: false,
    version: "",
    plans: { companies: {} } as LoginSubjectSubscriptions,
    quota: null as AiQuotaUsage | null,
    quotaLoading: false,
    quotaError: null as "unauthorized" | "unavailable" | null,
    /** null 表示未查询或读取失败：数据源页据此显示「未知」，账号页与授权页按未连接呈现。 */
    sso: null as InternalSsoStatus | null,
    ssoState: "idle" as "idle" | "connecting" | "disconnecting",
    /** SSO 授权 origin 名单的本地镜像；null 同上，表示未查询或读取失败。 */
    origins: null as string[] | null,
    originsSaving: false,
    probes: {} as Record<string, ProbeView>,
    probing: new Set<string>(),
  }));
  let disposed = false,
    generation = 0,
    accountRead = 0,
    quotaRequest: AbortController | undefined,
    plansRequest: AbortController | undefined;
  const valid = (token: number) => !disposed && token === generation;
  function failure(error: unknown, key: string) {
    logger.warn("[react:personal-settings] operation failed", error);
    notices.showNotice(
      "error",
      error instanceof AutoMemoryError && error.code === "stateUnreadable"
        ? t("settings.personalization.memory.auto.stateUnreadable", {
            detail: error.detail,
          })
        : t(key),
    );
  }
  async function loadMemory() {
    if (
      disposed ||
      store.getState().memoryLoading ||
      store.getState().memoryLoaded
    )
      return;
    store.setState({ memoryLoading: true });
    try {
      const enabled = await services.memory.isEnabled();
      if (!disposed)
        store.setState({ memoryEnabled: enabled, memoryLoaded: true });
    } catch (error) {
      if (!disposed) failure(error, "settings.personalization.memory.auto.loadFailed");
    } finally {
      if (!disposed) store.setState({ memoryLoading: false });
    }
  }
  /** 读取失败后仍可切换：写入后以宿主读回的值为准，同时视为已读到。 */
  async function setMemory(enabled: boolean) {
    if (disposed || store.getState().memoryUpdating) return;
    store.setState({ memoryUpdating: true });
    try {
      await services.memory.setEnabled(enabled);
      if (disposed) return;
      const actual = await services.memory.isEnabled();
      if (!disposed) store.setState({ memoryEnabled: actual, memoryLoaded: true });
    } catch (error) {
      if (!disposed) failure(error, "settings.personalization.memory.auto.updateFailed");
    } finally {
      if (!disposed) store.setState({ memoryUpdating: false });
    }
  }
  async function loadAutoConsolidate() {
    if (
      disposed ||
      !services.memory.isAutoConsolidateEnabled ||
      store.getState().autoConsolidateLoading ||
      store.getState().autoConsolidateLoaded
    )
      return;
    store.setState({ autoConsolidateLoading: true });
    try {
      const enabled = await services.memory.isAutoConsolidateEnabled();
      if (!disposed)
        store.setState({ autoConsolidateEnabled: enabled, autoConsolidateLoaded: true });
    } catch (error) {
      if (!disposed) failure(error, "settings.personalization.memory.autoConsolidate.loadFailed");
    } finally {
      if (!disposed) store.setState({ autoConsolidateLoading: false });
    }
  }
  async function setAutoConsolidate(enabled: boolean) {
    if (
      disposed ||
      !services.memory.setAutoConsolidateEnabled ||
      !services.memory.isAutoConsolidateEnabled ||
      store.getState().autoConsolidateUpdating
    )
      return;
    store.setState({ autoConsolidateUpdating: true });
    try {
      await services.memory.setAutoConsolidateEnabled(enabled);
      if (disposed) return;
      const actual = await services.memory.isAutoConsolidateEnabled();
      if (!disposed)
        store.setState({ autoConsolidateEnabled: actual, autoConsolidateLoaded: true });
    } catch (error) {
      if (!disposed) failure(error, "settings.personalization.memory.autoConsolidate.updateFailed");
    } finally {
      if (!disposed) store.setState({ autoConsolidateUpdating: false });
    }
  }
  function cancelQuota() {
    quotaRequest?.abort();
    quotaRequest = undefined;
    if (!disposed) store.setState({ quotaLoading: false });
  }
  /**
   * 刷新时保留已有额度，只让刷新按钮转圈；读取失败才置空。
   * 换主体由 accountChanged 先清空，不会露出上一主体的额度。
   */
  async function loadQuota() {
    cancelQuota();
    store.setState({ quotaError: null });
    if (disposed || !account()?.user) return;
    const token = generation,
      request = new AbortController();
    quotaRequest = request;
    store.setState({ quotaLoading: true });
    try {
      const quota = await services.quota(request.signal);
      if (valid(token) && quotaRequest === request) store.setState({ quota });
    } catch (error) {
      if (valid(token) && !request.signal.aborted && quotaRequest === request)
        store.setState({
          quota: null,
          quotaError:
            error instanceof AiQuotaError ? error.code : "unavailable",
        });
    } finally {
      if (quotaRequest === request) {
        quotaRequest = undefined;
        if (valid(token)) store.setState({ quotaLoading: false });
      }
    }
  }
  async function loadPlans() {
    plansRequest?.abort();
    if (disposed || !account()?.user) return;
    const request = new AbortController(),
      token = generation;
    plansRequest = request;
    try {
      const plans = await services.plans(request.signal);
      if (valid(token) && !request.signal.aborted) store.setState({ plans });
    } catch (error) {
      if (!request.signal.aborted && valid(token))
        logger.info(
          "[react:personal-settings] subject plans unavailable",
          error,
        );
    }
  }
  const activeSso = () => services.getSso?.() ?? services.sso ?? null;
  const hasSso = () => activeSso() !== null;
  async function fetchOrigins(): Promise<string[] | null> {
    const sso = activeSso();
    return sso ? sso.origins() : null;
  }
  async function cancelSso() {
    const sso = activeSso();
    if (sso) await sso.cancel();
  }
  /**
   * 读 SSO 状态与授权名单。两样都只读宿主的本地元数据、不碰凭据，外部用户也读（数据源页的 SSO 源要显示
   * 真实状态）；授权、断开与改名单仍只对内部用户开放。读不到的置为 null（未知）。
   */
  async function loadAccount() {
    const token = generation,
      read = ++accountRead;
    if (disposed || !account()?.user) return;
    const sso = activeSso();
    if (!sso) {
      store.setState({ sso: null, origins: null });
      return;
    }
    const results = await Promise.allSettled([
      sso.status(),
      sso.origins(),
    ]);
    if (!valid(token) || read !== accountRead) return;
    store.setState({
      sso: results[0].status === "fulfilled" ? results[0].value : null,
      origins: results[1].status === "fulfilled" ? results[1].value : null,
    });
    if (results[0].status === "rejected")
      logger.info(
        "[react:personal-settings] SSO status unavailable",
        results[0].reason,
      );
    if (results[1].status === "rejected")
      logger.info(
        "[react:personal-settings] SSO origins unavailable",
        results[1].reason,
      );
  }
  let accountOperation: object | null = null;
  async function accountAction(
    run: () => Promise<unknown>,
    messages: { success?: string; failure?: string } = {},
    accepted?: () => boolean,
  ) {
    if (disposed || store.getState().busy) return false;
    const token = generation,
      operation = {};
    accountOperation = operation;
    store.setState({ busy: true });
    try {
      await run();
      if (
        disposed ||
        accountOperation !== operation ||
        (!valid(token) && !accepted?.())
      )
        return false;
      if (messages.success)
        notices.showNotice("success", t(messages.success));
      return true;
    } catch (error) {
      if (valid(token))
        failure(
          error,
          error instanceof AccountRemoteError && error.code === "keyringFailed"
            ? "settings.providers.auto.errors.keyringFailed"
            : (messages.failure ?? "shell.preferenceSaveFailed"),
        );
      return false;
    } finally {
      if (!disposed && accountOperation === operation) {
        accountOperation = null;
        store.setState({ busy: false });
      }
    }
  }
  /** notify 为 false 时成功不弹提示：授权内部服务页只更新状态。 */
  async function ssoAction(
    action: "connect" | "disconnect",
    { notify = true }: { notify?: boolean } = {},
  ) {
    const ssoAdapter = activeSso();
    if (
      disposed ||
      !ssoAdapter ||
      !account()?.internal ||
      store.getState().ssoState !== "idle"
    )
      return;
    const token = generation;
    ++accountRead; // 已开始的读取不能覆盖刚完成的授权或断开。
    store.setState({
      ssoState: action === "connect" ? "connecting" : "disconnecting",
    });
    try {
      const sso = await ssoAdapter[action]();
      if (valid(token)) {
        store.setState({ sso });
        if (notify) {
          const event = action === "connect" ? "connected" : "disconnected";
          notices.showNotice(
            "success",
            ssoAdapter.notice?.(event) ?? t(`settings.account.enterpriseSso.notices.${event}`),
          );
        }
      }
    } catch (error) {
      if (valid(token)) {
        logger.warn("[react:personal-settings] SSO operation failed", error);
        notices.showNotice(
          "error",
          error instanceof Error
            ? error.message
            : t("settings.account.enterpriseSso.errors.keyringFailed"),
        );
      }
    } finally {
      if (valid(token)) store.setState({ ssoState: "idle" });
    }
  }
  async function setOrigins(origins: string[]) {
    const ssoAdapter = activeSso();
    if (disposed || !ssoAdapter || !account()?.internal || store.getState().originsSaving)
      return false;
    const token = generation;
    ++accountRead;
    store.setState({ originsSaving: true });
    try {
      const actual = await ssoAdapter.setOrigins(origins);
      if (!valid(token)) return false;
      // 删除后重新添加同名 origin 也必须重新探测，不能复用旧检查结论。
      store.setState((state) => ({
        origins: actual,
        probes: Object.fromEntries(
          Object.entries(state.probes).filter(([origin]) =>
            actual.includes(origin),
          ),
        ),
      }));
      return true;
    } catch (error) {
      if (valid(token)) {
        logger.warn("[react:personal-settings] saving origins failed", error);
        notices.showNotice(
          "error",
          error instanceof Error
            ? error.message
            : t("settings.account.enterpriseSso.errors.invalidOrigin"),
        );
      }
      return false;
    } finally {
      if (valid(token)) store.setState({ originsSaving: false });
    }
  }
  async function probe(origin: string) {
    if (disposed || store.getState().probing.has(origin)) return;
    const token = generation,
      list = store.getState().origins;
    store.setState((state) => ({
      probing: new Set([...state.probing, origin]),
    }));
    try {
      const result = await services.probe(origin);
      if (valid(token) && store.getState().origins === list)
        store.setState((state) => ({
          probes: { ...state.probes, [origin]: result },
        }));
    } catch (error) {
      if (valid(token)) failure(error, "settings.network.errors.unknown");
    } finally {
      if (valid(token))
        store.setState((state) => ({
          probing: new Set(
            [...state.probing].filter((item) => item !== origin),
          ),
        }));
    }
  }
  // 版本号随应用启动预读，首次打开关于弹窗就有版本行。
  void services.version().then(
    (version) => {
      if (!disposed) store.setState({ version });
    },
    () => {
      /* 元信息读取失败仍可展示应用名称。 */
    },
  );
  return {
    store,
    services,
    loadMemory,
    setMemory,
    loadAutoConsolidate,
    setAutoConsolidate,
    loadQuota,
    cancelQuota,
    loadPlans,
    loadAccount,
    startLogin: () => flow?.startLogin() ?? Promise.resolve(),
    hasSso,
    fetchOrigins,
    cancelSso,
    ssoAction,
    setOrigins,
    probe,
    accountChanged() {
      generation++;
      accountRead++;
      cancelQuota();
      plansRequest?.abort();
      // 身份改变即清空账号派生数据，不能等新请求回来才隐藏上一主体的额度或授权信息。
      store.setState({
        busy: accountOperation !== null,
        switchOpen: false,
        plans: { companies: {} },
        quota: null,
        quotaError: null,
        sso: null,
        ssoState: "idle",
        origins: null,
        originsSaving: false,
        probes: {},
        probing: new Set(),
      });
      void loadPlans();
    },
    openSwitch() {
      if (!disposed) {
        store.setState({ switchOpen: true });
        void loadPlans();
      }
    },
    closeSwitch() {
      if (!store.getState().busy) store.setState({ switchOpen: false });
    },
    async switchSubject(companyId: string | null) {
      const userId = account()?.user?.id;
      const result = await accountAction(
        () => services.auth.switchCompany({ companyId }),
        {
          success: "switchSubject.switched",
          failure: "switchSubject.switchFailed",
        },
        () =>
          account()?.user?.id === userId &&
          (account()?.user?.activeCompanyId ?? null) === companyId,
      );
      if (!disposed) store.setState({ switchOpen: false });
      return result;
    },
    logout: () =>
      accountAction(async () => {
        try {
          await services.auth.logout();
        } finally {
          flow?.logout();
        }
      }),
    openAbout() {
      if (!disposed) store.setState({ aboutOpen: true });
    },
    closeAbout() {
      if (!disposed) store.setState({ aboutOpen: false });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      generation++;
      accountRead++;
      quotaRequest?.abort();
      plansRequest?.abort();
      if (store.getState().ssoState === "connecting")
        void cancelSso();
    },
  };
}
export type ReactPersonalSettings = ReturnType<typeof createPersonalSettings>;
