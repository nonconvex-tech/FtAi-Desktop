import { createStore } from "zustand/vanilla";
import type {
  GitFileVersions,
  gitService,
  GitWorkspaceAvailability,
} from "@/services/git.service";
import type { turnChangesService } from "@/services/turn-changes.service";
import type { TurnChangeSummary } from "@/types";
import type { ChangeScope } from "@/lib/change-scope";
import { createDisplayDiff, diffStats } from "@/lib/change-display";
import {
  gitApplyCommand,
  repositoryPath,
  turnFilePatch,
  turnFileTexts,
  type TurnFileTexts,
} from "@/lib/turn-changes";
import {
  displayExternalFilePath,
  displayFilePath,
  isFilePathOutsideRoots,
} from "@/lib/path-display";
import { rerunnable } from "@/lib/rerun";
import { isAdditionCode } from "@/lib/review-tree";
import { logger } from "@/lib/logger";
import type { RangeDrafts } from "./comment-drafts";
import { followFiles, type FileWatcher } from "./follow-files";

export interface ReviewServices {
  git: typeof gitService;
  changes: typeof turnChangesService;
  watch: FileWatcher;
}

/** 对比什么。换了任何一项就是另一个审阅，折叠、已查看等都重新开始。 */
export interface ReviewContext {
  cwd: string;
  scope: ChangeScope;
  /** 分支或提交；没给时由宿主取默认分支、最近一次提交。 */
  reference?: string;
  /** 「上一轮」的改动记录；这一轮没有改动时没有。 */
  summary?: TurnChangeSummary;
}

export interface ReviewEntry {
  path: string;
  oldPath?: string | null;
  code: string;
  /** 「上一轮」才有：在这一轮记录里的下标与记录里的统计。 */
  index?: number;
  added?: number;
  removed?: number;
  tooLarge?: boolean;
  binary?: boolean;
  kind?: "add" | "update" | "delete";
}

export interface ReviewContents {
  diff: string;
  texts: TurnFileTexts | { kind: "unavailable" };
  /** 图片与 PDF 的当前内容；已删除的是删除前的。 */
  preview?: { base64: string; mimeType: string };
  /** 读的时候是否显示空白差异，`diff` 随它不同。 */
  showWhitespace: boolean;
}

/** 一个文件读到的差异。更新途中与读取失败时，之前读到的内容还在。 */
export interface ReviewFile {
  contents?: ReviewContents;
  added: number;
  removed: number;
  /** 最近一次读取失败的原因。 */
  error: string;
}

export interface ReviewState {
  entries: readonly ReviewEntry[];
  total: number;
  /** `entries` 已经是全部；文件极多时先读前面的，由 `more()` 接着读。 */
  complete: boolean;
  files: ReadonlyMap<string, ReviewFile>;
  /** 第一份列表还没读到。 */
  loading: boolean;
  /** 列表读取失败的原因。 */
  error: string;
  availability: GitWorkspaceAvailability | null;
  /** 没有可比对象时宿主给出的原因（如没有提交、没有基准分支）。 */
  emptyReason: string;
  /** Git 返回的路径相对仓库根；工作目录可能是仓库的子目录。 */
  repoRoot: string;
  branch: string;
  /** 宿主实际解析出的对比基准（分支名、HEAD 或提交短标签）。 */
  resolvedReference: string;
  busy: boolean;
  /** 最近一次操作（还原、初始化）的结果；新操作开始时清空。 */
  outcome: { ok: boolean; message: string } | null;
  collapsed: ReadonlySet<string>;
  /** 标为已查看的文件；它自己的差异变了就取消。 */
  viewed: ReadonlySet<string>;
  /** 文件列表里选中的（绝对路径）。 */
  selected?: string;
  /** 要滚到的文件，滚到后清空；`alone` 时其余文件都收起。 */
  target: { path: string; alone: boolean } | null;
}

/** 宿主单页的上限。宿主每次都算出完整列表再切页，要小了只会多跑几遍 git。 */
const LIST_PAGE_SIZE = 200;
/** 同时读几个文件的差异。每个文件要跑十来次 git，标了很多「已查看」时一起重读会挤满进程。 */
const MAX_READS = 8;

