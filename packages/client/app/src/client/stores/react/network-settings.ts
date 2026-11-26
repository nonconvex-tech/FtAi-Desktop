import { createStore } from "zustand/vanilla";
import {
  localizeNetworkProxyError,
  type networkProxyService,
  type ProxyConfigView,
  type ProxyConfigInput,
  type ProxyMode,
  type ProbeView,
} from "@/services/network-proxy.service";
import type { settingsPreferencesService } from "@/services/settings-preferences.service";
import {
  buildFetchProxySubmission,
  type FetchProxyFormState,
} from "@/stores/network-proxy-submission";
import type { NoticeController } from "./notices";
import { logger } from "@/lib/logger";
import { getInternalNetworkTestUrl } from "@/lib/internal-sso-registry";

export function createNetworkSettings(
  services: {
    network: typeof networkProxyService;
    preferences: typeof settingsPreferencesService;
  },
  notices: NoticeController,
  t: (key: string, params?: Record<string, unknown>) => string,
) {
  const store = createStore(() => ({
    form: {
      mode: "system",
      url: "",
      username: "",
      password: "",
      noProxy: "",
    } as FetchProxyFormState,
    applied: null as ProxyConfigView | null,
    loading: false,
    loadFailed: false,
    saving: false,
    testUrl: "",
    testing: false,
    result: null as ProbeView | null,
    duration: null as number | null,
  }));
  let disposed = false,
    read = 0,
    probeRevision = 0;
  // 这个 store 只服务网络设置页，全部提示按 page 模式。
  function failure(error: unknown) {
    logger.warn("[react:network-settings] request failed", error);
    notices.showNotice("error", localizeNetworkProxyError(error, t).message, {
      page: true,
    });
  }
  function apply(config: ProxyConfigView) {
    probeRevision++;
    store.setState({
      applied: config,
      form: {
        mode: config.mode,
        url: config.url ?? "",
        username: config.username ?? "",
        password: "",
        noProxy: config.noProxy,
      },
      result: null,
      duration: null,
      testing: false,
      loadFailed: false,
    });
  }
  async function load() {
    if (disposed || store.getState().saving) return;
    const version = ++read;
    store.setState({ loading: true });
    try {
      const result = await services.network.config();
      if (!disposed && read === version) apply(result);
    } catch (error) {
      if (!disposed && read === version) {
        store.setState({ loadFailed: true });
        failure(error);
      }
    } finally {
      if (!disposed && read === version) store.setState({ loading: false });
    }
  }
  async function submit(input: ProxyConfigInput, announce = true) {
    if (
      disposed ||
      store.getState().saving ||
      store.getState().loading ||
      store.getState().loadFailed ||
      !store.getState().applied
    )
      return false;
    ++read;
    store.setState({ saving: true });
    try {
      const result = await services.network.setConfig(input);
      if (disposed) return false;
      apply(result);
      if (announce)
        notices.showNotice("success", t("settings.network.saved"), {
          page: true,
        });
      return true;
    } catch (error) {
      if (!disposed) failure(error);
      return false;
    } finally {
      if (!disposed) store.setState({ saving: false });
    }
  }
  function setTestUrl(value: string) {
    if (disposed) return;
    probeRevision++;
    store.setState({
      testUrl: value,
      result: null,
      duration: null,
      testing: false,
    });
    try {
      services.preferences.setNetworkTestUrl(value);
    } catch (error) {
      logger.warn(
        "[react:network-settings] test URL preference unavailable",
        error,
      );
    }
  }
  return {
    store,
    load,
    setTestUrl,
    open(internal: boolean) {
      if (disposed) return;
      const defaultUrl =
        (internal ? getInternalNetworkTestUrl() : null) ||
        "https://api.github.com";
      try {
        store.setState({
          testUrl: services.preferences.networkTestUrl(defaultUrl),
        });
      } catch {
        store.setState({ testUrl: defaultUrl });
      }
      void load();
    },
    update(patch: Partial<FetchProxyFormState>) {
      if (!disposed && !store.getState().saving && !store.getState().loading)
        store.setState((state) => ({ form: { ...state.form, ...patch } }));
    },
    async mode(mode: ProxyMode) {
      const state = store.getState();
      if (
        disposed ||
        state.saving ||
        state.loading ||
        state.loadFailed ||
        !state.applied ||
        mode === state.form.mode
      )
        return;
      probeRevision++;
      store.setState({
        form: { ...state.form, mode },
        result: null,
        duration: null,
        testing: false,
      });
      // 手动字段需一起校验；其余模式即时提交，失败重读事实，不能把未保存模式冒充生效模式。
      if (
        mode !== "manual" &&
        !(await submit(buildFetchProxySubmission(store.getState().form), false))
      )
        await load();
    },
    save: () => submit(buildFetchProxySubmission(store.getState().form)),
    clearPassword() {
      const applied = store.getState().applied;
      return applied
        ? submit(
            buildFetchProxySubmission(
              {
                mode: applied.mode,
                url: applied.url ?? "",
                username: applied.username ?? "",
                noProxy: applied.noProxy,
                password: "",
              },
              "",
            ),
          )
        : Promise.resolve(false);
    },
    async test() {
      const state = store.getState(),
        value = state.testUrl.trim();
      if (disposed || state.testing || !value) return;
      const version = ++probeRevision,
        start = performance.now();
      store.setState({ testing: true, result: null, duration: null });
      try {
        const result = await services.network.probe(
          /^https?:\/\//i.test(value) ? value : `http://${value}`,
        );
        if (!disposed && version === probeRevision)
          store.setState({
            result,
            duration: Math.round(performance.now() - start),
          });
      } catch (error) {
        if (!disposed && version === probeRevision) failure(error);
      } finally {
        if (!disposed && version === probeRevision)
          store.setState({ testing: false });
      }
    },
    dispose() {
      disposed = true;
      read++;
      probeRevision++;
    },
  };
}
