import { createStore } from "zustand/vanilla";
import type {
  fileViewerService,
  FileViewSnapshot,
} from "@/services/file-viewer.service";
import type {
  workspaceFilesService,
  WorkspaceContentSearchResult,
  WorkspaceDirEntry,
  WorkspaceSearchHit,
} from "@/services/workspace-files.service";
import type { CheckedTextRead } from "@/types/host/files";
import type {
  gitService,
  GitChangeEntry,
  GitFileVersions,
  GitWorkspaceAvailability,
  GitComparisonOptions,
} from "@/services/git.service";
import type {
  fileWatchService,
  StopFileWatch,
} from "@/services/file-watch.service";
import type { documentPreviewService } from "@/services/document-preview.service";
import type {
  listFileOpenTargets,
  openFileWith,
  openWorkspace,
} from "@/services/workspace-launcher.service";
import type { WorkbenchPreferencesService } from "@/services/workbench-preferences.service";
import type { turnChangesService } from "@/services/turn-changes.service";
import type { ReactWorkspace } from "./workspace";
import type { TurnChangeSummary } from "@/types";
import type { ChangeScope } from "@/lib/change-scope";
import {
  normalizeChangeViewOptions,
  type ChangeViewOptions,
} from "@/lib/change-view-options";
import { createDisplayDiff, diffStats } from "@/lib/change-display";
import {
  gitApplyCommand,
  turnFileTexts,
  repositoryPath,
  turnFilePatch,
  type TurnFileTexts,
} from "@/lib/turn-changes";
import { displayExternalFilePath } from "@/lib/path-display";
import { isDocumentPreviewPath } from "@/lib/document-preview";
import { logger } from "@/lib/logger";
import { createLifetime } from "@/lib/lifetime";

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
export interface ReviewEntry {
  path: string;
  oldPath?: string | null;
  code: string;
  index?: number;
  raw?: GitChangeEntry;
  added?: number;
  removed?: number;
  tooLarge?: boolean;
  binary?: boolean;
  kind?: "add" | "update" | "delete";
}
export interface ReviewContext {
  sessionId: string;
  cwd: string;
  project: boolean;
  scope: ChangeScope;
  reference?: string;
  summary?: TurnChangeSummary;
  showWhitespace?: boolean;
}
export type ReviewContents = {
  diff: string;
  texts: TurnFileTexts | { kind: "unavailable" };
  versions?: GitFileVersions;
  preview?: { base64: string; mimeType: string };
};

/** 文件与审阅的 IO 资源归应用实例；组件只持有一份可销毁的读取控制器。 */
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
  // 记录含未提交审阅/评论编辑态的会话引用计数，供 PanelWorkspace LRU 保活判断（不触发 store 广播）。
  const editingReviews = new Map<string, number>();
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
    file() {
      return own(createFileReader(services));
    },
    tree(cwd: string) {
      return own(createFileTree(services.tree, cwd));
    },
    review(context: ReviewContext) {
      return own(createReview(services, context));
    },
    async document(path: string, signal: AbortSignal) {
      const controller = new AbortController(),
        abort = () => controller.abort();
      signal.addEventListener("abort", abort, { once: true });
      lifetime.signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted || lifetime.disposed) controller.abort();
      try {
        const preview = await services.documents.open(path, controller.signal);
        if (controller.signal.aborted) {
          preview.close();
          throw controller.signal.reason;
        }
        const owned = own({
          dispose: () => {
            controller.abort();
            signal.removeEventListener("abort", abort);
            lifetime.signal.removeEventListener("abort", abort);
            preview.close();
          },
        });
        return { ...preview, close: owned.dispose };
      } catch (error) {
        signal.removeEventListener("abort", abort);
        lifetime.signal.removeEventListener("abort", abort);
        throw error;
      }
    },
    scopeAvailable(id: string, cwd: string) {
      return (
        !lifetime.disposed &&
        !!workspace.getSession(id) &&
        !workspace.getSession(id)?.archived &&
        !!cwd
      );
    },
    dispose() {
      lifetime.dispose();
      sessions.clear();
      editingReviews.clear();
    },
  };
}
export type ReactWorkbench = ReturnType<typeof createWorkbench>;