const errorText = (error: unknown) =>
  (error instanceof Error && error.message) || String(error);

/** 路径本身或它的某个上级在集合里。 */
function touches(changed: ReadonlySet<string>, path: string) {
  for (let part = path; part; part = part.slice(0, Math.max(0, part.lastIndexOf("/"))))
    if (changed.has(part)) return true;
  return false;
}

/**
 * 一批变化里落在仓库工作区内的相对路径；不知道具体变了什么、需要全部核对时返回 undefined：空通知、
 * .git 里的索引或引用变化（暂存、提交、切分支会改所有文件的差异）、以及对应不到仓库根下的路径（如大小写不同的 Windows 路径）。
 * .git 里其余的变化（对象、日志）不影响差异，忽略。
 */
export function changedInRepository(
  paths: readonly string[],
  repoRoot: string,
): ReadonlySet<string> | undefined {
  const root = repoRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!paths.length || !root) return undefined;
  const changed = new Set<string>();
  for (const raw of paths) {
    const path = raw.replace(/\\/g, "/");
    if (!path.startsWith(root + "/")) return undefined;
    const relative = path.slice(root.length + 1);
    if (/^\.git(\/|$)/.test(relative)) {
      if (/^\.git($|\/(index|HEAD|refs\/|packed-refs|MERGE_HEAD|REBASE_))/.test(relative))
        return undefined;
      continue;
    }
    changed.add(relative);
  }
  return changed;
}

function turnEntries(files: TurnChangeSummary["files"]): ReviewEntry[] {
  return files.map((file, index) => ({
    ...file,
    index,
    code: file.kind === "add" ? "A" : file.kind === "delete" ? "D" : "M",
  }));
}

const sameEntry = (a: ReviewEntry, b: ReviewEntry) =>
  a.path === b.path && a.oldPath === b.oldPath && a.code === b.code;

const sameAvailability = (a: GitWorkspaceAvailability | null, b: GitWorkspaceAvailability) =>
  !!a &&
  (["available", "canInitialize", "repoRoot", "reason"] as const).every((key) => a[key] === b[key]);

/** 两次读到的是不是同一份改动。只换了「隐藏空白」选项时差异文本不同，改动没变。 */
function sameChange(a: ReviewContents, b: ReviewContents) {
  if (a.texts.kind === "text" && b.texts.kind === "text")
    return a.texts.before === b.texts.before && a.texts.after === b.texts.after;
  return (
    a.texts.kind === b.texts.kind &&
    a.preview?.base64 === b.preview?.base64 &&
    (a.diff === b.diff || a.showWhitespace !== b.showWhitespace)
  );
}

function without(set: ReadonlySet<string>, path: string): ReadonlySet<string> {
  if (!set.has(path)) return set;
  const next = new Set(set);
  next.delete(path);
  return next;
}

/** 文件头与概览里的增删行数：「上一轮」用记录里的，其余读到差异后才有。 */
export function reviewStat(entry: ReviewEntry, files: ReviewState["files"]) {
  const file = files.get(entry.path);
  return {
    added: entry.added ?? file?.added ?? 0,
    removed: entry.removed ?? file?.removed ?? 0,
  };
}

let reviews = 0;

function versionTexts({ old, new: current }: GitFileVersions): ReviewContents["texts"] {
  if (old.tooLarge || current.tooLarge) return { kind: "oversized" };
  if ([old, current].some((side) => side.exists && side.text === null)) return { kind: "binary" };
  return {
    kind: "text",
    before: old.exists ? old.text : null,
    after: current.exists ? current.text : null,
  };
}

function versionPreview({ old, new: current }: GitFileVersions): ReviewContents["preview"] {
  const { base64, mimeType } = current.exists ? current : old;
  return base64 && mimeType ? { base64, mimeType } : undefined;
}

/**
 * 一个对比范围的审阅：改动文件的列表，与界面要看的文件各自的差异。
 * 面板可见时跟着磁盘变化更新，更新途中一直保留旧内容。
 */
