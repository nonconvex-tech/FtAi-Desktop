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
import type { RangeDrafts } from "./comment-drafts";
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

/** 文件标签读到哪了。很久没看的会话会卸载右栏内容，回来重新挂载时从这里接着看。 */
export interface ReadingPosition {
  /** 标签换了文件就作废。 */
  path: string;
  /** 能预览的格式正在看源码。 */
  source: boolean;
  /** 滚动位置，由显示内容的组件写入和解释；切换预览与源码时清掉。 */
  scroll?: unknown;
  /** 已经处理过的那次「打开到某一行」（标签的 `revealSeq`），不再重复跳。 */
  revealed?: number;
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
  // 记录正在写审阅评论的会话引用计数，供 PanelWorkspace LRU 保活判断（不触发 store 广播）。
  const editingReviews = new Map<string, number>();
  const readings = new Map<string, ReadingPosition>();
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
    /** 这个标签读这个文件的位置，直接改它就是记下。 */
    reading(tabId: string, path: string) {
      let reading = readings.get(tabId);
      if (reading?.path !== path) readings.set(tabId, (reading = { path, source: false }));
      return reading;
    },
    forgetReading: (tabId: string) => void readings.delete(tabId),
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
    /** 从菜单里选了范围：之后没选过范围的会话打开「更改」面板时沿用它。 */
    setReviewScope(scope: ChangeScope) {
      if (lifetime.disposed) return;
      store.setState({ scope });
      services.preferences.writeScope(scope);
    },
    /** 仓库里可以对比的分支与提交；读不到时为 null，由菜单显示失败。 */
    async comparisonOptions(cwd: string) {
      try {
        return await services.git.comparisonOptions(cwd);
      } catch (error) {
        logger.warn("[react:workbench] comparison options unavailable", { cwd, error });
        return null;
      }
    },
    moveSession(oldId: string, newId: string) {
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
    review(context: ReviewContext, drafts: RangeDrafts) {
      return createReview(services, context, drafts, store.getState().options);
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
      editingReviews.clear();
    },
  };
}
export type ReactWorkbench = ReturnType<typeof createWorkbench>;