function createFileReader(services: WorkbenchServices) {
  const store = createStore(() => ({
    path: "",
    snapshot: null as FileViewSnapshot | null,
    /** 供轻量代码编辑器使用的带哈希快照；二进制/媒体/超限或只读 mock 环境为 null。 */
    checked: null as CheckedTextRead | null,
    loading: false,
    error: false,
  }));
  let generation = 0,
    disposed = false;
  return {
    store,
    async load(path: string) {
      const token = ++generation;
      // 同一路径重读（刷新）时旧内容留在屏幕上，只在换文件时清空，避免内容区闪成加载态。
      store.setState((s) => ({
        path,
        snapshot: s.path === path ? s.snapshot : null,
        checked: s.path === path ? s.checked : null,
        loading: !!path && !isDocumentPreviewPath(path),
        error: false,
      }));
      if (!path || disposed || isDocumentPreviewPath(path)) return;
      try {
        const snapshot = await services.files.read(path);
        if (disposed || token !== generation) return;
        let checked: CheckedTextRead | null = null;
        if (
          snapshot.exists &&
          snapshot.isFile &&
          !snapshot.tooLarge &&
          snapshot.text !== null &&
          // 非 UTF-8 的 CSV/TSV 只读展示，避免编辑器按 UTF-8 保存时改写原编码。
          (!snapshot.textEncoding || snapshot.textEncoding === "utf-8") &&
          typeof services.files.readChecked === "function"
        ) {
          checked = await services.files.readChecked(path).catch(() => null);
          if (disposed || token !== generation) return;
        }
        store.setState({ snapshot, checked, loading: false });
      } catch (error) {
        if (!disposed && token === generation) {
          logger.warn("[react:workbench] file read failed", { path, error });
          store.setState({ error: true, loading: false });
        }
      }
    },
    /** 编辑器保存成功后原地同步最新文本、哈希与大小，避免触发整页重载闪烁。 */
    syncSaved(path: string, text: string, hash: string, sizeBytes: number) {
      if (disposed) return;
      store.setState((s) => {
        if (s.path !== path || !s.snapshot) return s;
        return {
          snapshot: { ...s.snapshot, text, sizeBytes },
          checked: s.checked
            ? { ...s.checked, text, hash, sizeBytes }
            : s.checked,
        };
      });
    },
    writeChecked(path: string, text: string, expectedHash?: string | null) {
      return services.files.writeChecked(path, text, expectedHash);
    },
    dispose() {
      disposed = true;
      generation++;
      store.setState({ snapshot: null, checked: null, loading: false });
    },
  };
}