export function createReview(
  services: ReviewServices,
  context: ReviewContext,
  /** 在这个范围里没写完的评论。 */
  drafts: RangeDrafts,
  options: { showWhitespace: boolean },
) {
  const { git, changes } = services,
    // 「上一轮」读记录里的快照，不会再变
    turn = context.scope === "lastTurn",
    gitScope = context.scope as Exclude<ChangeScope, "lastTurn">,
    turnFiles = context.summary?.files ?? [];
  const store = createStore<ReviewState>(() => ({
    entries: turn ? turnEntries(turnFiles) : [],
    total: turn ? turnFiles.length : 0,
    complete: true,
    files: new Map(),
    loading: !turn,
    error: "",
    availability: null,
    emptyReason: "",
    repoRoot: "",
    branch: "",
    resolvedReference: "",
    busy: false,
    outcome: null,
    collapsed: new Set(),
    viewed: new Set(),
    target: null,
  }));
  /** 界面上正展开着、要看差异的文件。 */
  const wanted = new Set<string>();
  /** 手里的差异可能过时、要重读的文件。只有真的重读时才去掉，中途丢了哪次结果都还会再读。 */
  const stale = new Set<string>();
  const reading = new Map<string, Promise<void>>();
  let visible = false,
    pages = 1,
    { showWhitespace } = options,
    stopWatching: (() => void) | undefined;

  const absolute = (path: string) =>
    displayExternalFilePath(
      path,
      turn ? context.summary?.cwd : store.getState().repoRoot || context.cwd,
    );
  const entryOf = (path: string) => store.getState().entries.find((entry) => entry.path === path);

  async function readContents(entry: ReviewEntry): Promise<ReviewContents> {
    const { path, oldPath } = entry,
      spaces = { showWhitespace };
    if (!turn) {
      const [diff, versions] = await Promise.all([
        git.comparisonDiff(context.cwd, path, gitScope, context.reference, oldPath, !showWhitespace),
        git.fileVersions(context.cwd, path, gitScope, context.reference, oldPath),
      ]);
      return {
        ...spaces,
        diff,
        texts: versionTexts(versions),
        preview: versionPreview(versions),
      };
    }
    const sides =
        entry.tooLarge || entry.binary
          ? null
          : await changes.contents(context.summary!, entry.index!),
      texts: ReviewContents["texts"] = entry.tooLarge
        ? { kind: "oversized" }
        : entry.binary
          ? { kind: "binary" }
          : sides
            ? turnFileTexts(sides)
            : { kind: "unavailable" };
    if (texts.kind === "text") {
      const { before, after } = texts;
      return {
        ...spaces,
        texts,
        diff: createDisplayDiff(path, before ?? "", after ?? "", spaces.showWhitespace),
      };
    }
    return {
      ...spaces,
      texts,
      diff: "",
      preview:
        entry.kind === "delete"
          ? undefined
          : await changes.preview(displayExternalFilePath(path, context.summary!.cwd)),
    };
  }

  /** 读一个文件的差异。读的途中它又变了，读到的先给界面看，随后由 readWanted 再读一次。 */
  function read(path: string): Promise<void> {
    const running = reading.get(path),
      entry = entryOf(path);
    if (running || !entry) return running ?? Promise.resolve();
    stale.delete(path);
    const job = readContents(entry)
      .then(
        (contents) => ({ contents, ...diffStats(contents.diff), error: "" }),
        (error: unknown): Partial<ReviewFile> => {
          logger.warn("[react:review] diff failed", { cwd: context.cwd, path, error });
          return { error: errorText(error) };
        },
      )
      .then((result) => {
        reading.delete(path);
        if (entryOf(path)) keep(path, result);
        readWanted();
      });
    reading.set(path, job);
    return job;
  }

  /** 存下读到的结果。改动没变时沿用原来的对象，界面不重画；变了就不再算已查看。 */
  function keep(path: string, result: Partial<ReviewFile>) {
    const { files, viewed } = store.getState(),
      before = files.get(path),
      file: ReviewFile = { added: 0, removed: 0, error: "", ...before, ...result },
      same = !!before?.contents && !!file.contents && sameChange(before.contents, file.contents);
    if (same && before.contents!.diff === file.contents!.diff) file.contents = before.contents;
    if (before && file.contents === before.contents && file.error === before.error) return;
    store.setState({
      files: new Map(files).set(path, file),
      viewed: before?.contents && !same ? without(viewed, path) : viewed,
    });
  }

  /** 读界面要看的，以及标了已查看的（收起着也要知道它变没变）。 */
  function readWanted() {
    if (!visible) return;
    const { files, viewed } = store.getState();
    for (const path of new Set([...wanted, ...viewed])) {
      if (reading.size >= MAX_READS) return;
      if (!reading.has(path) && (stale.has(path) || !files.has(path))) void read(path);
    }
  }

  const readList = rerunnable(async () => {
    try {
      const availability = await git.probe(context.cwd);
      if (!sameAvailability(store.getState().availability, availability))
        store.setState({ availability });
      if (!availability.available) {
        store.setState({ entries: [], total: 0, complete: true, files: new Map(), error: "" });
        return;
      }
      if (visible)
        stopWatching ??= followFiles(
          services.watch,
          availability.watchPaths.map((path) => ({ path, recursive: true })),
          (paths) => void refresh(changedInRepository(paths, store.getState().repoRoot)),
        );
      const found = new Map<string, ReviewEntry>();
      let page: Awaited<ReturnType<typeof git.comparisonStatusPage>>,
        offset: number | null = 0,
        read = 0;
      do {
        page = await git.comparisonStatusPage(
          context.cwd,
          gitScope,
          context.reference,
          offset,
          LIST_PAGE_SIZE,
        );
        for (const { path, oldPath, status } of page.changes)
          found.set(path, { path, oldPath, code: status });
        offset = page.nextOffset;
        read += 1;
      } while (offset !== null && read < pages);
      const state = store.getState(),
        next = [...found.values()];
      // 已提交或还原的文件，还有评论没写完的先留在原来的位置
      state.entries.forEach((entry, index) => {
        if (!found.has(entry.path) && drafts.holds(absolute(entry.path))) next.splice(index, 0, entry);
      });
      const known = new Map(state.entries.map((entry) => [entry.path, entry]));
      for (const entry of next) {
        const before = known.get(entry.path);
        if (before && !sameEntry(before, entry)) stale.add(entry.path);
      }
      const paths = new Set(next.map(({ path }) => path)),
        listed = (path: string) => paths.has(path),
        gone = [...state.files.keys()].filter((path) => !listed(path));
      for (const path of gone) stale.delete(path);
      store.setState({
        entries:
          next.length === state.entries.length &&
          next.every((entry, index) => sameEntry(entry, state.entries[index]!))
            ? state.entries
            : next,
        files: gone.length
          ? new Map([...state.files].filter(([path]) => listed(path)))
          : state.files,
        // 已提交或还原的文件再出现时是新的改动
        viewed: [...state.viewed].every(listed)
          ? state.viewed
          : new Set([...state.viewed].filter(listed)),
        total: page.total + next.length - found.size,
        complete: offset === null,
        repoRoot: page.repoRoot,
        branch: page.branch,
        resolvedReference: page.reference ?? "",
        emptyReason: page.message ?? "",
        error: "",
      });
      readWanted();
    } catch (error) {
      store.setState({ error: errorText(error) });
    } finally {
      store.setState({ loading: false });
    }
  });

  /** 标上可能过时的文件。不给 `changed`（相对仓库根的路径）时是全部；上次读取失败的总要再试。 */
  function invalidate(changed?: ReadonlySet<string>) {
    for (const [path, file] of store.getState().files)
      if (file.error || !changed || touches(changed, path)) stale.add(path);
    for (const path of reading.keys()) if (!changed || touches(changed, path)) stale.add(path);
  }

  /** 重读列表，再核对受影响的文件。 */
  async function refresh(changed?: ReadonlySet<string>) {
    if (turn) return;
    invalidate(changed);
    await readList.run();
  }

  return {
    /** 每个审阅各不相同，界面据此整块重建文件列表。 */
    id: ++reviews,
    store,
    context,
    drafts,
    refresh: () => refresh(),
    /** 写完或取消了评论：之前为它留着的文件现在可以从列表里去掉了。 */
    release: () => refresh(new Set()),
    /** 界面要显示这个文件的差异；不再显示时调用返回的函数。 */
    want(path: string) {
      wanted.add(path);
      readWanted();
      return () => void wanted.delete(path);
    },
    /** 换「隐藏空白」选项：差异重读，读到之前仍显示旧的。 */
    setShowWhitespace(next: boolean) {
      if (next === showWhitespace) return;
      showWhitespace = next;
      invalidate();
      readWanted();
    },
    toggle(path: string) {
      const { collapsed } = store.getState();
      store.setState({
        collapsed: collapsed.has(path) ? without(collapsed, path) : new Set(collapsed).add(path),
      });
    },
    setCollapsed(paths: Iterable<string>) {
      store.setState({ collapsed: new Set(paths) });
    },
    /** 标为已查看时顺带收起；取消时不自动展开。 */
    toggleViewed(path: string) {
      const { viewed, collapsed } = store.getState();
      if (viewed.has(path)) return store.setState({ viewed: without(viewed, path) });
      store.setState({
        viewed: new Set(viewed).add(path),
        collapsed: new Set(collapsed).add(path),
      });
      readWanted();
    },
    /** 滚到一个文件（列表里的路径或绝对路径）。`alone`：从对话里点开的，只展开它一个。 */
    reveal(path: string, alone = false) {
      store.setState(
        alone ? { target: { path, alone } } : { target: { path, alone }, selected: path },
      );
    },
    revealed() {
      store.setState({ target: null });
    },
    /** 列表没读全时接着读一页。 */
    async more() {
      if (store.getState().complete) return;
      pages += 1;
      await readList.run();
    },
    /** 只在看得见时读差异、跟着磁盘变化；隐藏期间的变化在再次看见时补上。 */
    setVisible(next: boolean) {
      if (next === visible) return;
      visible = next;
      if (!next) {
        stopWatching?.();
        stopWatching = undefined;
        return;
      }
      if (turn) readWanted();
      else void refresh();
    },
    /** 面板只提供初始化仓库与还原工作树里的单个文件；新增的文件没有可还原的版本。 */
    async mutate(action: "discard" | "initialize", entry?: ReviewEntry) {
      const { busy, loading } = store.getState(),
        allowed =
          action === "initialize" ||
          (gitScope !== "commit" && !!entry && !isAdditionCode(entry.code));
      if (!visible || turn || busy || loading || !allowed) return false;
      store.setState({ busy: true, outcome: null });
      const outcome = await (action === "initialize"
        ? git.initialize(context.cwd)
        : git.discard(context.cwd, entry!.path, true)
      ).then(
        ({ message }) => ({ ok: true, message }),
        (error: unknown) => ({ ok: false, message: errorText(error) }),
      );
      store.setState({ busy: false, outcome });
      if (visible) await refresh();
      return outcome.ok;
    },
    async patch() {
      if (!turn) return git.patch(context.cwd, gitScope, context.reference);
      const { summary } = context;
      if (!summary) return "";
      const patches = await Promise.all(
        summary.files.map(async (file, index) => {
          const contents = await changes.contents(summary, index),
            texts = contents && turnFileTexts(contents),
            path = repositoryPath(summary, file.path),
            oldPath = repositoryPath(summary, file.oldPath ?? file.path);
          return texts?.kind === "text" && path && oldPath
            ? turnFilePatch(oldPath, path, texts.before, texts.after)
            : "";
        }),
      );
      return patches.join("");
    },
    absolute,
    /** 界面显示的路径：工作目录内为相对路径。 */
    display(path: string) {
      const cwd = turn ? context.summary?.cwd ?? "" : context.cwd;
      return turn && isFilePathOutsideRoots(path, { cwd })
        ? displayExternalFilePath(path, cwd)
        : displayFilePath(path, { cwd });
    },
    /** 这个范围里写的评论归在哪个名下。 */
    commentScope() {
      const { scope, reference, summary } = context;
      if (turn) return `turn:${summary?.seq ?? 0}`;
      return `${scope}:${scope === "uncommitted" ? "" : reference ?? store.getState().resolvedReference}`;
    },
    applyCommand: gitApplyCommand,
  };
}
export type Review = ReturnType<typeof createReview>;
