import type { AppWorkspace } from "@ftai/plugin-sdk/app";
import type { ClientTerminals } from "../service.ts";
import type { TerminalTabIdentity } from "../feature/ports.ts";
import type { TerminalTabData } from "../feature/tab.ts";
import type { TerminalSessions } from "../feature/session-resources.ts";
type SessionId = string;

export interface AppPorts {
  workspace: AppWorkspace;
  ensureHostSession(id: string): Promise<void>;
  isAppShortcut(combo: string): boolean;
  openFeatureTab(): boolean;
}

/** 插件实例持有端口和等待者；命名空间异步到达，关闭/撤销能立即取消等待，避免之后补起 shell。 */
export function createTerminalBridge(invalidate: () => void) {
  let app: AppPorts | undefined,
    model: ClientTerminals | undefined,
    disposed = false;
  let retained: readonly TerminalTabIdentity[] = [];
  const lifetime = new AbortController(),
    listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of [...listeners]) listener();
  };
  async function ready<T>(
    get: () => T | undefined,
    signal: AbortSignal,
  ): Promise<T> {
    signal.throwIfAborted();
    lifetime.signal.throwIfAborted();
    const current = get();
    if (current) return current;
    return new Promise<T>((resolve, reject) => {
      const finish = () => {
        if (signal.aborted || disposed) {
          cleanup();
          reject(signal.reason ?? lifetime.signal.reason);
          return;
        }
        const value = get();
        if (value) {
          cleanup();
          resolve(value);
        }
      };
      const cleanup = () => {
        listeners.delete(finish);
        signal.removeEventListener("abort", finish);
        lifetime.signal.removeEventListener("abort", finish);
      };
      listeners.add(finish);
      signal.addEventListener("abort", finish, { once: true });
      lifetime.signal.addEventListener("abort", finish, { once: true });
      finish();
    });
  }
  return {
    get workspace() {
      return app?.workspace;
    },
    get disposed() {
      return disposed;
    },
    bindApp(next: AppPorts) {
      if (disposed) return () => {};
      app = next;
      changed();
      invalidate();
      return () => {
        if (app === next) {
          app = undefined;
          invalidate();
        }
      };
    },
    bindModel(next: ClientTerminals) {
      if (disposed) return () => {};
      model = next;
      next.retainTabs(
        retained.map((tab) => ({
          sessionId: tab.sessionId as SessionId,
          tabId: tab.contentId,
          contentId: tab.contentId,
        })),
      );
      changed();
      return () => {
        if (model === next) model = undefined;
      };
    },
    isAppShortcut: (combo: string) => app?.isAppShortcut(combo) ?? false,
    openFeatureTab: () => !disposed && !!app?.openFeatureTab(),
    async openTerminalView(tab: TerminalTabIdentity, signal: AbortSignal) {
      const ports = await ready(() => app, signal);
      signal.throwIfAborted();
      await ports.ensureHostSession(tab.sessionId);
      signal.throwIfAborted();
      const current = await ready(() => model, signal);
      signal.throwIfAborted();
      lifetime.signal.throwIfAborted();
      return current.view(
        tab.sessionId as SessionId,
        tab.contentId,
        tab.contentId,
      );
    },
    async closeTerminal(tab: TerminalTabIdentity) {
      const current = await ready(() => model, lifetime.signal);
      lifetime.signal.throwIfAborted();
      current.close(tab.sessionId as SessionId, tab.contentId, tab.contentId);
    },
    async retainTerminals(tabs: readonly TerminalTabIdentity[]) {
      if (disposed) return;
      retained = tabs;
      model?.retainTabs(
        tabs.map((tab) => ({
          sessionId: tab.sessionId as SessionId,
          tabId: tab.contentId,
          contentId: tab.contentId,
        })),
      );
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      app = undefined;
      model = undefined;
      retained = [];
      lifetime.abort();
      listeners.clear();
    },
  };
}
export type TerminalBridge = ReturnType<typeof createTerminalBridge>;

/** 句柄按内容身份去重，StrictMode 或视图重挂载不分配第二个 xterm。 */
export function createTerminalHandles(sessions: TerminalSessions) {
  const handles = new Map<string, string>();
  return {
    ensure(data: TerminalTabData) {
      const previous = handles.get(data.contentId) ?? data.handle;
      if (previous && sessions.hasTerminalSession(previous)) return previous;
      const next = sessions.createTerminalSession(data);
      handles.set(data.contentId, next);
      return next;
    },
    close(data: TerminalTabData) {
      const handle = handles.get(data.contentId) ?? data.handle;
      handles.delete(data.contentId);
      if (handle) sessions.disposeTerminalSession(handle);
    },
    dispose() {
      handles.clear();
      sessions.disposeTerminalSessions();
    },
  };
}
