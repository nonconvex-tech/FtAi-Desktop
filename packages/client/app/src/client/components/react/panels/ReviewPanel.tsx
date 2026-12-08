import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import {
  IconArrowBackUp,
  IconArrowsMoveVertical,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconChevronUp,
  IconClipboardCopy,
  IconCopy,
  IconDots,
  IconFold,
  IconGitBranch,
  IconHistory,
  IconLoader2,
  IconPencil,
  IconRefresh,
  IconSearch,
  IconSubtask,
  IconX,
} from "@tabler/icons-react";
import type { PanelTab } from "@/stores/react/panels";
import type {
  ReviewController,
  ReviewEntry,
  ReviewContents,
} from "@/stores/react/workbench";
import { useApplication } from "@/composables/react/useApplication";
import { useShell } from "@/composables/react/useShell";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { resolveSessionWorkspace } from "@/lib/workspace";
import { formatRelativeTime } from "@/lib/relative-time";
import { normalizeChangeScope, type ChangeScope } from "@/lib/change-scope";
import {
  isAuxiliaryChangePath,
  resolveTreeSidebarSide,
  type ChangeViewOptions,
  type TreeSidebarPosition,
} from "@/lib/change-view-options";
import {
  displayExternalFilePath,
  displayFilePath,
  isFilePathOutsideRoots,
} from "@/lib/path-display";
import { fileName } from "@/lib/change-display";
import {
  isAdditionCode,
  reviewStatusCode,
  reviewStatusTone,
} from "@/lib/review-tree";
import type { GitFileVersions } from "@/services/git.service";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "../ui/DropdownMenu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/Dialog";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "../ui/HoverCard";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
import { DiffContent } from "./SourceText";
import { FileTypeIcon } from "./FileTypeIcon";
import { LoadMoreSentinel } from "./LoadMoreSentinel";
import { ReviewTree } from "./ReviewTree";

const EMPTY_STATS = new Map<string, { added: number; removed: number }>();

const empty = createStore(() => ({
  entries: [] as ReviewEntry[],
  total: 0,
  treeEntries: [] as ReviewEntry[],
  treeNext: null as number | null,
  treeLoading: false,
  nextOffset: null as number | null,
  loading: false,
  error: "",
  notice: "",
  emptyReason: "",
  repoRoot: "",
  availability: null as
    | import("@/services/git.service").GitWorkspaceAvailability
    | null,
  references: null as
    | import("@/services/git.service").GitComparisonOptions
    | null,
  contents: new Map<string, ReviewContents>(),
  stats: EMPTY_STATS,
  pending: new Set<string>(),
  contentErrors: new Map<string, string>(),
  busy: false,
  branch: "",
  resolvedReference: "",
}));

const EMPTY_DRAFT_COMMENTS: readonly never[] = [];
const MENU_ITEM = "cursor-pointer [&>svg]:text-muted-foreground";
const HOVER_ACTION =
  "inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-row-fill hover:text-foreground";
const POSITION_CHOICES: { value: TreeSidebarPosition; labelKey: string }[] = [
  { value: "auto", labelKey: "sidePanel.fileTree.positionAuto" },
  { value: "left", labelKey: "sidePanel.fileTree.positionLeft" },
  { value: "right", labelKey: "sidePanel.fileTree.positionRight" },
];

/** 拆出文件名与简短父目录，文件头默认只露文件名 + 末段父目录，完整路径退入 HoverCard。 */
function splitShortPath(path: string) {
  const normalized = path.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) return { name: normalized, shortDir: "" };
  const dir = normalized.slice(0, idx);
  const segs = dir.split("/").filter(Boolean);
  return {
    name: normalized.slice(idx + 1),
    shortDir: segs[segs.length - 1] ?? "",
  };
}

function statusLabelKey(code: string) {
  if (code === "A" || code === "U" || code === "?") return "changes.compare.statusAdded";
  if (code === "D") return "changes.compare.statusDeleted";
  if (code === "R") return "changes.compare.statusRenamed";
  return "changes.compare.statusModified";
}

