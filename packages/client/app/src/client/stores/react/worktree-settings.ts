import { createStore } from "zustand/vanilla";
import {
  isWorktreeDirtyError,
  type ManagedWorktree,
  type worktreeService,
} from "@/services/worktree.service";
import type { PersistenceService } from "@/types/persistence";
import type { ReactWorkspace } from "./workspace";
import { planWorktreeCleanup } from "@/lib/worktree-cleanup";
import {
  isInManagedWorktree,
  isPathWithin,
  setManagedWorktreeRoot,
} from "@/lib/workspace";
import { logger } from "@/lib/logger";

const DEFAULT_KEEP_LIMIT = 15;
const MIN_KEEP_LIMIT = 1;
const MAX_KEEP_LIMIT = 500;
// 无主工作树（没有任何会话绑定）自动清理前的宽限期
const OWNERLESS_GRACE_MS = 60 * 60 * 1000;

export function createWorktreeSettings(
  services: {
    worktree: typeof worktreeService;
    persistence: PersistenceService;
  },
  workspace: ReactWorkspace,
  host: {
    busy(id: string): boolean;
    protected(id: string): boolean;
    t(key: string, params?: Record<string, unknown>): string;
  },
) {
  const store = createStore(() => ({
    ready: false,
    autoCleanup: true,
    keepLimit: DEFAULT_KEEP_LIMIT,
    saving: false,
    root: "",
    managed: [] as ManagedWorktree[],
    loading: false,
    busyPath: "",
    confirm: null as { item: ManagedWorktree; orphan: boolean } | null,
    error: "",
  }));
  let disposed = false,
    read = 0,
    loading: Promise<void> | undefined,
    quotaPending = false,
    quota: Promise<void> | undefined;
  const owners = (path: string) =>
    [...workspace.store.getState().sessions.values()].filter(
      (session) => session.worktree?.path === path,
    );
  const protectedOwner = (id: string) => {
    const session = workspace.getSession(id);
    return (
      !session ||
      !!session.pinned ||
      host.busy(id) ||
      host.protected(id) ||
      !!session.worktree?.handoff ||
      !!session.worktree?.cleanupSnapshot ||
      !!session.worktreeCreationFailure ||
      workspace.store.getState().operatingSessionIds.has(id)
    );
  };
  async function connect() {
    loading ??= (async () => {
      try {
        const [autoCleanup, limit, root] = await Promise.all([
          services.persistence.get("worktree:auto-cleanup", true),
          services.persistence.get("worktree:keep-limit", DEFAULT_KEEP_LIMIT),
          services.worktree.root().catch(() => ""),
        ]);
        // 会话解析目录时要认托管 worktree（插件建的、没有界面绑定的会话），根目录只在这里读
        setManagedWorktreeRoot(root);
        if (!disposed)
          store.setState({
            autoCleanup: autoCleanup === true,
            keepLimit: normalize(limit),
            root,
            ready: true,
          });
      } catch (error) {
        if (!disposed) store.setState({ error: String(error) });
        loading = undefined;
      }
    })();
    return loading;
  }
  function normalize(value: number) {
    return Number.isFinite(value)
      ? Math.max(MIN_KEEP_LIMIT, Math.min(MAX_KEEP_LIMIT, Math.round(value)))
      : DEFAULT_KEEP_LIMIT;
  }
  async function refresh() {
    if (disposed) return;
    const version = ++read;
    store.setState({ loading: true, error: "" });
    try {
      const managed = await services.worktree.listManaged();
      if (!disposed && version === read) store.setState({ managed });
    } catch (error) {
      if (!disposed && version === read)
        store.setState({
          error: error instanceof Error ? error.message : String(error),
        });
    } finally {
      if (!disposed && version === read) store.setState({ loading: false });
    }
  }
  function ref(item: ManagedWorktree) {
    return {
      projectPath: item.projectPath!,
      worktreePath: item.path,
      branch: item.branch,
      baseBranch: item.branch,
    };
  }
  async function remove(item: ManagedWorktree, force = false) {
    if (
      disposed ||
      store.getState().busyPath ||
      quota ||
      owners(item.path).some(
        (session) =>
          host.busy(session.id) ||
          !!session.worktree?.handoff ||
          workspace.store.getState().operatingSessionIds.has(session.id),
      )
    )
      return false;
    const bound = owners(item.path);
    if (bound.length > 1) {
      store.setState({ error: host.t("worktree.archiveStateUnavailable") });
      return false;
    }
    if (!item.projectPath && !force) {
      store.setState({ confirm: { item, orphan: true } });
      return false;
    }
    const release = bound[0]
      ? workspace.acquireOperation(bound[0].id)
      : undefined;
    if (bound[0] && !release) return false;
    store.setState({ busyPath: item.path, error: "" });
    try {
      const current = (await services.worktree.listManaged()).find(
        (entry) => entry.path === item.path,
      );
      if (
        disposed ||
        bound.some(
          (session) =>
            host.busy(session.id) ||
            !!workspace.getSession(session.id)?.worktree?.handoff,
        )
      )
        return false;
      // 等待目录刷新期间，宿主可被另一窗口唤起；本客户端的操作锁不能替代这次运行状态复核。
      if (!current) {
        if (bound[0]) workspace.bindWorktree(bound[0].id, undefined);
        await workspace.flushLocal();
        await refresh();
        return true;
      }
      if (
        current.projectPath !== item.projectPath ||
        owners(item.path).some((session) => session.id !== bound[0]?.id)
      )
        return false;
      if (!current.projectPath)
        await services.worktree.forceRemoveDir(current.path);
      else await services.worktree.remove(ref(current), force);
      if (disposed) return false;
      if (
        bound[0]?.worktree &&
        workspace.getSession(bound[0].id)?.worktree?.path === item.path
      ) {
        workspace.bindWorktree(bound[0].id, undefined);
        workspace.updateMessages(bound[0].id, (messages) => [
          ...messages,
          {
            id: `worktree-cleaned-${crypto.randomUUID()}`,
            sessionId: bound[0].id,
            role: "system",
            content: [
              host.t("worktree.cleanedCardTitle"),
              host.t("worktree.cleanedCardBody", { branch: item.branch }),
            ].join("\n"),
            status: "done",
            createdAt: Date.now(),
          },
        ]);
        await workspace.flushLocal();
      }
      store.setState({ confirm: null });
      await refresh();
      return true;
    } catch (error) {
      if (!disposed) {
        if (isWorktreeDirtyError(error))
          store.setState({ confirm: { item, orphan: false } });
        else
          store.setState({
            error: error instanceof Error ? error.message : String(error),
          });
      }
      return false;
    } finally {
      release?.();
      if (!disposed) store.setState({ busyPath: "" });
    }
  }
  async function cleanupOnce() {
    await connect();
    if (
      disposed ||
      !store.getState().ready ||
      !store.getState().autoCleanup ||
      store.getState().busyPath
    )
      return;
    const managed = await services.worktree.listManaged();
    if (disposed) return;
    const sessions = [...workspace.store.getState().sessions.values()];
    const unboundCwds = sessions.flatMap((session) =>
      !session.worktree && !session.archived && isInManagedWorktree(session.cwd)
        ? [session.cwd!]
        : [],
    );
    const plan = planWorktreeCleanup({
      managed,
      owners: sessions.flatMap((session) =>
        session.worktree
          ? [
              {
                path: session.worktree.path,
                updatedAt: session.updatedAt,
                protected: protectedOwner(session.id),
              },
            ]
          : [],
      ),
      // 插件建的会话（如主动助理的工单）在托管 worktree 里干活但没有界面绑定：它当前所在的 worktree（含子目录）不当成无主的清掉
      protectedPaths: new Set(
        managed
          .filter((item) =>
            unboundCwds.some((cwd) => isPathWithin(item.path, cwd)),
          )
          .map((item) => item.path),
      ),
      keepCount: store.getState().keepLimit,
      ownerlessGraceMs: OWNERLESS_GRACE_MS,
      nowMs: Date.now(),
    });
    for (const item of plan.candidates) {
      if (
        disposed ||
        !store.getState().autoCleanup ||
        store.getState().busyPath
      )
        break;
      const bound = owners(item.path);
      if (
        bound.length > 1 ||
        bound.some((session) => protectedOwner(session.id))
      )
        continue;
      const session = bound[0],
        binding = session?.worktree,
        release = session ? workspace.acquireOperation(session.id) : undefined;
      if (session && !release) continue;
      const stillEligible = () =>
        !disposed &&
        store.getState().autoCleanup &&
        owners(item.path).length === bound.length &&
        (!session ||
          (workspace.getSession(session.id)?.worktree === binding &&
            !host.busy(session.id) &&
            !host.protected(session.id) &&
            !workspace.getSession(session.id)?.pinned));
      try {
        const worktreeId =
          binding?.id ?? item.path.split(/[\\/]/).filter(Boolean).pop();
        if (!worktreeId || !item.projectPath) continue;
        const target = {
          ...ref(item),
          baseBranch: binding?.baseBranch ?? item.branch,
          worktreeId,
        };
        const state = await services.worktree.snapshotState(target);
        if (!stillEligible() || state.status !== "available") continue;
        const snapshot = await services.worktree.snapshot(
          target,
          session ? "quotaCleanup" : "orphanCleanup",
        );
        if (!stillEligible()) continue;
        if (session && binding) {
          workspace.bindWorktree(session.id, {
            ...binding,
            cleanupSnapshot: {
              headCommit: snapshot.headCommit,
              snapshotCommit: snapshot.snapshotCommit,
              createdAt: Date.now(),
              reason: "quota",
            },
          });
          // 恢复锚点必须先成功落盘，才能删除；清理期间持有同一会话操作锁，发送/接替不能穿过。
          await workspace.flushLocal();
        }
        if (
          disposed ||
          (session && (host.busy(session.id) || host.protected(session.id)))
        )
          continue;
        try {
          await services.worktree.remove(target, true);
        } catch (error) {
          if (session && binding && !disposed) {
            workspace.bindWorktree(session.id, binding);
            await workspace.flushLocal();
          }
          throw error;
        }
        logger.info("[react:worktree-settings] automatic cleanup completed", {
          path: item.path,
          sessionId: session?.id,
          limit: store.getState().keepLimit,
        });
      } catch (error) {
        logger.warn(
          "[react:worktree-settings] automatic cleanup candidate failed",
          { path: item.path, error },
        );
      } finally {
        release?.();
      }
    }
  }
  function enforce() {
    if (disposed) return Promise.resolve();
    quotaPending = true;
    if (!quota)
      quota = (async () => {
        while (quotaPending && !disposed) {
          quotaPending = false;
          await cleanupOnce();
        }
      })()
        .catch((error) =>
          logger.warn(
            "[react:worktree-settings] automatic cleanup failed",
            error,
          ),
        )
        .finally(() => {
          quota = undefined;
        });
    return quota;
  }
  /** 偏好的共用保存流程：写持久化，写回 store，再按新配额补跑清理并刷新列表。 */
  async function save<K extends "autoCleanup" | "keepLimit">(
    key: K,
    storageKey: string,
    value: ReturnType<typeof store.getState>[K],
  ) {
    if (disposed || !store.getState().ready || store.getState().saving) return;
    store.setState({ saving: true, error: "" });
    try {
      await services.persistence.set(storageKey, value);
      if (disposed) return;
      store.setState({ [key]: value });
      await enforce();
      if (!disposed) await refresh();
    } catch (error) {
      if (!disposed)
        store.setState({
          error: error instanceof Error ? error.message : String(error),
        });
    } finally {
      if (!disposed) store.setState({ saving: false });
    }
  }
  const setAutoCleanup = (value: boolean) =>
    save("autoCleanup", "worktree:auto-cleanup", value);
  const setKeepLimit = (value: number) =>
    save("keepLimit", "worktree:keep-limit", normalize(value));
  return {
    store,
    connect,
    refresh,
    remove,
    enforce,
    setAutoCleanup,
    setKeepLimit,
    owners,
    dismissConfirm() {
      if (!store.getState().busyPath) store.setState({ confirm: null });
    },
    dispose() {
      disposed = true;
      read++;
      quotaPending = false;
    },
  };
}