/** 搜索 token 每个树独立；切工作区/关标签时既中止宿主搜索，也使已回来的 Promise 失效。 */
function createFileTree(service: WorkbenchServices["tree"], cwd: string) {
  const store = createStore(() => ({
    dirs: new Map<string, readonly WorkspaceDirEntry[]>(),
    expanded: new Set<string>(),
    loading: new Set<string>(),
    failed: new Set<string>(),
    query: "",
    hits: [] as WorkspaceSearchHit[],
    searching: false,
    searchFailed: false,
    contentQuery: "",
    contentResult: null as WorkspaceContentSearchResult | null,
    contentSearching: false,
    contentSearchFailed: false,
  }));
  const pending = new Map<string, Promise<void>>(),
    token = "react-tree:" + crypto.randomUUID(),
    contentToken = "react-tree-content:" + crypto.randomUUID();
  let disposed = false,
    visible = false,
    queryVersion = 0,
    contentVersion = 0,
    watchSeq = 0,
    watchedKey = "",
    stopWatch: StopFileWatch | undefined;

  function parentDirOf(path: string): string {
    const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
    const idx = normalized.lastIndexOf("/");
    return idx > 0 ? normalized.slice(0, idx) : cwd;
  }

  async function syncWatch() {
    if (disposed || !visible || !cwd || typeof service.watchDirs !== "function") {
      watchedKey = "";
      void stopWatch?.();
      stopWatch = undefined;
      return;
    }
    const dirs = [cwd, ...store.getState().expanded].sort();
    const key = dirs.join("\0");
    if (key === watchedKey && stopWatch) return;
    watchedKey = key;
    const ticket = ++watchSeq;
    void stopWatch?.();
    stopWatch = undefined;
    try {
      const release = await service.watchDirs(dirs, (changedDirs) => {
        if (disposed || !visible || ticket !== watchSeq) return;
        for (const dir of changedDirs) void load(dir);
      });
      if (disposed || !visible || ticket !== watchSeq) {
        void release();
      } else {
        stopWatch = release;
      }
    } catch (error) {
      if (!disposed && ticket === watchSeq) {
        watchedKey = "";
        logger.warn("[react:tree] watch unavailable", { cwd, error });
      }
    }
  }

  async function load(dir = cwd) {
    if (disposed || !cwd) return;
    const existing = pending.get(dir);
    if (existing) return existing;
    const task = (async () => {
      store.setState((s) => ({
        loading: new Set(s.loading).add(dir),
        failed: new Set([...s.failed].filter((p) => p !== dir)),
      }));
      try {
        const entries = await service.listDir(cwd, dir);
        if (!disposed)
          store.setState((s) => ({ dirs: new Map(s.dirs).set(dir, entries) }));
      } catch {
        if (!disposed)
          store.setState((s) => ({ failed: new Set(s.failed).add(dir) }));
      } finally {
        if (!disposed)
          store.setState((s) => ({
            loading: new Set([...s.loading].filter((p) => p !== dir)),
          }));
      }
    })().finally(() => pending.delete(dir));
    pending.set(dir, task);
    return task;
  }
  return {
    store,
    load,
    setVisible(next: boolean) {
      if (disposed || visible === next) return;
      visible = next;
      void syncWatch();
    },
    async toggle(dir: string) {
      if (disposed) return;
      const expanded = new Set(store.getState().expanded);
      if (expanded.delete(dir)) {
        store.setState({ expanded });
        void syncWatch();
        return;
      }
      expanded.add(dir);
      store.setState({ expanded });
      void syncWatch();
      if (!store.getState().dirs.has(dir) || store.getState().failed.has(dir))
        await load(dir);
    },
    async reveal(path: string) {
      if (!path.startsWith(cwd.replace(/\/$/, "") + "/")) return;
      // 已成功加载过的目录直接复用缓存，避免切回标签或面板展宽时沿路径重复发起 listDir RPC 与多余状态写入。
      const ensureLoaded = async (dir: string) => {
        const current = store.getState();
        if (current.dirs.has(dir) && !current.failed.has(dir)) return;
        await load(dir);
      };
      await ensureLoaded(cwd);
      let dir = cwd.replace(/\/$/, "");
      let changedExpanded = false;
      for (const part of path
        .slice(dir.length + 1)
        .split("/")
        .slice(0, -1)) {
        if (disposed) return;
        dir += "/" + part;
        if (!store.getState().expanded.has(dir)) {
          changedExpanded = true;
          store.setState((s) => ({ expanded: new Set(s.expanded).add(dir) }));
        }
        await ensureLoaded(dir);
      }
      if (changedExpanded) void syncWatch();
    },
    async search(query: string) {
      const version = ++queryVersion;
      void service.cancelSearch(token).catch(() => {});
      store.setState({
        query,
        hits: [],
        searching: !!query.trim(),
        searchFailed: false,
      });
      if (!query.trim() || disposed) return;
      try {
        const hits = await service.search(cwd, query, token);
        if (!disposed && version === queryVersion)
          store.setState({
            hits: hits.filter((hit) => !hit.isDir),
            searching: false,
          });
      } catch {
        if (!disposed && version === queryVersion)
          store.setState({ searching: false, searchFailed: true });
      }
    },
    async searchContent(query: string, caseSensitive = false) {
      const version = ++contentVersion;
      void service.cancelSearch(contentToken).catch(() => {});
      store.setState({
        contentQuery: query,
        contentResult: null,
        contentSearching: !!query.trim(),
        contentSearchFailed: false,
      });
      if (!query.trim() || disposed || typeof service.searchContent !== "function")
        return;
      try {
        const result = await service.searchContent(cwd, query, {
          caseSensitive,
          cancellationToken: contentToken,
        });
        if (!disposed && version === contentVersion) {
          store.setState({
            contentResult: result,
            contentSearching: false,
          });
        }
      } catch {
        if (!disposed && version === contentVersion) {
          store.setState({
            contentSearching: false,
            contentSearchFailed: true,
          });
        }
      }
    },
    async createFile(path: string) {
      const created = await service.createFile(cwd, path);
      await load(parentDirOf(created));
      return created;
    },
    async createDir(path: string) {
      const created = await service.createDir(cwd, path);
      const parent = parentDirOf(created);
      store.setState((s) => ({ expanded: new Set(s.expanded).add(created) }));
      await load(parent);
      await load(created);
      void syncWatch();
      return created;
    },
    async rename(from: string, to: string) {
      const moved = await service.rename(cwd, from, to);
      const fromParent = parentDirOf(from);
      const toParent = parentDirOf(moved);
      await load(fromParent);
      if (toParent !== fromParent) await load(toParent);
      return moved;
    },
    async trash(path: string) {
      await service.trash(cwd, path);
      const parent = parentDirOf(path);
      store.setState((s) => {
        const expanded = new Set([...s.expanded].filter((d) => d !== path && !d.startsWith(path + "/")));
        const dirs = new Map(s.dirs);
        for (const key of [...dirs.keys()]) {
          if (key === path || key.startsWith(path + "/")) dirs.delete(key);
        }
        return { expanded, dirs };
      });
      await load(parent);
      void syncWatch();
    },
    async refreshAll() {
      const targets = [cwd, ...store.getState().expanded];
      await Promise.all(targets.map((dir) => load(dir)));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      visible = false;
      queryVersion++;
      contentVersion++;
      watchSeq++;
      void stopWatch?.();
      stopWatch = undefined;
      void service.cancelSearch(token).catch(() => {});
      void service.cancelSearch(contentToken).catch(() => {});
      pending.clear();
    },
  };
}