export const ReviewPanel = memo(function ReviewPanel({
  tab,
  visible,
}: {
  tab: Extract<PanelTab, { kind: "review" }>;
  visible: boolean;
}) {
  const app = useApplication(),
    { panels } = useShell(),
    messages = useCoreMessages(),
    { t, n, d } = messages,
    locale = messages.locale(),
    workbench = app.workbench!,
    scrollEl = useRef<HTMLDivElement>(null),
    findInputRef = useRef<HTMLInputElement>(null);

  const current = useStore(
      app.workspace.store,
      useShallow((s) => {
        const resolved = resolveSessionWorkspace(s.sessions.get(tab.ownerId), [...s.projects]);
        return { cwd: resolved.cwd, isProjectWorkspace: resolved.isProjectWorkspace };
      }),
    ),
    summary = useStore(app.workspace.messages.store, (s) => {
      const messages = s.messages.get(tab.ownerId) ?? [];
      for (let i = messages.length - 1; i >= 0; i--) {
        const value =
          messages[i]?.role === "assistant"
            ? messages[i]?.turnChanges
            : undefined;
        if (value?.files.length && (!tab.turnId || value.turnId === tab.turnId))
          return value;
      }
      return undefined;
    }),
    draftComments = useStore(
      app.workspace.drafts.store,
      (s) => s.drafts.get(tab.ownerId)?.draftReviewComments ?? EMPTY_DRAFT_COMMENTS,
    ),
    options = useStore(workbench.store, (s) => s.options),
    scopeKey = panels.find(tab.id)?.key ?? "chat:" + tab.ownerId,
    treeOpen = useStore(
      panels.store,
      (s) => s.scopes.get(scopeKey)?.reviewTreeOpen ?? false,
    ),
    contentSide = useStore(panels.store, (s) => s.contentSide);

  const [selection, setSelection] = useState(() => {
      const saved = panels.reviewState(scopeKey) as
        | { scope?: ChangeScope; commit?: string; branch?: string }
        | undefined;
      return {
        scope: normalizeChangeScope(saved?.scope ?? workbench.store.getState().scope),
        commit: saved?.commit,
        branch: saved?.branch,
      };
    }),
    [controller, setController] = useState<ReviewController | null>(null),
    [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set()),
    [viewed, setViewed] = useState<ReadonlySet<string>>(new Set()),
    [treeSelected, setTreeSelected] = useState<string>(),
    cardHeightsRef = useRef(new Map<string, number>()),
    [virtualized, setVirtualized] = useState(
      () => typeof IntersectionObserver !== "undefined",
    ),
    [inViewportPaths, setInViewportPaths] = useState<ReadonlySet<string>>(
      () => new Set(),
    ),
    [observerReady, setObserverReady] = useState(false),
    [forcedPath, setForcedPath] = useState<string | null>(null),
    [discard, setDiscard] = useState<ReviewEntry | null>(null),
    [manualRefresh, setManualRefresh] = useState(false),
    [referenceStatus, setReferenceStatus] = useState({
      loading: false,
      failed: false,
    }),
    [branchSearch, setBranchSearch] = useState(""),
    [findOpen, setFindOpen] = useState(false),
    [findQuery, setFindQuery] = useState(""),
    [auxiliaryOpen, setAuxiliaryOpen] = useState(false),
    [copiedPath, setCopiedPath] = useState<string | null>(null),
    copiedPathTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined),
    commentCursorRef = useRef(-1);

  useEffect(() => () => clearTimeout(copiedPathTimerRef.current), []);

  const scope = current.isProjectWorkspace ? selection.scope : "lastTurn",
    lastTurn = scope === "lastTurn",
    reference =
      scope === "commit"
        ? selection.commit
        : scope === "branch"
          ? selection.branch
          : undefined;

  const referenceRequest = useRef(0);
  async function loadReferences(target = controller) {
    if (!target || !current.isProjectWorkspace) return;
    const request = ++referenceRequest.current;
    setReferenceStatus({ loading: true, failed: false });
    await target.references();
    if (request === referenceRequest.current)
      setReferenceStatus({
        loading: false,
        failed: !target.store.getState().references,
      });
  }

  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  useEffect(() => {
    const value = workbench.review({
      sessionId: tab.ownerId,
      cwd: current.cwd,
      project: current.isProjectWorkspace,
      scope,
      reference,
      summary,
      showWhitespace: options.showWhitespace,
    });
    setController(value);
    if (scope === "lastTurn") void value.refresh();
    else if (visibleRef.current) void loadReferences(value);
    return () => value.dispose();
  }, [
    workbench,
    tab.ownerId,
    current.cwd,
    current.isProjectWorkspace,
    scope,
    reference,
    summary,
    options.showWhitespace,
  ]);
  useEffect(() => {
    if (!controller) return;
    void controller.setVisible(visible);
    return () => {
      void controller.setVisible(false);
    };
  }, [controller, visible]);
  useEffect(() => {
    if (tab.turnId) setSelection((value) => ({ ...value, scope: "lastTurn" }));
  }, [tab.turnId, tab.revealSeq]);
  useEffect(() => {
    workbench.setReviewState(tab.ownerId, selection);
    panels.setReviewState(scopeKey, selection);
  }, [workbench, panels, tab.ownerId, scopeKey, selection]);

  const state = useStore(
      controller?.store ?? empty,
      useShallow((s) => ({
        entries: s.entries,
        total: s.total,
        treeEntries: s.treeEntries,
        treeNext: s.treeNext,
        treeLoading: s.treeLoading,
        nextOffset: s.nextOffset,
        loading: s.loading,
        error: s.error,
        notice: s.notice,
        emptyReason: s.emptyReason,
        availability: s.availability,
        references: s.references,
        stats: lastTurn ? EMPTY_STATS : s.stats,
        busy: s.busy,
        branch: s.branch,
        resolvedReference: s.resolvedReference,
      })),
    ),
    entries = state.entries,
    busy = state.busy || state.loading,
    count = lastTurn ? (summary?.files.length ?? 0) : state.total;

  // 若在默认「所有更改」下没有可比较的基准分支（如全新仓库刚 init），自动提供顺滑回退到未提交更改。
  useEffect(() => {
    if (
      scope === "branch" &&
      !selection.branch &&
      state.availability?.available &&
      state.references &&
      !state.references.defaultBranch &&
      state.references.branches.length === 0
    ) {
      setSelection((s) => ({ ...s, scope: "uncommitted" }));
    }
  }, [scope, selection.branch, state.availability?.available, state.references]);

  useEffect(() => {
    if (!state.busy) return;
    return workbench.markReviewEditing(tab.ownerId);
  }, [workbench, tab.ownerId, state.busy]);

  // 面板内 ⌘F 打开「在更改中查找」，Esc 关闭。
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        if (!panelRef.current?.contains(document.activeElement)) return;
        event.preventDefault();
        setFindOpen(true);
        requestAnimationFrame(() => findInputRef.current?.focus());
      } else if (event.key === "Escape" && findOpen) {
        if (!panelRef.current?.contains(document.activeElement)) return;
        event.preventDefault();
        setFindOpen(false);
        setFindQuery("");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visible, findOpen]);

  const statsByPath = state.stats;
  const statsFor = useCallback(
    (entry: ReviewEntry) =>
      lastTurn
        ? { added: entry.added ?? 0, removed: entry.removed ?? 0 }
        : (statsByPath.get(entry.path) ?? { added: 0, removed: 0 }),
    [lastTurn, statsByPath],
  );
  const stats = useMemo(
    () =>
      (lastTurn ? (summary?.files ?? []) : entries.map(statsFor)).reduce(
        (total, value) => ({
          added: total.added + value.added,
          removed: total.removed + value.removed,
        }),
        { added: 0, removed: 0 },
      ),
    [lastTurn, summary, entries, statsFor],
  );

  // 文件状态分布统计，收进顶栏计数 HoverCard。
  const statusSummary = useMemo(() => {
    let added = 0,
      modified = 0,
      deleted = 0;
    const list = state.treeEntries.length ? state.treeEntries : entries;
    for (const entry of list) {
      const code = reviewStatusCode(entry.code);
      if (isAdditionCode(code)) added += 1;
      else if (code === "D") deleted += 1;
      else modified += 1;
    }
    return { added, modified, deleted };
  }, [state.treeEntries, entries]);

  // 搜索过滤：输入关键词时保留路径或已加载 diff 内容命中的文件。
  const filteredEntries = useMemo(() => {
    const q = findQuery.trim().toLocaleLowerCase();
    if (!q) return entries;
    const contents = controller?.store.getState().contents;
    return entries.filter((entry) => {
      if (entry.path.toLocaleLowerCase().includes(q)) return true;
      const diff = contents?.get(entry.path)?.diff;
      return diff ? diff.toLocaleLowerCase().includes(q) : true;
    });
  }, [entries, findQuery, controller]);

  const { primaryEntries, auxiliaryEntries } = useMemo(() => {
    if (!options.separateGenerated) {
      return { primaryEntries: filteredEntries, auxiliaryEntries: [] as ReviewEntry[] };
    }
    const primary: ReviewEntry[] = [];
    const auxiliary: ReviewEntry[] = [];
    for (const entry of filteredEntries) {
      if (isAuxiliaryChangePath(entry.path)) auxiliary.push(entry);
      else primary.push(entry);
    }
    return { primaryEntries: primary, auxiliaryEntries: auxiliary };
  }, [filteredEntries, options.separateGenerated]);

  const shouldMountEntry = useCallback(
    (path: string, index: number) =>
      !virtualized ||
      (!observerReady && index < 2) ||
      inViewportPaths.has(path) ||
      forcedPath === path,
    [virtualized, observerReady, inViewportPaths, forcedPath],
  );

  const turnKey =
    lastTurn && summary ? `${summary.sessionId}:${summary.seq}` : "";
  useEffect(() => setCollapsed(new Set()), [turnKey]);

  useEffect(() => {
    if (!controller || !visible) return;
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]!;
      if (!collapsed.has(entry.path) && shouldMountEntry(entry.path, index)) {
        void controller.load(entry);
      }
    }
  }, [controller, entries, collapsed, visible, shouldMountEntry]);

  useEffect(() => {
    if (!visible) return;
    if (typeof IntersectionObserver === "undefined") {
      setVirtualized(false);
      return;
    }
    const root = scrollEl.current;
    if (!root) return;
    if (root.clientHeight <= 0) {
      setVirtualized(false);
      return;
    }
    setVirtualized(true);
    const observer = new IntersectionObserver(
      (records) => {
        setObserverReady(true);
        setInViewportPaths((prev) => {
          let next: Set<string> | null = null;
          const loadedContents = controller?.store.getState().contents;
          for (const rec of records) {
            const el = rec.target as HTMLElement;
            const path = el.dataset.reviewPath;
            if (!path) continue;
            if (rec.isIntersecting) {
              if (!prev.has(path)) {
                next ??= new Set(prev);
                next.add(path);
              }
            } else if (prev.has(path)) {
              if (el.contains(document.activeElement)) continue;
              const body = el.querySelector<HTMLElement>("[data-review-body]");
              if (body && body.offsetHeight > 0 && loadedContents?.has(path)) {
                cardHeightsRef.current.set(path, body.offsetHeight);
              }
              next ??= new Set(prev);
              next.delete(path);
            }
          }
          return next ?? prev;
        });
      },
      { root, rootMargin: "600px 0px" },
    );
    const cards = root.querySelectorAll<HTMLElement>("[data-review-path]");
    for (const card of cards) observer.observe(card);
    return () => observer.disconnect();
  }, [visible, scope, entries, controller, state.availability?.available]);

  const focusRequest = useRef<{ path: string; fromTree: boolean } | null>(null),
    [focusSeq, setFocusSeq] = useState(0);
  useEffect(() => {
    if (!tab.path) return;
    focusRequest.current = { path: tab.path, fromTree: false };
    setFocusSeq((value) => value + 1);
  }, [tab.path, tab.revealSeq]);

  useEffect(() => {
    const request = focusRequest.current;
    if (
      !request ||
      !visible ||
      !controller ||
      controller.context.scope !== scope ||
      (lastTurn && controller.context.summary !== summary) ||
      state.loading
    )
      return;
    const target = entries.find(
      (entry) =>
        entry.path === request.path ||
        controller.absolute(entry.path) === request.path,
    );
    if (!target) {
      if (state.nextOffset !== null) void controller.refresh(true);
      else focusRequest.current = null;
      return;
    }
    focusRequest.current = null;
    if (options.separateGenerated && isAuxiliaryChangePath(target.path)) {
      setAuxiliaryOpen(true);
    }
    setCollapsed((value) => {
      if (!request.fromTree && lastTurn)
        return new Set(
          (summary?.files ?? [])
            .map((file) => file.path)
            .filter((path) => path !== target.path),
        );
      const next = new Set(value);
      next.delete(target.path);
      return next;
    });
    void reveal(target, request.fromTree);
  }, [
    focusSeq,
    entries,
    visible,
    controller,
    scope,
    summary,
    state.loading,
    state.nextOffset,
    options.separateGenerated,
  ]);

  function alignToTop(path: string, behavior: ScrollBehavior) {
    const container = scrollEl.current,
      element = container?.querySelector<HTMLElement>(
        `[data-review-path="${CSS.escape(path)}"]`,
      );
    if (!container || !element) return;
    // 取消内层冗余段头后，文件卡片直接贴到滚动容器顶部（offset=0）
    const offset =
      element.getBoundingClientRect().top -
      container.getBoundingClientRect().top;
    if (Math.abs(offset) >= 2)
      container.scrollTo?.({ top: container.scrollTop + offset, behavior });
  }
  async function reveal(entry: ReviewEntry, fromTree: boolean) {
    setForcedPath(entry.path);
    if (fromTree && !lastTurn) await controller?.load(entry);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (!fromTree) {
      scrollEl.current
        ?.querySelector<HTMLElement>(
          `[data-review-path="${CSS.escape(entry.path)}"]`,
        )
        ?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    alignToTop(entry.path, "smooth");
    setTimeout(() => alignToTop(entry.path, "auto"), 400);
  }

  useEffect(() => {
    if (!state.references) return;
    if (scope === "commit" && !reference)
      setSelection((s) => ({ ...s, commit: state.references!.commits[0]?.id }));
    if (scope === "branch" && !reference && state.references.defaultBranch)
      setSelection((s) => ({ ...s, branch: state.references!.defaultBranch! }));
  }, [state.references, scope, reference]);

  const treeEntries = useMemo(
    () =>
      state.treeEntries.map((entry) => ({
        path: controller?.absolute(entry.path) ?? entry.path,
        code: reviewStatusCode(entry.code),
      })),
    [state.treeEntries, controller],
  );

  function changeScope(
    value: ChangeScope,
    next?: { commit?: string; branch?: string },
  ) {
    setSelection((s) => ({
      ...s,
      scope: value,
      ...(next?.commit !== undefined ? { commit: next.commit } : {}),
      ...(next?.branch !== undefined ? { branch: next.branch } : {}),
    }));
    setCollapsed(new Set());
    setViewed(new Set());
    setTreeSelected(undefined);
    setForcedPath(null);
    setObserverReady(false);
    setInViewportPaths(new Set());
    cardHeightsRef.current.clear();
  }

  function setOption<K extends keyof ChangeViewOptions>(
    key: K,
    value: ChangeViewOptions[K],
  ) {
    workbench.setOptions({ ...options, [key]: value });
  }
  function toggleOption(key: keyof ChangeViewOptions) {
    const currentValue = options[key];
    if (typeof currentValue === "boolean") {
      setOption(key, !currentValue as ChangeViewOptions[typeof key]);
    }
  }

  function mutate(
    action: Parameters<ReviewController["mutate"]>[0],
    entry?: ReviewEntry,
  ) {
    void controller?.mutate(action, entry);
  }
  function toggle(entry: ReviewEntry) {
    setCollapsed((s) => {
      const next = new Set(s);
      if (!next.delete(entry.path)) next.add(entry.path);
      return next;
    });
  }
  function toggleViewed(path: string) {
    const marking = !viewed.has(path);
    setViewed((value) => {
      const next = new Set(value);
      if (marking) next.add(path);
      else next.delete(path);
      return next;
    });
    if (marking) setCollapsed((s) => new Set(s).add(path));
  }

  const shouldCollapseAll =
    state.loading ||
    (count > 0 && entries.some((entry) => !collapsed.has(entry.path)));
  function toggleAll() {
    if (!shouldCollapseAll) setCollapsed(new Set());
    else
      setCollapsed(
        new Set(
          lastTurn
            ? (summary?.files ?? []).map((file) => file.path)
            : entries.map((entry) => entry.path),
        ),
      );
  }

  async function refresh() {
    if (!controller || manualRefresh) return;
    const started = Date.now();
    setManualRefresh(true);
    try {
      await Promise.all([
        lastTurn ? undefined : controller.refresh(),
        scope === "commit" || scope === "branch"
          ? loadReferences(controller)
          : undefined,
      ]);
    } finally {
      const remaining = 320 - (Date.now() - started);
      if (remaining > 0)
        await new Promise((resolve) => setTimeout(resolve, remaining));
      setManualRefresh(false);
    }
  }

  async function copyFilePath(targetPath: string) {
    try {
      await app.content.copy(targetPath);
      setCopiedPath(targetPath);
      clearTimeout(copiedPathTimerRef.current);
      copiedPathTimerRef.current = setTimeout(() => setCopiedPath(null), 1500);
    } catch {
      app.foundation.notices.showNotice(
        "error",
        t("sidePanel.tabMenu.file.copyPathFailed"),
      );
    }
  }

  async function copyPatch() {
    try {
      const patch = await controller?.patch();
      if (!patch) {
        app.foundation.notices.showNotice(
          "error",
          t("changes.options.noPatchToCopy"),
        );
        return;
      }
      await app.content.copy(controller!.applyCommand(patch));
      app.foundation.notices.showNotice(
        "success",
        t("changes.options.copyGitApplySuccess"),
      );
    } catch {
      app.foundation.notices.showNotice(
        "error",
        t("changes.options.copyGitApplyFailed"),
      );
    }
  }

  function formatCommitTime(authoredAt: number) {
    return formatRelativeTime(authoredAt * 1_000, locale);
  }

  function displayPath(path: string) {
    if (!lastTurn) return displayFilePath(path, { cwd: current.cwd });
    const cwd = summary?.cwd ?? "";
    return isFilePathOutsideRoots(path, { cwd })
      ? displayExternalFilePath(path, cwd)
      : displayFilePath(path, { cwd });
  }

  // 在多条评论间循环跳转并展开对应文件。
  function jumpComment(direction: 1 | -1) {
    if (!draftComments.length) return;
    const total = draftComments.length;
    commentCursorRef.current =
      (commentCursorRef.current + direction + total) % total;
    const comment = draftComments[commentCursorRef.current];
    if (!comment) return;
    setTreeSelected(comment.path);
    focusRequest.current = { path: comment.path, fromTree: true };
    setFocusSeq((v) => v + 1);
  }

  const defaultBranchName = state.references?.defaultBranch ?? "";
  const selectedBranch =
    selection.branch ??
    (scope === "branch" ? state.resolvedReference : "") ??
    defaultBranchName;
  const effectiveBase = selectedBranch || defaultBranchName || "main";
  const keyword = branchSearch.trim().toLocaleLowerCase(),
    branches = (state.references?.branches ?? []).filter((branch) =>
      branch.toLocaleLowerCase().includes(keyword),
    ),
    commits = state.references?.commits ?? [];

  const comparePillLabel = (() => {
    if (scope === "branch") {
      return `${effectiveBase} → ${t("changes.compare.workingTree")}`;
    }
    if (scope === "uncommitted") {
      return `HEAD → ${t("changes.compare.workingTree")}`;
    }
    if (scope === "lastTurn") {
      return t("changes.scope.lastTurn");
    }
    const picked = commits.find((c) => c.id === selection.commit);
    return picked?.shortId || state.resolvedReference || t("changes.scope.commit");
  })();

  const treePosition = resolveTreeSidebarSide(options.fileListPosition, contentSide);
  const treeToggleLabel = t(
    treeOpen ? "sidePanel.fileTree.close" : "sidePanel.fileTree.open",
  );
  const collapseLabel = t(
    shouldCollapseAll ? "changes.header.collapseAll" : "changes.header.expandAll",
  );
  const onTreeCollapse = useCallback(() => {
    workbench.setTreeWidth(240);
    panels.toggleReviewTree(scopeKey);
  }, [workbench, panels, scopeKey]);
  const onTreeSelect = useCallback((path: string) => {
    setTreeSelected(path);
    focusRequest.current = { path, fromTree: true };
    setFocusSeq((value) => value + 1);
  }, []);
  const onTreeLoadMore = useCallback(() => controller?.loadTree(true), [controller]);

  function fileSection(entry: ReviewEntry, index: number) {
    const expanded = !collapsed.has(entry.path),
      isViewed = viewed.has(entry.path),
      code = reviewStatusCode(entry.code),
      relPath = displayPath(entry.path),
      renameDisplay = entry.oldPath
        ? `${displayPath(entry.oldPath)} → ${relPath}`
        : null,
      short = splitShortPath(relPath),
      value = statsFor(entry),
      blocked = busy ? " pointer-events-none opacity-50" : "",
      canDiscardFile =
        !lastTurn &&
        (scope === "branch" || scope === "uncommitted") &&
        !isAdditionCode(code);
    const shouldMountBody = shouldMountEntry(entry.path, index);
    const placeholderHeight =
      cardHeightsRef.current.get(entry.path) ??
      Math.max(320, Math.min(2400, (value.added + value.removed) * 20 + 60));

    return (
      <div key={entry.path} data-review-path={entry.path}>
        <div className="group sticky top-0 z-10 flex h-8 min-w-0 items-center border-b border-border/40 bg-background hover:bg-muted/45">
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-1.5 px-3 py-1 text-left soft-ring focus-visible:soft-ring-active"
            aria-expanded={expanded}
            onClick={() => toggle(entry)}
          >
            <IconChevronRight
              className={
                "size-3 shrink-0 text-muted-foreground/65 transition-transform " +
                (expanded ? "rotate-90" : "")
              }
            />
            <FileTypeIcon
              name={fileName(entry.path)}
              className={isViewed ? "opacity-45" : ""}
            />
            <HoverCard openDelay={260} closeDelay={120}>
              <HoverCardTrigger asChild>
                <span
                  className={
                    "min-w-0 truncate text-xs font-medium text-foreground" +
                    (isViewed ? " opacity-45" : "")
                  }
                >
                  {short.name}
                </span>
              </HoverCardTrigger>
              <HoverCardContent
                align="start"
                side="bottom"
                className="w-80 space-y-2 p-3 text-xs"
                onClick={(event) => event.stopPropagation()}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-2xs text-muted-foreground">
                    {renameDisplay
                      ? t("changes.compare.renamePath")
                      : t("changes.compare.fullPath")}
                  </span>
                  <Button
                    variant="ghost"
                    size="2xs"
                    className="h-5 gap-1 px-1.5 text-2xs text-muted-foreground hover:text-foreground"
                    onClick={() => void copyFilePath(relPath)}
                  >
                    {copiedPath === relPath ? (
                      <IconCheck className="size-3 text-success" />
                    ) : (
                      <IconCopy className="size-3" />
                    )}
                    <span>
                      {t(
                        copiedPath === relPath
                          ? "sidePanel.file.pathCopied"
                          : "sidePanel.file.copyPath",
                      )}
                    </span>
                  </Button>
                </div>
                <div className="text-selectable break-all rounded-md bg-muted/60 px-2 py-1.5 font-mono text-2xs text-foreground">
                  {renameDisplay ?? relPath}
                </div>
                <div className="flex items-center justify-between text-2xs text-muted-foreground">
                  <span className={"font-medium " + reviewStatusTone(code)}>
                    {t(statusLabelKey(code))} ({code})
                  </span>
                  <span className="tabular-nums">
                    <span className="text-success">+{n(value.added)}</span>
                    <span className="ml-1.5 text-destructive">−{n(value.removed)}</span>
                  </span>
                </div>
              </HoverCardContent>
            </HoverCard>
            {short.shortDir && (
              <span
                className={
                  "min-w-0 truncate text-2xs text-muted-foreground/60" +
                  (isViewed ? " opacity-45" : "")
                }
              >
                {short.shortDir}
              </span>
            )}
            <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-2">
              {isViewed && (
                <IconCheck
                  className="size-3.5 text-success"
                  aria-label={t("changes.header.markedViewed")}
                />
              )}
              {(value.added > 0 || value.removed > 0) && (
                <>
                  <span className="text-3xs tabular-nums text-success">
                    +{n(value.added)}
                  </span>
                  <span className="text-3xs tabular-nums text-destructive">
                    −{n(value.removed)}
                  </span>
                </>
              )}
            </span>
          </button>
          {/* 悬停操作区以悬浮渐变遮罩覆盖右侧，不预占布局宽度，把全部宽度还给文件名。 */}
          <div className="pointer-events-none absolute right-2 top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded-md bg-background/95 pl-3 pr-0.5 opacity-0 backdrop-blur-xs transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
            <HoverAction
              label={t("sidePanel.file.editInFile")}
              onClick={() =>
                panels.openFile(controller!.absolute(entry.path), tab.ownerId)
              }
            >
              <IconPencil className="size-3.5" />
            </HoverAction>
            <HoverAction
              label={t(
                isViewed
                  ? "changes.header.markedViewed"
                  : "changes.header.markViewed",
              )}
              onClick={() => toggleViewed(entry.path)}
            >
              <IconCheck
                className={"size-3.5 " + (isViewed ? "text-success" : "")}
              />
            </HoverAction>
            {canDiscardFile && (
              <HoverAction
                label={t("changes.git.discard")}
                className={blocked}
                onClick={() => setDiscard(entry)}
              >
                <IconArrowBackUp className="size-3.5" />
              </HoverAction>
            )}
          </div>
        </div>
        <div
          className={
            "grid transition-[grid-template-rows,opacity] duration-[var(--sidebar-layout-motion-duration)] ease-[var(--sidebar-layout-motion-ease)] motion-reduce:transition-none " +
            (expanded
              ? "grid-rows-[1fr] opacity-100"
              : "grid-rows-[0fr] opacity-0")
          }
        >
          <div data-review-body className="min-h-0 overflow-hidden">
            {expanded ? (
              shouldMountBody ? (
                <ReviewFile
                  entry={entry}
                  controller={controller}
                  ownerId={tab.ownerId}
                  visible={visible}
                  options={options}
                  searchQuery={findOpen ? findQuery : ""}
                />
              ) : (
                <div style={{ height: placeholderHeight }} aria-hidden="true" />
              )
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  function renderEntriesList() {
    return (
      <>
        {primaryEntries.map(fileSection)}
        {auxiliaryEntries.length > 0 && (
          <div className="border-t border-border/50">
            <button
              type="button"
              aria-expanded={auxiliaryOpen}
              className="flex h-8 w-full items-center gap-1.5 bg-muted/25 px-3 text-xs text-muted-foreground hover:bg-muted/45 hover:text-foreground"
              onClick={() => setAuxiliaryOpen((v) => !v)}
            >
              <IconChevronRight
                className={
                  "size-3 shrink-0 transition-transform " +
                  (auxiliaryOpen ? "rotate-90" : "")
                }
              />
              <span>{t("changes.compare.auxiliaryGroup")}</span>
              <span className="ml-auto text-2xs tabular-nums text-muted-foreground/70">
                {n(auxiliaryEntries.length)}
              </span>
            </button>
            {auxiliaryOpen &&
              auxiliaryEntries.map((entry, idx) =>
                fileSection(entry, primaryEntries.length + idx),
              )}
          </div>
        )}
      </>
    );
  }

  const turnView = (
    <div
      ref={scrollEl}
      data-review-scroll
      className="min-h-0 flex-1 overflow-y-auto"
    >
      {summary ? (
        <section className="pb-2">
          {renderEntriesList()}
          {state.nextOffset !== null && (
            <LoadMoreSentinel
              root={scrollEl}
              className="h-px w-full"
              canLoadMore={() => state.nextOffset !== null && !state.loading}
              onLoadMore={() => controller?.refresh(true)}
            />
          )}
        </section>
      ) : (
        <div className="flex flex-col items-center justify-center px-6 py-14 text-center">
          <IconHistory className="mb-2 size-5 text-muted-foreground/60" />
          <p className="text-xs text-muted-foreground">
            {t("changes.local.emptyTitle")}
          </p>
          <p className="mt-1 text-2xs text-muted-foreground/60">
            {t("changes.local.emptyDescription")}
          </p>
        </div>
      )}
    </div>
  );

  const gitView = (
    <>
      {state.error ? (
        <div
          role="alert"
          className="mx-2 mt-2 rounded-md bg-destructive/8 px-2.5 py-2 text-xs text-destructive"
        >
          {state.error}
        </div>
      ) : (
        state.notice && (
          <div
            role="status"
            className="mx-2 mt-2 flex items-center gap-1.5 px-1 text-xs text-muted-foreground"
          >
            <IconCheck className="size-3.5 text-success" />
            <span className="truncate">{state.notice}</span>
          </div>
        )
      )}
      {state.loading && !state.availability ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <IconLoader2 className="size-4 animate-spin" />
          {t("changes.git.loading")}
        </div>
      ) : state.availability && !state.availability.available ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-7 text-center">
          <IconGitBranch className="mb-3 size-6 text-muted-foreground" />
          <p className="text-sm font-medium text-foreground">
            {t("changes.git.notEnabled")}
          </p>
          <p
            className={
              "mt-1.5 text-xs leading-5 " +
              (state.availability.reasonCode === "cwd-missing"
                ? "text-destructive"
                : "text-muted-foreground")
            }
          >
            {state.availability.reason || t("changes.git.notRepository")}
          </p>
          {state.availability.canInitialize && (
            <Button
              variant="secondary"
              size="xs"
              className="mt-4"
              disabled={busy}
              onClick={() => mutate("initialize")}
            >
              {state.busy ? (
                <IconLoader2 className="animate-spin" />
              ) : (
                <IconGitBranch />
              )}
              {t("changes.git.initialize")}
            </Button>
          )}
          <p className="mt-3 text-2xs leading-4 text-muted-foreground/65">
            {t("changes.git.localRecordsHint")}
          </p>
        </div>
      ) : (
        state.availability && (
          <div
            ref={scrollEl}
            data-review-scroll
            className="min-h-0 flex-1 overflow-y-auto"
          >
            {filteredEntries.length ? (
              <section>
                {renderEntriesList()}
                {state.nextOffset !== null && (
                  <LoadMoreSentinel
                    root={scrollEl}
                    loading={state.loading}
                    label={t("changes.git.loading")}
                    canLoadMore={() =>
                      state.nextOffset !== null && !state.loading
                    }
                    onLoadMore={() => controller?.refresh(true)}
                  />
                )}
              </section>
            ) : (
              <div className="flex flex-col items-center justify-center px-6 py-14 text-center">
                <IconCheck className="mb-2 size-5 text-muted-foreground/60" />
                <p className="text-xs text-muted-foreground">
                  {state.emptyReason ||
                    t(
                      scope === "uncommitted"
                        ? "changes.git.noUncommitted"
                        : scope === "commit"
                          ? "changes.git.noCommitChanges"
                          : "changes.git.noBranchChanges",
                    )}
                </p>
              </div>
            )}
          </div>
        )
      )}
    </>
  );

  const quickJumpList = (state.treeEntries.length ? state.treeEntries : entries).slice(0, 12);

  const treeSlot = current.cwd ? (
    <ReviewTreeSlot
      workbench={workbench}
      cwd={lastTurn ? (summary?.cwd ?? current.cwd) : current.cwd}
      open={treeOpen}
      visible={visible}
      position={treePosition}
      groupByFolder={options.groupByFolder}
      separateGenerated={options.separateGenerated}
      entries={treeEntries}
      hasMore={state.treeNext !== null}
      loading={
        !lastTurn &&
        (state.treeLoading || (state.loading && !state.treeEntries.length))
      }
      selectedPath={treeSelected}
      onCollapse={onTreeCollapse}
      onSelect={onTreeSelect}
      onLoadMore={onTreeLoadMore}
    />
  ) : null;

  return (
    <section
      ref={panelRef}
      tabIndex={-1}
      data-resource-session={tab.ownerId}
      data-review-panel={tab.id}
      className="flex min-h-0 min-w-0 flex-1 flex-col outline-none"
    >
      {/* 极简单层工具栏：Claude 同款两级对比胶囊 + 计数 HoverCard + 精简操作 */}
      <header
        className="page-toolbar window-no-drag shrink-0"
        data-size="panel"
        data-tabs
      >
        <div className="page-toolbar-content">
          <div className="flex min-w-0 items-center gap-1.5">
            <DropdownMenu
              onOpenChange={(open) => {
                if (!open) return;
                setBranchSearch("");
                void loadReferences();
              }}
            >
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="flex h-7 max-w-52 min-w-0 shrink items-center gap-1 rounded-md border border-border/50 bg-transparent px-2 text-xs font-medium text-foreground hover:bg-sidebar-row-fill data-[state=open]:bg-sidebar-row-fill soft-ring focus-visible:soft-ring-active"
                >
                  <span className="min-w-0 truncate">{comparePillLabel}</span>
                  <IconChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                side="bottom"
                sideOffset={4}
                className="w-60 overflow-visible p-1"
              >
                <DropdownMenuItem
                  className="cursor-pointer gap-2"
                  disabled={!current.isProjectWorkspace}
                  onSelect={() => changeScope("branch")}
                >
                  <span className="font-medium">{t("changes.scope.all")}</span>
                  {scope === "branch" && (
                    <IconCheck className="ml-auto size-3.5 text-info" />
                  )}
                  <span
                    className={
                      "truncate text-2xs text-muted-foreground" +
                      (scope === "branch" ? "" : " ml-auto")
                    }
                  >
                    {t("changes.compare.vsBase", { base: effectiveBase })}
                  </span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="cursor-pointer gap-2"
                  disabled={!current.isProjectWorkspace}
                  onSelect={() => changeScope("uncommitted")}
                >
                  <span>{t("changes.scope.uncommitted")}</span>
                  {scope === "uncommitted" && (
                    <IconCheck className="ml-auto size-3.5 text-info" />
                  )}
                  <span
                    className={
                      "text-2xs text-muted-foreground" +
                      (scope === "uncommitted" ? "" : " ml-auto")
                    }
                  >
                    {t("changes.compare.uncommittedHint")}
                  </span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="cursor-pointer gap-2"
                  onSelect={() => changeScope("lastTurn")}
                >
                  <span>{t("changes.scope.lastTurn")}</span>
                  {scope === "lastTurn" && (
                    <IconCheck className="ml-auto size-3.5 text-info" />
                  )}
                </DropdownMenuItem>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger
                    className="cursor-pointer text-sm"
                    disabled={!current.isProjectWorkspace}
                  >
                    <span className="flex-1">{t("changes.scope.commit")}</span>
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="w-80 p-1">
                    {referenceStatus.loading && !state.references ? (
                      <div className="flex items-center justify-center gap-2 px-3 py-4 text-xs text-muted-foreground">
                        <IconLoader2 className="size-3.5 animate-spin" />
                        {t("changes.git.loadingReferences")}
                      </div>
                    ) : referenceStatus.failed && !state.references ? (
                      <p className="px-3 py-4 text-center text-xs text-muted-foreground">
                        {t("changes.git.referencesLoadFailed")}
                      </p>
                    ) : commits.length ? (
                      commits.map((value) => (
                        <DropdownMenuItem
                          key={value.id}
                          className="cursor-pointer gap-3 py-1.5"
                          onSelect={() =>
                            changeScope("commit", { commit: value.id })
                          }
                        >
                          <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                            {value.subject}
                          </span>
                          <span className="shrink-0 text-2xs text-muted-foreground">
                            {formatCommitTime(value.authoredAt)}
                          </span>
                        </DropdownMenuItem>
                      ))
                    ) : (
                      <p className="px-3 py-4 text-center text-xs text-muted-foreground">
                        {t("changes.git.noCommits")}
                      </p>
                    )}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuSeparator />
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger
                    className="cursor-pointer gap-1.5 text-sm"
                    disabled={!current.isProjectWorkspace}
                  >
                    <span className="flex-1">{t("changes.compare.compareAgainst")}</span>
                    <span className="max-w-28 truncate text-2xs text-muted-foreground">
                      {effectiveBase}
                    </span>
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="flex w-64 flex-col overflow-hidden p-0">
                    <div className="flex items-center gap-2 border-b border-border/60 px-2.5 py-1.5">
                      <IconSearch className="size-3.5 shrink-0 text-muted-foreground" />
                      <Input
                        value={branchSearch}
                        onChange={(event) => setBranchSearch(event.target.value)}
                        aria-label={t("changes.git.searchBranches")}
                        placeholder={t("changes.git.searchBranches")}
                        className="h-7 border-0 bg-transparent px-0 py-0 text-xs shadow-none focus-visible:ring-0"
                        onKeyDown={(event) => event.stopPropagation()}
                      />
                    </div>
                    <div className="max-h-60 overflow-y-auto p-1">
                      {referenceStatus.loading && !state.references ? (
                        <div className="flex items-center justify-center gap-2 px-2 py-3 text-2xs text-muted-foreground">
                          <IconLoader2 className="size-3.5 animate-spin" />
                          {t("changes.git.loadingReferences")}
                        </div>
                      ) : branches.length ? (
                        branches.map((branch) => {
                          const isCurrent = branch === effectiveBase;
                          const isDefault = branch === defaultBranchName;
                          return (
                            <DropdownMenuItem
                              key={branch}
                              className="cursor-pointer gap-2 text-xs"
                              onSelect={() =>
                                changeScope("branch", { branch })
                              }
                            >
                              <span className="min-w-0 flex-1 truncate">
                                {branch}
                              </span>
                              {isCurrent && (
                                <IconCheck className="size-3.5 shrink-0 text-info" />
                              )}
                              {isDefault && (
                                <span className="shrink-0 text-2xs text-muted-foreground">
                                  {t("changes.compare.defaultBadge")}
                                </span>
                              )}
                            </DropdownMenuItem>
                          );
                        })
                      ) : (
                        <p className="px-2 py-3 text-center text-2xs text-muted-foreground">
                          {t("changes.git.noMatchingBranches")}
                        </p>
                      )}
                    </div>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              </DropdownMenuContent>
            </DropdownMenu>

            {/* 极简文件计数 + HoverCard（变更统计概览与快速文件跳转） */}
            <HoverCard openDelay={180} closeDelay={140}>
              <HoverCardTrigger asChild>
                <button
                  type="button"
                  className="inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-full px-1.5 text-xs text-muted-foreground hover:bg-sidebar-row-fill hover:text-foreground"
                >
                  <span className="tabular-nums">
                    {t("changes.compare.fileCount", { count: n(count) })}
                  </span>
                </button>
              </HoverCardTrigger>
              <HoverCardContent
                align="start"
                side="bottom"
                className="w-76 space-y-2.5 p-3 text-xs"
              >
                <div className="flex items-center justify-between">
                  <span className="font-medium text-foreground">
                    {t("changes.compare.overviewTitle")}
                  </span>
                  <span className="tabular-nums text-2xs">
                    <span className="font-medium text-success">
                      +{n(stats.added)}
                    </span>
                    <span className="ml-1.5 font-medium text-destructive">
                      −{n(stats.removed)}
                    </span>
                  </span>
                </div>
                <div className="space-y-1 border-b border-border/50 pb-2 text-2xs text-muted-foreground">
                  {!lastTurn && state.branch && (
                    <div className="flex justify-between gap-3">
                      <span>{t("changes.compare.currentBranch")}</span>
                      <span className="truncate font-mono text-foreground">
                        {state.branch}
                      </span>
                    </div>
                  )}
                  {!lastTurn && (
                    <div className="flex justify-between gap-3">
                      <span>{t("changes.compare.baseRef")}</span>
                      <span className="truncate font-mono text-foreground">
                        {scope === "uncommitted"
                          ? "HEAD"
                          : state.resolvedReference || effectiveBase}
                      </span>
                    </div>
                  )}
                  {lastTurn && summary && (
                    <div className="flex justify-between gap-3">
                      <span>{t("changes.scope.lastTurn")}</span>
                      <span className="tabular-nums text-foreground">
                        {d(summary.recordedAt, {
                          month: "numeric",
                          day: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                    </div>
                  )}
                  <div className="flex justify-between gap-3">
                    <span>{t("changes.compare.fileDistribution")}</span>
                    <span className="tabular-nums text-foreground">
                      {statusSummary.modified > 0 && `M ${n(statusSummary.modified)} `}
                      {statusSummary.added > 0 && `A ${n(statusSummary.added)} `}
                      {statusSummary.deleted > 0 && `D ${n(statusSummary.deleted)}`}
                      {count === 0 && "0"}
                    </span>
                  </div>
                  {draftComments.length > 0 && (
                    <div className="flex justify-between gap-3">
                      <span>{t("changes.compare.unresolvedComments")}</span>
                      <span className="tabular-nums font-medium text-info">
                        {n(draftComments.length)}
                      </span>
                    </div>
                  )}
                </div>
                {quickJumpList.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-3xs text-muted-foreground">
                      {t("changes.compare.quickJump")}
                    </div>
                    <div className="max-h-44 space-y-0.5 overflow-y-auto">
                      {quickJumpList.map((entry) => {
                        const rel = displayPath(entry.path);
                        const itemStat = statsFor(entry);
                        const itemCode = reviewStatusCode(entry.code);
                        return (
                          <button
                            key={entry.path}
                            type="button"
                            className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-2xs hover:bg-sidebar-row-fill"
                            onClick={() =>
                              onTreeSelect(
                                controller?.absolute(entry.path) ?? entry.path,
                              )
                            }
                          >
                            <FileTypeIcon name={fileName(entry.path)} />
                            <span className="min-w-0 flex-1 truncate text-foreground">
                              {splitShortPath(rel).name}
                            </span>
                            {(itemStat.added > 0 || itemStat.removed > 0) ? (
                              <span className="shrink-0 tabular-nums text-3xs">
                                <span className="text-success">
                                  +{n(itemStat.added)}
                                </span>
                                <span className="ml-1 text-destructive">
                                  −{n(itemStat.removed)}
                                </span>
                              </span>
                            ) : (
                              <span
                                className={
                                  "shrink-0 text-3xs font-medium " +
                                  reviewStatusTone(itemCode)
                                }
                              >
                                {itemCode}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </HoverCardContent>
            </HoverCard>
          </div>
        </div>

        <div className="page-toolbar-actions window-no-drag">
          {draftComments.length > 0 && (
            <div className="inline-flex items-center gap-0.5">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="page-toolbar-button"
                    aria-label={t("changes.compare.prevComment")}
                    onClick={() => jumpComment(-1)}
                  >
                    <IconChevronUp />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {t("changes.compare.prevComment")}
                </TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="page-toolbar-button"
                    aria-label={t("changes.compare.nextComment")}
                    onClick={() => jumpComment(1)}
                  >
                    <IconChevronDown />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {t("changes.compare.nextComment")}
                </TooltipContent>
              </Tooltip>
            </div>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                className={
                  findOpen
                    ? "bg-accent/60 text-foreground"
                    : "page-toolbar-button"
                }
                aria-label={t("changes.compare.findInChanges")}
                aria-pressed={findOpen}
                onClick={() => {
                  setFindOpen((prev) => {
                    const next = !prev;
                    if (!next) setFindQuery("");
                    else requestAnimationFrame(() => findInputRef.current?.focus());
                    return next;
                  });
                }}
              >
                <IconSearch />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {t("changes.compare.findInChanges")}
            </TooltipContent>
          </Tooltip>
          {current.cwd && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className={
                    treeOpen
                      ? "bg-accent/60 text-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }
                  aria-label={treeToggleLabel}
                  aria-pressed={treeOpen}
                  onClick={() => panels.toggleReviewTree(scopeKey)}
                >
                  <IconSubtask />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{treeToggleLabel}</TooltipContent>
            </Tooltip>
          )}
          {/* 对齐 Claude 降噪：顶层只暴露最常用 3 项，其余折叠进二级「更多设置」 */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                className="text-muted-foreground hover:text-foreground data-[state=open]:bg-accent/60 data-[state=open]:text-foreground"
                aria-label={t("changes.header.reviewOptions")}
              >
                <IconDots />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              side="bottom"
              sideOffset={4}
              className="w-56 p-1"
            >
              <DropdownMenuItem
                className={MENU_ITEM}
                onSelect={() => toggleOption("sideBySide")}
              >
                <span className="flex-1">{t("changes.options.sideBySide")}</span>
                {options.sideBySide && <IconCheck className="size-3.5 text-info" />}
              </DropdownMenuItem>
              <DropdownMenuItem
                className={MENU_ITEM}
                onSelect={() => toggleOption("wordWrap")}
              >
                <span className="flex-1">{t("changes.options.wordWrap")}</span>
                {options.wordWrap && <IconCheck className="size-3.5 text-info" />}
              </DropdownMenuItem>
              <DropdownMenuItem
                className={MENU_ITEM}
                onSelect={() => toggleOption("showWhitespace")}
              >
                <span className="flex-1">
                  {t("changes.options.hideWhitespaceOption")}
                </span>
                {!options.showWhitespace && (
                  <IconCheck className="size-3.5 text-info" />
                )}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className="cursor-pointer text-sm">
                  <span>{t("changes.options.moreSettings")}</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-56 p-1">
                  <DropdownMenuItem
                    className={MENU_ITEM}
                    onSelect={() => toggleOption("wordDiffs")}
                  >
                    <span className="flex-1">
                      {t("changes.options.enableWordDiffs")}
                    </span>
                    {options.wordDiffs && (
                      <IconCheck className="size-3.5 text-info" />
                    )}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className={MENU_ITEM}
                    onSelect={() => toggleOption("loadFullFiles")}
                  >
                    <span className="flex-1">
                      {t("changes.options.loadFullFiles")}
                    </span>
                    {options.loadFullFiles && (
                      <IconCheck className="size-3.5 text-info" />
                    )}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className={MENU_ITEM}
                    onSelect={() => toggleOption("richPreview")}
                  >
                    <span className="flex-1">
                      {t("changes.options.enableRichPreview")}
                    </span>
                    {options.richPreview && (
                      <IconCheck className="size-3.5 text-info" />
                    )}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    className={MENU_ITEM}
                    onSelect={() => toggleOption("groupByFolder")}
                  >
                    <span className="flex-1">
                      {t("changes.options.groupByFolder")}
                    </span>
                    {options.groupByFolder && (
                      <IconCheck className="size-3.5 text-info" />
                    )}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className={MENU_ITEM}
                    onSelect={() => toggleOption("separateGenerated")}
                  >
                    <span className="flex-1">
                      {t("changes.options.separateGenerated")}
                    </span>
                    {options.separateGenerated && (
                      <IconCheck className="size-3.5 text-info" />
                    )}
                  </DropdownMenuItem>
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger className="cursor-pointer text-sm">
                      <span>{t("changes.options.fileListPosition")}</span>
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="w-36 p-1">
                      {POSITION_CHOICES.map((choice) => (
                        <DropdownMenuItem
                          key={choice.value}
                          className={MENU_ITEM}
                          onSelect={() =>
                            setOption("fileListPosition", choice.value)
                          }
                        >
                          <span className="flex-1">{t(choice.labelKey)}</span>
                          {options.fileListPosition === choice.value && (
                            <IconCheck className="size-3.5 text-info" />
                          )}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    className={MENU_ITEM}
                    disabled={!count || !controller}
                    onSelect={toggleAll}
                  >
                    {shouldCollapseAll ? <IconFold /> : <IconArrowsMoveVertical />}
                    <span>{collapseLabel}</span>
                  </DropdownMenuItem>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className={MENU_ITEM}
                disabled={manualRefresh || busy || !controller}
                onSelect={() => void refresh()}
              >
                <IconRefresh className={manualRefresh || busy ? "animate-spin" : ""} />
                <span>{t("changes.header.refresh")}</span>
              </DropdownMenuItem>
              <DropdownMenuItem
                className={MENU_ITEM}
                disabled={!count || !controller}
                onSelect={() => void copyPatch()}
              >
                <IconClipboardCopy />
                {t("changes.options.copyGitApply")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1">
        {/* 更改内查找浮条（⌘F 唤出） */}
        {findOpen && (
          <div className="surface-card absolute right-3 top-2 z-30 flex w-64 items-center gap-1.5 rounded-lg border border-border bg-popover px-2.5 py-1.5 shadow-md">
            <IconSearch className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              ref={findInputRef}
              type="text"
              value={findQuery}
              onChange={(event) => setFindQuery(event.target.value)}
              placeholder={t("changes.compare.findPlaceholder")}
              aria-label={t("changes.compare.findInChanges")}
              className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
            />
            {findQuery && (
              <span className="shrink-0 text-3xs tabular-nums text-muted-foreground">
                {n(filteredEntries.length)}/{n(entries.length)}
              </span>
            )}
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t("common.close")}
              onClick={() => {
                setFindOpen(false);
                setFindQuery("");
              }}
            >
              <IconX className="size-3" />
            </Button>
          </div>
        )}

        {treePosition === "left" && treeSlot}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div key={scope} className="flex min-h-0 flex-1 flex-col">
            {lastTurn ? turnView : gitView}
          </div>
        </div>
        {treePosition === "right" && treeSlot}
      </div>

      <Dialog
        open={!!discard}
        onOpenChange={(open) => {
          if (!open) setDiscard(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t("changes.git.discardTitle")}</DialogTitle>
            <DialogDescription>
              <span className="block">
                {t("changes.git.discardDescription", {
                  path: discard
                    ? displayFilePath(discard.path, { cwd: current.cwd })
                    : "",
                })}
              </span>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDiscard(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (discard) mutate("discard", discard);
                setDiscard(null);
              }}
            >
              {t("changes.git.restore")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
});

const ReviewTreeSlot = memo(function ReviewTreeSlot({
  workbench,
  cwd,
  open,
  visible,
  position,
  groupByFolder,
  separateGenerated,
  entries,
  hasMore,
  loading,
  selectedPath,
  onCollapse,
  onSelect,
  onLoadMore,
}: {
  workbench: NonNullable<ReturnType<typeof useApplication>["workbench"]>;
  cwd: string;
  open: boolean;
  visible: boolean;
  position: "left" | "right";
  groupByFolder: boolean;
  separateGenerated: boolean;
  entries: readonly { path: string; code: string }[];
  hasMore: boolean;
  loading: boolean;
  selectedPath?: string;
  onCollapse(): void;
  onSelect(path: string): void;
  onLoadMore(): void | Promise<void>;
}) {
  const width = useStore(workbench.store, (s) => s.treeWidth);
  const onResize = useCallback(
    (next: number) => workbench.setTreeWidth(next),
    [workbench],
  );
  return (
    <ReviewTree
      cwd={cwd}
      open={open}
      visible={visible}
      position={position}
      groupByFolder={groupByFolder}
      separateGenerated={separateGenerated}
      entries={entries}
      hasMore={hasMore}
      loading={loading}
      selectedPath={selectedPath}
      width={width}
      onResize={onResize}
      onCollapse={onCollapse}
      onSelect={onSelect}
      onLoadMore={onLoadMore}
    />
  );
});

function HoverAction({
  label,
  className = "",
  onClick,
  children,
}: {
  label: string;
  className?: string;
  onClick(): void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      className={HOVER_ACTION + className}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
    >
      {children}
    </button>
  );
}

function versionPreview(versions?: GitFileVersions) {
  const side = versions?.new.exists
    ? versions.new
    : versions?.old.exists
      ? versions.old
      : undefined;
  return side?.base64 && side.mimeType
    ? { base64: side.base64, mimeType: side.mimeType }
    : undefined;
}

const ReviewFile = memo(function ReviewFile({
  entry,
  controller,
  ownerId,
  visible,
  options,
  searchQuery,
}: {
  entry: ReviewEntry;
  controller: ReviewController | null;
  ownerId: string;
  visible: boolean;
  options: ChangeViewOptions;
  searchQuery: string;
}) {
  const { t } = useCoreMessages(),
    { contents, hasError, errorMessage } = useStore(
      controller?.store ?? empty,
      useShallow((s) => ({
        contents: s.contents.get(entry.path),
        hasError: s.contentErrors.has(entry.path),
        errorMessage: s.contentErrors.get(entry.path),
      })),
    ),
    context = controller?.context,
    lastTurn = context?.scope === "lastTurn",
    preview = contents?.preview ?? versionPreview(contents?.versions),
    [previewFailed, setPreviewFailed] = useState(false);
  useEffect(() => setPreviewFailed(false), [preview?.base64, preview?.mimeType]);
  const richPreview = options.richPreview && !previewFailed;
  const full = contents?.texts.kind === "text";
  const diffOptions = useMemo(
    () => ({
      ...options,
      richPreview,
      loadFullFiles: full && options.loadFullFiles,
    }),
    [options, richPreview, full],
  );
  if (hasError)
    return lastTurn ? (
      <p className="px-3 py-4 text-xs text-muted-foreground">
        {t("changes.diff.unavailable")}
      </p>
    ) : (
      <div className="mx-2 my-1 rounded-md bg-destructive/8 px-2.5 py-2 text-xs text-destructive">
        {errorMessage || t("changes.git.operationFailed")}
      </div>
    );
  if (!contents)
    return (
      <div
        role="status"
        className="flex items-center justify-center gap-2 py-5 text-xs text-muted-foreground"
      >
        <IconLoader2 className="size-3.5 animate-spin" />
        {t("changes.diff.loading")}
      </div>
    );
  if (richPreview && preview?.mimeType.startsWith("image/"))
    return (
      <div className="flex justify-center px-3 py-2">
        <img
          src={`data:${preview.mimeType};base64,${preview.base64}`}
          alt={t("changes.diff.previewAlt", { path: entry.path })}
          className="max-h-[28rem] max-w-full rounded-md object-contain"
          onError={() => setPreviewFailed(true)}
        />
      </div>
    );
  if (richPreview && preview?.mimeType === "application/pdf")
    return (
      <div className="px-3 py-2">
        <object
          data={`data:application/pdf;base64,${preview.base64}`}
          type="application/pdf"
          className="h-96 w-full rounded-md border border-border/50"
          onError={() => setPreviewFailed(true)}
        >
          <p className="py-4 text-center text-xs text-muted-foreground">
            {t("changes.diff.previewFailed")}
          </p>
        </object>
      </div>
    );
  const fullTexts = contents.texts.kind === "text" ? contents.texts : null;
  const scopeId =
    context?.scope === "lastTurn"
      ? `turn:${context.summary?.seq ?? 0}`
      : `${context?.scope ?? "branch"}:${context?.reference ?? ""}`;
  return (
    <DiffContent
      path={controller?.absolute(entry.path) ?? entry.path}
      leftPath={
        entry.oldPath ? controller?.absolute(entry.oldPath) : undefined
      }
      before={fullTexts?.before ?? null}
      after={fullTexts?.after ?? null}
      diff={contents.diff}
      ownerId={ownerId}
      scopeId={scopeId}
      visible={visible}
      options={diffOptions}
      versions={contents.versions}
      searchQuery={searchQuery}
    />
  );
});
