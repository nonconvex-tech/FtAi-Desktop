import { useLayoutEffect, useMemo, useRef } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { resolveSessionWorkspace } from "@/lib/workspace";
import { useApplication } from "./useApplication";
import { useShell } from "./useShell";
import { useMainSessionId } from "./useMainSessionId";

/** 工作区只复制可见标量，不能把会话模型或面板管理器交给插件。 */
export function usePluginWorkspace() {
  const app = useApplication(),
    shell = useShell();
  const phase = useStore(app.store, (state) => state.phase);
  const settingsOpen = useStore(shell.store, (state) => state.settings !== null);
  const localAvailable = useStore(
    shell.panels.store,
    (state) => state.localAvailable,
  );
  // 插件的会话和目录跟随主列；已安排页不能误用首页仍保留的选中会话。
  const sessionId = useMainSessionId();
  const sessionState = useStore(
    app.workspace.store,
    useShallow((state) => {
    const session = sessionId ? state.sessions.get(sessionId) : undefined;
    return {
      sessionId: session?.id ?? null,
      hostSessionId: hostSessionIdOf(session),
      cwd: session
        ? resolveSessionWorkspace(session, [...state.projects]).cwd || null
        : null,
    };
  }),
  );
  return {
    ...sessionState,
    localAvailable: localAvailable && phase === "ready",
    settingsOpen,
  };
}

/** 只有已落库且未归档的会话才算宿主会话。 */
export function hostSessionIdOf(
  session: { id: string; pending?: boolean; archived?: boolean } | undefined,
) {
  return session && !session.pending && !session.archived ? session.id : null;
}

/** 卸载后旧句柄失效：插件持有的回调在页面离开后不再触碰应用。 */
export function useLive() {
  const live = useRef(false);
  useLayoutEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  return live;
}

export function usePluginShortcuts() {
  const app = useApplication(),
    live = useLive();
  return useMemo(
    () => (combo: string) =>
      live.current &&
      app.foundation.keybindings.store.getState().byCombo.has(combo),
    [app],
  );
}

export function usePluginNotice() {
  const app = useApplication(),
    live = useLive();
  return useMemo(
    () => ({
      showNotice(
        type: "success" | "error",
        message: string,
        options?: {
          page?: boolean;
          durationMs?: number;
          actions?: { label: string; onClick(): void }[];
        },
      ) {
        if (live.current)
          app.foundation.notices.showNotice(type, message, {
            page: options?.page,
            durationMs: options?.durationMs,
            actions: options?.actions,
          });
      },
    }),
    [app],
  );
}

/** 只为应用已有的有效会话转正，读取工作区本身不会创建宿主会话。 */
export function usePluginHostSession() {
  const app = useApplication(),
    live = useLive();
  return useMemo(
    () => async (id: string) => {
      if (!live.current) throw new Error("unknown_session");
      // 应用仍在启动收尾（如 cleanupOrphans / worktrees 初始化）时等就绪再校验，避免启动竞态误报。
      if (app.store.getState().phase === "starting") await app.ready;
      if (!live.current) throw new Error("unknown_session");
      if (app.store.getState().phase !== "ready")
        throw new Error("app_not_ready");
      const session = app.workspace.getSession(id);
      if (!session) throw new Error("unknown_session");
      if (session.archived) throw new Error("session_archived");
      if (!(await app.workspace.promote(id)))
        throw new Error("session_unavailable");
      if (!live.current || app.store.getState().phase !== "ready")
        throw new Error("session_unavailable");
    },
    [app],
  );
}
