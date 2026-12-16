import { createStore } from "zustand/vanilla";
import {
  buildOmniboxCandidates,
  canRequestOnlineSuggestions,
  normalizeSearchTerm,
  preserveOmniboxSelection,
  type OmniboxCandidate,
  type OmniboxTab,
} from "@shared/browser/browser-omnibox";
import type { VisitSearchResult } from "@shared/browser/browser-visit";
import type { BrowserSearchEngineId } from "@shared/browser/browser-navigation";
import type { browserGuestService } from "@/services/browser-guest.service";

export type OmniboxService = Pick<
  typeof browserGuestService,
  "searchVisits" | "querySuggestions" | "cancelSuggestions" | "removeVisits"
>;
/** 每个地址栏独立持有请求代际、键盘选择与 300ms 按键缓冲；隐藏即撤销，不能回放到别的标签。 */
export function createBrowserOmnibox(
  service: OmniboxService,
  options: {
    tabId: string;
    tabs(): OmniboxTab[];
    engine(): BrowserSearchEngineId;
    locale(): string;
    online(): boolean;
    onDeferredKey(key: string): void;
  },
) {
  const store = createStore(() => ({
    raw: "",
    items: [] as OmniboxCandidate[],
    selectedId: null as string | null,
    completion: undefined as { input: string; value: string } | undefined,
    loading: false,
    localReady: false,
    status: "" as "" | "unavailable" | "removeFailed",
  }));
  let history: VisitSearchResult = { queries: [], urls: [] },
    remote: string[] = [],
    revision = 0,
    disposed = false,
    manual = false,
    preferBest = true,
    locked: string | undefined;
  let remoteTimer: ReturnType<typeof setTimeout> | undefined,
    deferTimer: ReturnType<typeof setTimeout> | undefined,
    started = 0;
  let keys: { key: string; query: string }[] = [];
  function invalidate() {
    revision++;
    clearTimeout(remoteTimer);
    store.setState({ loading: false, localReady: false });
    void service.cancelSuggestions(options.tabId).catch(() => {});
  }
  function flush(force = false) {
    clearTimeout(deferTimer);
    if (disposed || !keys.length) return;
    const state = store.getState();
    if (!force && (!state.localReady || state.loading)) {
      schedule();
      return;
    }
    const pending = keys;
    keys = [];
    for (const entry of pending)
      if (entry.query === store.getState().raw && !disposed)
        options.onDeferredKey(entry.key);
  }
  function schedule() {
    clearTimeout(deferTimer);
    deferTimer = setTimeout(
      () => flush(true),
      Math.max(0, 300 - (Date.now() - started)),
    );
  }
  /** 用户手动选择过后回落到「原始输入」项，否则取第一项。 */
  function defaultSelection(items: OmniboxCandidate[]) {
    const original = manual ? items.find((item) => item.id === "original") : undefined;
    return (original ?? items[0])?.id ?? null;
  }
  function rebuild(onlineOnly = false) {
    const state = store.getState(),
      result = buildOmniboxCandidates(
        state.raw,
        history,
        options.tabs(),
        remote,
        Date.now(),
        preferBest,
        locked,
      );
    const items =
      onlineOnly && manual
        ? preserveOmniboxSelection(result.items, state.items, state.selectedId)
        : result.items;
    const selectedId =
      manual && items.some((item) => item.id === state.selectedId)
        ? state.selectedId
        : defaultSelection(items);
    const completion = onlineOnly
      ? state.completion
      : manual || !result.completion
        ? undefined
        : { input: state.raw, value: result.completion };
    if (!onlineOnly) locked = completion ? result.completionUrl : undefined;
    store.setState({ items, selectedId, completion });
  }
  async function loadLocal(token: number) {
    try {
      const raw = store.getState().raw,
        result = await service.searchVisits({
          query: raw,
          recent: !raw.trim(),
        });
      if (disposed || token !== revision) return;
      history = {
        queries: Array.isArray(result.queries) ? result.queries : [],
        urls: Array.isArray(result.urls) ? result.urls : [],
      };
      rebuild();
    } catch {
      /* 历史是旁路；失败保留原始输入动作。 */
    } finally {
      if (!disposed && token === revision) {
        store.setState({ localReady: true });
        flush();
      }
    }
  }
  async function loadRemote(token: number) {
    store.setState({ loading: true });
    try {
      const result = await service.querySuggestions({
        tabId: options.tabId,
        query: store.getState().raw,
        engine: options.engine(),
        locale: options.locale(),
      });
      if (disposed || token !== revision) return;
      remote = result.status === "ok" ? result.queries : [];
      store.setState({
        status: result.status === "unavailable" ? "unavailable" : "",
      });
      rebuild(true);
    } catch {
      if (!disposed && token === revision)
        store.setState({ status: "unavailable" });
    } finally {
      if (!disposed && token === revision) {
        store.setState({ loading: false });
        flush();
      }
    }
  }
  function query(raw: string, best = true) {
    if (disposed) return;
    invalidate();
    started = Date.now();
    manual = false;
    preferBest = best;
    locked = undefined;
    const online = options.online() && canRequestOnlineSuggestions(raw);
    if (!online) remote = [];
    store.setState({ raw, status: "" });
    rebuild();
    const token = revision;
    void loadLocal(token);
    if (online)
      remoteTimer = setTimeout(() => void loadRemote(token), 200);
  }
  function close() {
    invalidate();
    clearTimeout(deferTimer);
    keys = [];
    history = { queries: [], urls: [] };
    remote = [];
    locked = undefined;
    store.setState({
      items: [],
      completion: undefined,
      selectedId: null,
      status: "",
    });
  }
  return {
    store,
    query,
    close,
    rebuild,
    setRaw(raw: string) {
      store.setState({ raw });
    },
    select(id: string) {
      if (store.getState().items.some((item) => item.id === id)) {
        manual = true;
        locked = undefined;
        store.setState({ selectedId: id, completion: undefined });
      }
    },
    deferKey(key: string) {
      const state = store.getState();
      if (
        !["Enter", "ArrowDown"].includes(key) ||
        (!keys.length &&
          ((state.localReady && !state.loading) || Date.now() - started >= 300))
      )
        return false;
      keys.push({ key, query: state.raw });
      schedule();
      return true;
    },
    async remove(item: OmniboxCandidate) {
      if (!item.remove || disposed || !store.getState().items.some(entry => entry.id === item.id)) return;
      invalidate();
      const token = revision,
        previous = store.getState(),
        previousHistory = history,
        target = item.remove;
      const items = previous.items.filter((entry) => entry.id !== item.id);
      history =
        "url" in target
          ? {
              ...history,
              urls: history.urls.filter((entry) => entry.url !== target.url),
            }
          : {
              ...history,
              queries: history.queries.filter(
                (term) =>
                  normalizeSearchTerm(term) !==
                  normalizeSearchTerm(target.query),
              ),
            };
      manual = true;
      locked = undefined;
      store.setState({
        items,
        completion: undefined,
        selectedId:
          previous.selectedId === item.id
            ? defaultSelection(items)
            : previous.selectedId,
      });
      try {
        await service.removeVisits(
          "url" in target ? { urls: [target.url] } : { query: target.query },
        );
        if (!disposed && token === revision) await loadLocal(token);
      } catch {
        if (!disposed && token === revision) {
          history = previousHistory;
          store.setState({ ...previous, status: "removeFailed" });
        }
      }
    },
    dispose() {
      if (disposed) return;
      close();
      disposed = true;
    },
  };
}
