import { createStore } from "zustand/vanilla";
import type { fileViewerService } from "@/services/file-viewer.service";
import type { workspaceFilesService } from "@/services/workspace-files.service";
import type { gitService } from "@/services/git.service";
import type { fileWatchService } from "@/services/file-watch.service";
import type { documentPreviewService } from "@/services/document-preview.service";
import type {
  listFileOpenTargets,
  openFileWith,
  openWorkspace,
} from "@/services/workspace-launcher.service";
import type { WorkbenchPreferencesService } from "@/services/workbench-preferences.service";
import type { turnChangesService } from "@/services/turn-changes.service";
import type { ReactWorkspace } from "./workspace";
import type { ChangeScope } from "@/lib/change-scope";
import {
  normalizeChangeViewOptions,
  type ChangeViewOptions,
} from "@/lib/change-view-options";
import { logger } from "@/lib/logger";
import { createLifetime } from "@/lib/lifetime";
import { createFileTree } from "./file-tree";
import { createOpenFiles } from "./open-files";
import { createReview, type ReviewContext } from "./review";

export interface WorkbenchServices {
  files: typeof fileViewerService;
  tree: typeof workspaceFilesService;
  git: typeof gitService;
  watch: typeof fileWatchService;
  documents: typeof documentPreviewService;
  changes: typeof turnChangesService;
  launcher: {
    targets: typeof listFileOpenTargets;
    file: typeof openFileWith;
    workspace: typeof openWorkspace;
  };
  preferences: WorkbenchPreferencesService;
}

/** 文件与审阅的 IO 资源归应用实例；组件只持有可释放的句柄。 */
export function createWorkbench(
  services: WorkbenchServices,
  workspace: ReactWorkspace,
) {
  const lifetime = createLifetime((error) =>
    logger.error("[react:workbench] cleanup failed", error),
  );
  const saved = services.preferences.read();
  const store = createStore(() => ({
    treeWidth: saved.treeWidth,
    workspaceOpenTarget: saved.workspaceOpenTarget ?? "",
    fileOpenTarget: saved.fileOpenTarget ?? "",
    scope: saved.scope,
    options: saved.options,
  }));
  const sessions = new Map<
    string,
    { scope: ChangeScope; commit?: string; branch?: string }
  >();
  // 记录正在写审阅评论的会话引用计数，供 PanelWorkspace LRU 保活判断（不触发 store 广播）。
  const editingReviews = new Map<string, number>();
  const files = createOpenFiles(services.files);
  lifetime.add(() => files.dispose());
  const resources = new Set<() => void>();
  lifetime.add(() => {
    for (const dispose of [...resources]) dispose();
    resources.clear();
  });
  function own<T extends { dispose(): void }>(resource: T): T {
    const dispose = resource.dispose;
    let ended = false;
    const release = () => {
      if (ended) return;
      ended = true;
      resources.delete(release);
      dispose();
    };
    resources.add(release);
    if (lifetime.disposed) release();
    return Object.assign(resource, { dispose: release });
  }
  return {
    store,
    files,
    services: { launcher: services.launcher },
    selectOpenTarget(kind: 'file' | 'workspace', id: string) {
      if (lifetime.disposed) return
      // 两类 id 不同域，沿用独立旧键；存储故障时保留本次选择，也不阻断系统打开。
      store.setState(kind === 'file' ? { fileOpenTarget: id } : { workspaceOpenTarget: id })
      try {
        if (kind === 'file') services.preferences.writeFileOpenTarget(id)
        else services.preferences.writeWorkspaceOpenTarget(id)
      } catch (error) { logger.warn('[react:workbench] open target preference unavailable', { kind, error }) }
    },
    setTreeWidth(width: number) {
      if (!lifetime.disposed) {
        const n = Math.max(150, Math.min(480, Math.round(width)));
        store.setState({ treeWidth: n });
        services.preferences.writeTreeWidth(n);
      }
    },
    setOptions(options: ChangeViewOptions) {
      if (!lifetime.disposed) {
        const value = normalizeChangeViewOptions(options);
        store.setState({ options: value });
        services.preferences.writeOptions(value);
      }
    },
    reviewState(id: string) {
      return sessions.get(id);
    },
    setReviewState(
      id: string,
      state: { scope: ChangeScope; commit?: string; branch?: string },
    ) {
      if (!lifetime.disposed) {
        sessions.set(id, state);
        store.setState({ scope: state.scope });
        services.preferences.writeScope(state.scope);
      }
    },
    moveSession(oldId: string, newId: string) {
      const state = sessions.get(oldId);
      if (state) {
        sessions.set(newId, state);
        sessions.delete(oldId);
      }
      const editing = editingReviews.get(oldId);
      if (editing) {
        editingReviews.set(newId, (editingReviews.get(newId) ?? 0) + editing);
        editingReviews.delete(oldId);
      }
    },
    markReviewEditing(ownerId: string) {
      if (lifetime.disposed) return () => {};
      editingReviews.set(ownerId, (editingReviews.get(ownerId) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const next = (editingReviews.get(ownerId) ?? 1) - 1;
        if (next <= 0) editingReviews.delete(ownerId);
        else editingReviews.set(ownerId, next);
      };
    },
    hasReviewEditing(ownerId: string) {
      return (editingReviews.get(ownerId) ?? 0) > 0;
    },
    tree(cwd: string) {
      return own(createFileTree(services.tree, services.watch, cwd));
    },
    review(context: ReviewContext) {
      return own(createReview(services, context));
    },
    async document(path: string, signal: AbortSignal) {
      // 外部取消、工作台销毁、关闭预览任一发生都终止打开与后续监听。
      const controller = new AbortController();
      const merged = AbortSignal.any([signal, lifetime.signal, controller.signal]);
      const preview = await services.documents.open(path, merged);
      if (merged.aborted) {
        preview.close();
        throw merged.reason;
      }
      const owned = own({
        dispose: () => {
          controller.abort();
          preview.close();
        },
      });
      return { ...preview, close: owned.dispose };
    },
    scopeAvailable(id: string, cwd: string) {
      const session = workspace.getSession(id);
      return !lifetime.disposed && !!session && !session.archived && !!cwd;
    },
    dispose() {
      lifetime.dispose();
      sessions.clear();
      editingReviews.clear();
    },
  };
}
export type ReactWorkbench = ReturnType<typeof createWorkbench>;
