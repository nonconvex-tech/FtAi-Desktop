import { createStore } from "zustand/vanilla";
import type { fileWatchService, StopFileWatch } from "@/services/file-watch.service";
import type {
  WorkspaceContentSearchFile,
  WorkspaceDirEntry,
  workspaceFilesService,
  WorkspaceSearchHit,
} from "@/services/workspace-files.service";
import { logger } from "@/lib/logger";
import { isPathWithin, remapWorktreeCwd } from "@/lib/workspace";

/** 一个目录列出的条目；读不了时为 `failed`。 */
export type DirListing = readonly WorkspaceDirEntry[] | "failed";

export interface TreeQuery {
  /** 搜文件内容，否则按文件名筛选。 */
  content: boolean;
  text: string;
  caseSensitive: boolean;
}

export interface TreeSearch {
  content: boolean;
  status: "searching" | "failed" | "done";
  names: readonly WorkspaceSearchHit[];
  files: readonly WorkspaceContentSearchFile[];
}

export interface FileTreeState {
  /** 列出过的目录；不在里面的还没读到。 */
  dirs: ReadonlyMap<string, DirListing>;
  /** 展开的目录，含暂时看不到的（上级收起了，或切分支时被移走），再出现时仍是展开的。 */
  expanded: ReadonlySet<string>;
  search: TreeSearch | null;
}

export interface FileTreeRow {
  entry: WorkspaceDirEntry;
  depth: number;
  expanded: boolean;
}

/** 树里现在能看到的行，自上而下。 */
export function fileTreeRows(
  { dirs, expanded }: Pick<FileTreeState, "dirs" | "expanded">,
  root: string,
): FileTreeRow[] {
  const rows: FileTreeRow[] = [];
  const walk = (dir: string, depth: number) => {
    const listing = dirs.get(dir);
    if (!listing || listing === "failed") return;
    for (const entry of listing) {
      const open = entry.isDir && expanded.has(entry.path);
      rows.push({ entry, depth, expanded: open });
      if (open) walk(entry.path, depth + 1);
    }
  };
  walk(root, 0);
  return rows;
}

/** 上级目录；根目录与盘符（`C:/`）保留结尾的斜杠。 */
const parentOf = (path: string) =>
  path.slice(0, path.lastIndexOf("/")).replace(/^(?:[a-z]:)?$/i, "$&/");
const childOf = (dir: string, name: string) => `${dir.replace(/\/$/, "")}/${name}`;

function sameListing(a: DirListing | undefined, b: DirListing) {
  if (a === b) return true;
  if (!a || a === "failed" || b === "failed" || a.length !== b.length) return false;
  return a.every((entry, index) => entry.path === b[index]!.path && entry.isDir === b[index]!.isDir);
}

/**
 * 工作区文件树。只在根目录挂一个监听、管整棵树，变化落在看得见的目录（根目录与展开着的）里时重新列那个目录。
 * 不给每个目录各挂一个：Windows 上被监听的目录会锁住它的上级，外层文件夹在应用内外都改不了名。
 * 收起或隐藏期间的变化不跟，重新看到时再列一次。
 */