function sameReviewTexts(
  a: ReviewContents["texts"],
  b: ReviewContents["texts"],
) {
  if (a.kind !== b.kind) return false;
  if (a.kind !== "text" || b.kind !== "text") return true;
  return a.before === b.before && a.after === b.after;
}

function sameReviewVersionSide(
  a?: GitFileVersions["old"],
  b?: GitFileVersions["old"],
) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.exists === b.exists &&
    a.tooLarge === b.tooLarge &&
    a.text === b.text &&
    a.base64 === b.base64 &&
    a.mimeType === b.mimeType
  );
}

function sameReviewContents(a: ReviewContents | undefined, b: ReviewContents) {
  if (!a) return false;
  return (
    a.diff === b.diff &&
    sameReviewTexts(a.texts, b.texts) &&
    a.preview?.base64 === b.preview?.base64 &&
    a.preview?.mimeType === b.preview?.mimeType &&
    sameReviewVersionSide(a.versions?.old, b.versions?.old) &&
    sameReviewVersionSide(a.versions?.new, b.versions?.new)
  );
}

function sameReviewEntries(
  a: readonly ReviewEntry[],
  b: readonly ReviewEntry[],
) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!,
      y = b[i]!;
    if (
      x.path !== y.path ||
      x.oldPath !== y.oldPath ||
      x.code !== y.code ||
      x.added !== y.added ||
      x.removed !== y.removed ||
      x.index !== y.index ||
      x.raw?.staged !== y.raw?.staged ||
      x.raw?.unstaged !== y.raw?.unstaged ||
      x.raw?.untracked !== y.raw?.untracked
    )
      return false;
  }
  return true;
}