export function createFileTree(
  files: typeof workspaceFilesService,
  watcher: Pick<typeof fileWatchService, "watch">,
  root: string,
) {
  const store = createStore<FileTreeState>(() => ({
    dirs: new Map(),
    expanded: new Set(),
    search: null,
  }));
  // `again`：列的途中又有变化，手里的结果可能已经过时，列完再列一次
  const listing = new Map<string, { again: boolean; done: Promise<void> }>(),
    searchToken = "react-tree:" + crypto.randomUUID();
  let disposed = false,
    /** 看得见的目录；树本身隐藏时为空。 */
    shown: ReadonlySet<string> = new Set(),
    stopWatching: (() => void) | undefined,
    searches = 0;

  function refresh(dir: string): Promise<void> {
    const running = listing.get(dir);
    if (running) {
      running.again = true;
      return running.done;
    }
    const job = { again: true, done: Promise.resolve() };
    listing.set(dir, job);
    job.done = (async () => {
      while (job.again && !disposed) {
        job.again = false;
        const result: DirListing = await files.listDir(root, dir).then(
          (entries) => entries.filter((entry) => !(entry.isDir && entry.name === ".git")),
          () => "failed" as const,
        );
        if (disposed || sameListing(store.getState().dirs.get(dir), result)) continue;
        store.setState((state) => ({ dirs: new Map(state.dirs).set(dir, result) }));
        follow();
      }
      listing.delete(dir);
    })();
    return job.done;
  }
  const refreshShown = () => Promise.all([...shown].map(refresh));

  /** 展开、收起或列出新内容后，重新算哪些目录看得见，新看得见的列一次。 */
  function follow() {
    if (!stopWatching) return;
    const before = shown;
    shown = new Set([
      root,
      ...fileTreeRows(store.getState(), root)
        .filter((row) => row.expanded)
        .map((row) => row.entry.path),
    ]);
    for (const dir of shown) if (!before.has(dir)) void refresh(dir);
  }

  function onChange(paths: readonly string[]) {
    // 换回树里的写法（Windows 上宿主报反斜杠）
    const changed = new Set(paths.map((path) => remapWorktreeCwd(root, root, path)));
    // 没有路径是断线重连后补发的，报根目录是系统丢了事件：都不知道具体变了哪里
    if (!changed.size || changed.has(root)) return void refreshShown();
    const parents = new Set([...changed].map(parentOf));
    for (const dir of shown) if (changed.has(dir) || parents.has(dir)) void refresh(dir);
  }

  /** 监听就位可能要几秒（macOS 上取决于系统），所以先列一次尽快显示，就位后再补一次中间的变化。 */
  function watchRoot() {
    let stopped = false,
      release: StopFileWatch | undefined;
    void watcher.watch([{ path: root, recursive: true }], onChange).then(
      (stop) => {
        if (stopped) return stop();
        release = stop;
        void refreshShown();
      },
      (error) => {
        if (!stopped) logger.warn("[react:tree] watch unavailable", { root, error });
      },
    );
    return () => {
      stopped = true;
      release?.();
    };
  }

  function setExpanded(update: (expanded: Set<string>) => void) {
    if (disposed) return;
    const expanded = new Set(store.getState().expanded);
    update(expanded);
    store.setState({ expanded });
    follow();
  }

  return {
    store,
    /** 树在界面上看得见时才读目录和监听。 */
    setVisible(next: boolean) {
      if (disposed || next === !!stopWatching) return;
      if (next) {
        stopWatching = watchRoot();
        follow();
      } else {
        stopWatching?.();
        stopWatching = undefined;
        shown = new Set();
      }
    },
    toggle(dir: string) {
      setExpanded((expanded) => void (expanded.delete(dir) || expanded.add(dir)));
    },
    expand(dir: string) {
      setExpanded((expanded) => void expanded.add(dir));
    },
    /** 展开到文件所在的目录，沿途都列出来后返回。 */
    async reveal(path: string) {
      if (path === root || !isPathWithin(root, path)) return;
      const parents: string[] = [];
      for (let dir = parentOf(path); dir !== root && isPathWithin(root, dir); dir = parentOf(dir))
        parents.unshift(dir);
      setExpanded((expanded) => parents.forEach((dir) => expanded.add(dir)));
      for (const dir of [root, ...parents])
        if (!store.getState().dirs.has(dir)) await listing.get(dir)?.done;
    },
    async refreshAll() {
      await refreshShown();
    },
    async createFile(dir: string, name: string) {
      const path = await files.createFile(root, childOf(dir, name));
      await refresh(dir);
      return path;
    },
    async createDir(dir: string, name: string) {
      const path = await files.createDir(root, childOf(dir, name));
      setExpanded((expanded) => void expanded.add(path));
      await refresh(dir);
      return path;
    },
    /** 在原来的目录里改名；展开着的文件夹改名后仍展开。 */
    async rename(path: string, name: string) {
      const dir = parentOf(path),
        moved = await files.rename(root, path, childOf(dir, name));
      setExpanded((expanded) => {
        for (const item of [...expanded])
          if (isPathWithin(path, item)) {
            expanded.delete(item);
            expanded.add(remapWorktreeCwd(path, moved, item));
          }
      });
      await refresh(dir);
      return moved;
    },
    async trash(path: string) {
      await files.trash(root, path);
      await refresh(parentOf(path));
    },
    /** 新的搜索取代上一次；传 null 退出搜索。 */
    async search(query: TreeQuery | null) {
      const id = ++searches;
      void files.cancelSearch(searchToken).catch(() => {});
      if (disposed) return;
      if (!query) return store.setState({ search: null });
      const { content, text, caseSensitive } = query,
        settle = (search: Pick<TreeSearch, "status"> & Partial<TreeSearch>) => {
          if (id === searches) store.setState({ search: { content, names: [], files: [], ...search } });
        };
      settle({ status: "searching" });
      try {
        if (content) {
          const result = await files.searchContent(root, text, {
            caseSensitive,
            cancellationToken: searchToken,
          });
          settle({ status: "done", files: result.files });
        } else {
          const hits = await files.search(root, text, searchToken);
          settle({ status: "done", names: hits.filter((hit) => !hit.isDir) });
        }
      } catch {
        settle({ status: "failed" });
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      searches += 1;
      stopWatching?.();
      void files.cancelSearch(searchToken).catch(() => {});
    },
  };
}
export type FileTree = ReturnType<typeof createFileTree>;