/** 每个审阅标签有独立分页/代际；监听只在可见时建立，取消后的旧 ready 也必须立刻释放。 */
function createReview(services: WorkbenchServices, context: ReviewContext) {
  const store = createStore(() => ({
    entries: [] as ReviewEntry[],
    total: 0,
    treeEntries: [] as ReviewEntry[],
    treeNext: null as number | null,
    treeLoading: false,
    nextOffset: null as number | null,
    loading: false,
    error: "",
    /** 最近一次操作成功的提示；新操作开始时清空。 */
    notice: "",
    /** 比对为空时宿主给出的原因（如没有提交、没有基准分支），空态优先显示。 */
    emptyReason: "",
    /** Git 返回的路径相对仓库根；cwd 可能是仓库的子目录。 */
    repoRoot: "",
    availability: null as GitWorkspaceAvailability | null,
    references: null as GitComparisonOptions | null,
    contents: new Map<string, ReviewContents>(),
    /** 按路径增量维护的单文件增删统计，写入 contents 时仅算当前这一份 diff，避免顶层 O(F^2) 重算。 */
    stats: new Map<string, { added: number; removed: number }>(),
    pending: new Set<string>(),
    /** 按路径保留 diff 读取失败的原因，面板错误卡片显示它。 */
    contentErrors: new Map<string, string>(),
    busy: false,
    branch: "",
    /** 宿主实际解析出的对比基准（分支名、HEAD 或提交短标签），供顶栏胶囊展示。 */
    resolvedReference: "",
  }));
  let disposed = false,
    generation = 0,
    watching = 0,
    stop: StopFileWatch | undefined,
    visible = false,
    refreshPending = false,
    treeRequest = 0;
  const requests = new Map<string, Promise<void>>();
  // 刷新时保留已有 diff 内容做 stale-while-revalidate，只标记待后台核验的路径，
  // 避免切回首页时清空 contents 导致全部文件 DiffContent 卸载重建与 O(N^2) 重渲染。
  const stalePaths = new Set<string>();
  const current = () => !disposed;
  async function load(entry: ReviewEntry) {
    if (disposed) return;
    const hasCached = store.getState().contents.has(entry.path);
    const revalidating = hasCached && stalePaths.has(entry.path);
    if (hasCached && !revalidating) return;
    const existing = requests.get(entry.path);
    if (existing) return existing;
    const token = generation;
    // 已有缓存做静默后台核验时不改写 pending 集合，避免 20 个文件各自触发两轮无关状态广播。
    if (!revalidating) {
      store.setState((s) => {
        const contentErrors = new Map(s.contentErrors);
        contentErrors.delete(entry.path);
        return { pending: new Set(s.pending).add(entry.path), contentErrors };
      });
    }
    let request!: Promise<void>;
    request = Promise.resolve().then(async () => {
      try {
        let texts: ReviewContents["texts"],
          diff: string,
          versions: GitFileVersions | undefined,
          preview: ReviewContents["preview"];
        if (context.scope === "lastTurn") {
          const contents =
            context.summary &&
            entry.index !== undefined &&
            !entry.tooLarge &&
            !entry.binary
              ? await services.changes.contents(context.summary, entry.index)
              : null;
          texts = entry.tooLarge
            ? { kind: "oversized" }
            : entry.binary
              ? { kind: "binary" }
              : contents
                ? turnFileTexts(contents)
                : { kind: "unavailable" };
          if (texts.kind !== "text" && entry.kind !== "delete")
            preview = await services.changes.preview(
              displayExternalFilePath(entry.path, context.summary?.cwd),
            );
          diff =
            texts.kind === "text"
              ? createDisplayDiff(
                  entry.path,
                  texts.before ?? "",
                  texts.after ?? "",
                  !!context.showWhitespace,
                )
              : "";
        } else {
          const gitScope = context.scope as "branch" | "uncommitted" | "commit";
          const values = await Promise.all([
            services.git.comparisonDiff(
              context.cwd,
              entry.path,
              gitScope,
              context.reference,
              entry.oldPath,
              !context.showWhitespace,
            ),
            services.git.fileVersions(
              context.cwd,
              entry.path,
              gitScope,
              context.reference,
              entry.oldPath,
            ),
          ]);
          diff = values[0];
          versions = values[1];
          texts =
            versions.old.tooLarge || versions.new.tooLarge
              ? { kind: "oversized" }
              : (versions.old.exists && versions.old.text === null) ||
                  (versions.new.exists && versions.new.text === null)
                ? { kind: "binary" }
                : {
                    kind: "text",
                    before: versions.old.exists ? versions.old.text : null,
                    after: versions.new.exists ? versions.new.text : null,
                  };
        }
        if (current() && generation === token) {
          stalePaths.delete(entry.path);
          const nextContent: ReviewContents = {
            texts,
            diff,
            versions,
            preview,
          };
          const prev = store.getState().contents.get(entry.path);
          // 内容完全一致时直接复用原引用，跳过 React 更新与 DiffContent 重排。
          if (!sameReviewContents(prev, nextContent) || store.getState().contentErrors.has(entry.path)) {
            const nextStat = diffStats(diff);
            store.setState((s) => {
              const contentErrors = s.contentErrors.has(entry.path)
                ? new Map(s.contentErrors)
                : s.contentErrors;
              if (contentErrors !== s.contentErrors) contentErrors.delete(entry.path);
              const prevStat = s.stats.get(entry.path);
              const stats =
                prevStat &&
                prevStat.added === nextStat.added &&
                prevStat.removed === nextStat.removed
                  ? s.stats
                  : new Map(s.stats).set(entry.path, nextStat);
              return {
                contents: new Map(s.contents).set(entry.path, nextContent),
                stats,
                contentErrors,
              };
            });
          }
        }
      } catch (error) {
        if (current() && generation === token) {
          stalePaths.delete(entry.path);
          logger.warn("[react:review] diff failed", {
            cwd: context.cwd,
            path: entry.path,
            error,
          });
          store.setState((s) => ({
            contentErrors: new Map(s.contentErrors).set(
              entry.path,
              error instanceof Error ? error.message : String(error),
            ),
          }));
        }
      } finally {
        if (current() && generation === token && store.getState().pending.has(entry.path))
          store.setState((s) => ({
            pending: new Set([...s.pending].filter((p) => p !== entry.path)),
          }));
        if (requests.get(entry.path) === request) requests.delete(entry.path);
      }
    });
    requests.set(entry.path, request);
    return request;
  }
  async function loadTree(more = false) {
    if (disposed || (more && store.getState().treeLoading)) return;
    const ticket = ++treeRequest,
      token = generation,
      offset = more ? store.getState().treeNext : 0;
    if (offset === null) return;
    store.setState({ treeLoading: true });
    try {
      let entries: ReviewEntry[], next: number | null;
      if (context.scope === "lastTurn") {
        const all = context.summary?.files ?? [];
        entries = all.slice(offset, offset + 50).map((file, index) => ({
          ...file,
          index: offset + index,
          code: file.kind === "add" ? "A" : file.kind === "delete" ? "D" : "M",
        }));
        next = offset + 50 < all.length ? offset + 50 : null;
      } else if (context.project && store.getState().availability?.available) {
        const page = await services.git.comparisonStatusPage(
          context.cwd,
          context.scope as "branch" | "uncommitted" | "commit",
          context.reference,
          offset,
          50,
        );
        entries = page.changes.map((entry) => ({
          path: entry.path,
          oldPath: entry.oldPath,
          code: entry.status,
        }));
        next = page.nextOffset;
      } else {
        entries = [];
        next = null;
      }
      if (!disposed && ticket === treeRequest && token === generation)
        store.setState((state) => {
          const nextEntries = more
            ? [
                ...state.treeEntries,
                ...entries.filter(
                  (entry) =>
                    !state.treeEntries.some((old) => old.path === entry.path),
                ),
              ]
            : entries;
          if (!more && sameReviewEntries(state.treeEntries, nextEntries) && state.treeNext === next)
            return state;
          return {
            treeEntries: nextEntries,
            treeNext: next,
          };
        });
    } catch (error) {
      if (!disposed && ticket === treeRequest)
        logger.warn("[react:review] tree list unavailable", {
          cwd: context.cwd,
          error,
        });
    } finally {
      if (!disposed && ticket === treeRequest)
        store.setState({ treeLoading: false });
    }
  }
  /**
   * @param changed 只核验这些路径（相对仓库根）下已加载的 diff；不给时核验全部。文件监听据变化的路径给出，
   *   一批变化只重读落在里面的文件，不对每个已加载文件都重发 git diff 与读两侧全文。
   */
  async function refresh(more = false, changed?: ReadonlySet<string>) {
    if (
      disposed ||
      store.getState().loading ||
      (!more && store.getState().busy)
    ) {
      refreshPending ||= !more;
      return;
    }
    const token = more ? generation : ++generation;
    const hasExisting = !more && store.getState().entries.length > 0;
    if (!more) {
      requests.clear();
      // 保留已有 contents 与 DiffContent DOM，只把已加载路径标记为待后台核验，
      // 切回首页或文件监听刷新时无闪烁、无全量卸载重建。
      stalePaths.clear();
      const touched = (path: string) => !changed || [...changed].some(prefix => path === prefix || path.startsWith(prefix + "/"));
      for (const path of store.getState().contents.keys()) if (touched(path)) stalePaths.add(path);
      if (store.getState().pending.size > 0 || store.getState().contentErrors.size > 0) {
        store.setState({
          pending: new Set(),
          contentErrors: new Map(),
        });
      }
    }
    // 已有内容时的静默刷新不切 loading=true（避免顶部按钮/加载态闪烁及额外整面板重渲染），
    // 首次加载或分页续载仍按原语义设置 loading=true。
    if (!hasExisting || more) store.setState({ loading: true, error: "" });
    else if (store.getState().error) store.setState({ error: "" });
    try {
      if (context.scope === "lastTurn") {
        const all = context.summary?.files ?? [],
          limit = (more ? store.getState().entries.length : 0) + 20;
        const nextEntries = all.slice(0, limit).map((file, index) => ({
          ...file,
          index,
          code:
            file.kind === "add" ? "A" : file.kind === "delete" ? "D" : "M",
        }));
        store.setState((s) => ({
          entries: !more && sameReviewEntries(s.entries, nextEntries) ? s.entries : nextEntries,
          total: all.length,
          nextOffset: limit < all.length ? limit : null,
        }));
      } else if (context.project && context.cwd) {
        const availability = await services.git.probe(context.cwd);
        if (!current() || token !== generation) return;
        const prevAvail = store.getState().availability;
        const availChanged =
          !prevAvail ||
          prevAvail.available !== availability.available ||
          prevAvail.canInitialize !== availability.canInitialize ||
          prevAvail.repoRoot !== availability.repoRoot ||
          prevAvail.reason !== availability.reason ||
          prevAvail.reasonCode !== availability.reasonCode;
        if (availChanged) store.setState({ availability });
        if (!availability.available) {
          stalePaths.clear();
          store.setState({ entries: [], total: 0, nextOffset: null, contents: new Map(), stats: new Map() });
          return;
        }
        const offset = more ? store.getState().nextOffset : 0;
        if (offset === null) return;
        const page = await services.git.comparisonStatusPage(
          context.cwd,
          context.scope as "branch" | "uncommitted" | "commit",
          context.reference,
          offset,
          20,
        );
        if (!current() || token !== generation) return;
        const entries = page.changes.map((entry) => ({
          path: entry.path,
          oldPath: entry.oldPath,
          code: entry.status,
        }));
        const nextEmptyReason = page.message ?? "";
        const nextResolvedReference = page.reference ?? "";
        store.setState((s) => {
          const nextEntries = more
            ? [
                ...s.entries,
                ...entries.filter(
                  (e) => !s.entries.some((old) => old.path === e.path),
                ),
              ]
            : entries;
          const entriesUnchanged = !more && sameReviewEntries(s.entries, nextEntries);
          // 清理已从变更列表消失的路径缓存，保留仍在列表内的路径。
          let nextContents = s.contents;
          let nextStats = s.stats;
          if (!more && (s.contents.size > 0 || s.stats.size > 0)) {
            const validPaths = new Set(nextEntries.map((e) => e.path));
            for (const cachedPath of s.contents.keys()) {
              if (!validPaths.has(cachedPath)) {
                if (nextContents === s.contents) nextContents = new Map(s.contents);
                nextContents.delete(cachedPath);
                stalePaths.delete(cachedPath);
              }
            }
            for (const statPath of s.stats.keys()) {
              if (!validPaths.has(statPath)) {
                if (nextStats === s.stats) nextStats = new Map(s.stats);
                nextStats.delete(statPath);
              }
            }
          }
          if (
            entriesUnchanged &&
            nextContents === s.contents &&
            nextStats === s.stats &&
            s.repoRoot === page.repoRoot &&
            s.emptyReason === nextEmptyReason &&
            s.total === page.total &&
            s.nextOffset === page.nextOffset &&
            s.branch === page.branch &&
            s.resolvedReference === nextResolvedReference
          )
            return s;
          return {
            repoRoot: page.repoRoot,
            emptyReason: nextEmptyReason,
            entries: entriesUnchanged ? s.entries : nextEntries,
            contents: nextContents,
            stats: nextStats,
            total: page.total,
            nextOffset: page.nextOffset,
            branch: page.branch,
            resolvedReference: nextResolvedReference,
          };
        });
      } else {
        stalePaths.clear();
        store.setState({ entries: [], total: 0, nextOffset: null, contents: new Map(), stats: new Map() });
      }
    } catch (error) {
      if (current() && token === generation)
        store.setState({
          error: error instanceof Error ? error.message : String(error),
        });
    } finally {
      if (current() && token === generation) {
        if (store.getState().loading) store.setState({ loading: false });
        if (!more) {
          void loadTree();
          // 对仍留在列表里的已缓存文件在后台静默核验，只在内容真实变化时更新对应文件。
          if (visible && stalePaths.size > 0) {
            for (const entry of store.getState().entries) {
              if (stalePaths.has(entry.path)) void load(entry);
            }
          }
        }
        if (refreshPending && visible) {
          (refreshPending = false), (treeRequest = 0);
          void refresh();
        }
      }
    }
  }
  /**
   * 一批变化里落在仓库工作区内的相对路径；需要全部核验时返回 undefined：重开监听后补发的空通知（期间的变化无从得知）、
   * .git 里的索引或引用变化（暂存、提交、切分支会改所有文件的 diff）、以及对应不到仓库根下的路径（如大小写不同的 Windows 路径）。
   * .git 里其余的变化（对象、日志）不影响 diff，忽略。
   */
  function changedInRepo(paths: readonly string[]): ReadonlySet<string> | undefined {
    const root = store.getState().repoRoot.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!paths.length || !root) return undefined;
    const changed = new Set<string>();
    for (const raw of paths) {
      const path = raw.replace(/\\/g, "/");
      if (!path.startsWith(root + "/")) return undefined;
      const relative = path.slice(root.length + 1);
      if (relative === ".git" || relative.startsWith(".git/")) {
        if (/^\.git\/(index|HEAD|refs\/|packed-refs|MERGE_HEAD|REBASE_)/.test(relative) || relative === ".git") return undefined;
        continue;
      }
      changed.add(relative);
    }
    return changed;
  }
  async function setVisible(value: boolean) {
    visible = value;
    const ticket = ++watching;
    void stop?.();
    stop = undefined;
    if (!value || disposed || context.scope === "lastTurn" || !context.project)
      return;
    await refresh();
    const paths = store.getState().availability?.watchPaths;
    if (!paths?.length || disposed || ticket !== watching) return;
    try {
      const release = await services.watch.watch(
        paths.map((path) => ({ path, recursive: true })),
        (changedPaths) => {
          if (visible && !disposed && ticket === watching) {
            // 忙时只记下要补刷，补刷按全部核验，不会漏掉期间的变化。
            if (store.getState().busy || store.getState().loading)
              refreshPending = true;
            else void refresh(false, changedInRepo(changedPaths));
          }
        },
      );
      if (disposed || ticket !== watching) void release();
      else stop = release;
    } catch (error) {
      if (current() && ticket === watching)
        logger.warn("[react:review] watch unavailable", {
          cwd: context.cwd,
          error,
        });
    }
  }
  async function mutate(
    action: "discard" | "initialize",
    entry?: ReviewEntry,
  ) {
    // 变更面板不再内置 Git 暂存与提交，只保留初始化仓库与工作树单文件还原。
    const canDiscard =
      context.scope === "branch" || context.scope === "uncommitted";
    if (
      !current() ||
      !visible ||
      !context.project ||
      store.getState().busy ||
      store.getState().loading ||
      (action === "discard" &&
        (!canDiscard || !entry || entry.raw?.untracked || entry.code === "?"))
    )
      return false;
    store.setState({ busy: true, error: "", notice: "" });
    try {
      const result =
        action === "discard"
          ? await services.git.discard(context.cwd, entry!.path, true)
          : await services.git.initialize(context.cwd);
      if (current()) store.setState({ notice: result.message });
      return current();
    } catch (error) {
      if (current())
        store.setState({
          error: error instanceof Error ? error.message : String(error),
        });
      return false;
    } finally {
      if (current()) {
        store.setState({ busy: false });
        if (visible) await refresh();
      }
    }
  }
  return {
    store,
    context,
    loadTree,
    refresh,
    load,
    setVisible,
    mutate,
    /** 读取提交与分支；失败只让 references 保持为空，由子菜单显示失败态，不占 Git 视图的错误卡片。 */
    async references() {
      try {
        const references = await services.git.comparisonOptions(context.cwd);
        if (current()) store.setState({ references });
      } catch (error) {
        logger.warn("[react:review] references unavailable", {
          cwd: context.cwd,
          error,
        });
      }
    },
    async patch() {
      if (context.scope !== "lastTurn")
        return services.git.patch(
          context.cwd,
          context.scope,
          context.reference,
        );
      if (!context.summary) return "";
      const summary = context.summary,
        result = await Promise.all(
          summary.files.map(async (file, index) => {
            const contents = await services.changes.contents(summary, index);
            const texts = contents && turnFileTexts(contents),
              path = repositoryPath(summary, file.path),
              oldPath = repositoryPath(summary, file.oldPath ?? file.path);
            return texts?.kind === "text" && path && oldPath
              ? turnFilePatch(oldPath, path, texts.before, texts.after)
              : "";
          }),
        );
      return result.join("");
    },
    absolute(path: string) {
      return displayExternalFilePath(
        path,
        context.scope === "lastTurn"
          ? context.summary?.cwd
          : store.getState().repoRoot || context.cwd,
      );
    },
    applyCommand: gitApplyCommand,
    dispose() {
      if (disposed) return;
      disposed = true;
      generation++;
      watching++;
      void stop?.();
      stop = undefined;
      requests.clear();
    },
  };
}
export type FileReader = ReturnType<typeof createFileReader>;
export type FileTree = ReturnType<typeof createFileTree>;
export type ReviewController = ReturnType<typeof createReview>;
