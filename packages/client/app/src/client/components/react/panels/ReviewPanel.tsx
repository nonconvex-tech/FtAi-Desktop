import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import {
  IconAbc,
  IconArrowBackUp,
  IconArrowRight,
  IconArrowsMoveVertical,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClipboardCopy,
  IconDots,
  IconExternalLink,
  IconEye,
  IconEyeOff,
  IconFileDownload,
  IconFileX,
  IconFold,
  IconForms,
  IconGitBranch,
  IconGitCommit,
  IconHistory,
  IconLoader2,
  IconMinus,
  IconPhoto,
  IconPhotoOff,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSubtask,
  IconTextWrap,
  IconTextWrapDisabled,
  type Icon,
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
import { CHANGE_SCOPE_OPTIONS, type ChangeScope } from "@/lib/change-scope";
import type { ChangeViewOptions } from "@/lib/change-view-options";
import {
  displayExternalFilePath,
  displayFilePath,
  isFilePathOutsideRoots,
} from "@/lib/path-display";
import { fileName } from "@/lib/change-display";
import {
  gitStatusCode,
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
  DropdownMenuLabel,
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
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
import { DiffContent } from "./SourceText";
import { FilePathLabel } from "./FilePathLabel";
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
}));

// 视图选项：开着的项显示「关闭」的图标与文案，关着的显示「开启」
const OPTION_ITEMS: {
  key: keyof ChangeViewOptions;
  on: [Icon, string];
  off: [Icon, string];
}[] = [
  { key: "wordWrap", on: [IconTextWrapDisabled, "disableWordWrap"], off: [IconTextWrap, "enableWordWrap"] },
  { key: "loadFullFiles", on: [IconFileX, "dontLoadFullFiles"], off: [IconFileDownload, "loadFullFiles"] },
  { key: "richPreview", on: [IconPhotoOff, "disableRichPreview"], off: [IconPhoto, "enableRichPreview"] },
  { key: "wordDiffs", on: [IconForms, "disableWordDiffs"], off: [IconAbc, "enableWordDiffs"] },
  { key: "showWhitespace", on: [IconEyeOff, "hideWhitespace"], off: [IconEye, "showWhitespace"] },
];
const COMMIT_AGE_UNITS: [string, number][] = [
  ["yearsAgo", 365 * 24 * 60 * 60],
  ["monthsAgo", 30 * 24 * 60 * 60],
  ["weeksAgo", 7 * 24 * 60 * 60],
  ["daysAgo", 24 * 60 * 60],
  ["hoursAgo", 60 * 60],
  ["minutesAgo", 60],
];
// 菜单项与悬停操作区共用的几何；忙碌时按钮只降不透明度、不改布局
const MENU_ITEM = "cursor-pointer [&>svg]:text-muted-foreground";
const HOVER_ACTION = "inline-flex rounded p-0.5 text-muted-foreground hover:text-foreground";
// 粘性头的高度：Git 视图的段头 h-8、上一轮的汇总条 h-7，定位时文件头贴在它们下方
const GIT_HEADER_OFFSET = 32,
  TURN_HEADER_OFFSET = 28;

export const ReviewPanel = memo(function ReviewPanel({
  tab,
  visible,
}: {
  tab: Extract<PanelTab, { kind: "review" }>;
  visible: boolean;
}) {
  const app = useApplication(),
    { panels } = useShell(),
    { t, n, d } = useCoreMessages(),
    workbench = app.workbench!,
    scrollEl = useRef<HTMLDivElement>(null);
  // 只订阅工作区位置与对应轮次的 turnChanges 引用，避免流式正文输出每个 token 重渲染整个审阅面板。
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
    options = useStore(workbench.store, (s) => s.options),
    scopeKey = panels.find(tab.id)?.key ?? "chat:" + tab.ownerId,
    treeOpen = useStore(panels.store, (s) => s.scopes.get(scopeKey)?.reviewTreeOpen ?? true);
  const [selection, setSelection] = useState(() => {
      const saved = panels.reviewState(scopeKey) as
        | { scope?: ChangeScope; commit?: string; branch?: string }
        | undefined;
      return {
        scope: saved?.scope ?? workbench.store.getState().scope,
        commit: saved?.commit,
        branch: saved?.branch,
      };
    }),
    [controller, setController] = useState<ReviewController | null>(null),
    [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set()),
    // 分支比对的「已查看」只在本面板内存里，换范围即清空
    [viewed, setViewed] = useState<ReadonlySet<string>>(new Set()),
    [treeSelected, setTreeSelected] = useState<string>(),
    // 视口窗口化：仅在视口上下 ±900px 范围内挂载 DiffContent，避免 20~74 个展开文件产生数万 DOM/AX 节点拖慢主视图切换。
    // 无真实布局的测试环境（clientHeight === 0）自动退化为全量挂载。
    cardHeightsRef = useRef(new Map<string, number>()),
    [virtualized, setVirtualized] = useState(
      () => typeof IntersectionObserver !== "undefined",
    ),
    [inViewportPaths, setInViewportPaths] = useState<ReadonlySet<string>>(
      () => new Set(),
    ),
    [observerReady, setObserverReady] = useState(false),
    [forcedPath, setForcedPath] = useState<string | null>(null),
    [commit, setCommit] = useState(""),
    [discard, setDiscard] = useState<ReviewEntry | null>(null),
    [manualRefresh, setManualRefresh] = useState(false),
    [referenceStatus, setReferenceStatus] = useState({
      loading: false,
      failed: false,
    }),
    [branchMenuOpen, setBranchMenuOpen] = useState(false),
    [branchSearch, setBranchSearch] = useState(""),
    // 范围菜单打开时读一次「已暂存 / 未暂存」的文件数；读不到就不显示胶囊
    [scopeCounts, setScopeCounts] = useState<{ staged: number; unstaged: number } | null>(null),
    scopeCountsRequest = useRef(0);
  const scope = current.isProjectWorkspace ? selection.scope : "lastTurn",
    lastTurn = scope === "lastTurn",
    reference =
      scope === "commit"
        ? selection.commit
        : scope === "branch"
          ? selection.branch
          : undefined;
  const referenceRequest = useRef(0);
  /** 读取提交与分支；控制器把失败吞成 null，这里据此给菜单的加载中/失败态。 */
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
  // 精准订阅列表、分页、状态与增量统计（剔除高频变动的 pending / contents / contentErrors），
  // 消除多文件 diff 加载期 40–60 次全面板重渲染与 O(F^2) 统计重算。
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
      })),
    ),
    entries = state.entries,
    busy = state.busy || state.loading,
    // 上一轮的文件数就是记录里的文件，不等分批加载
    count = lastTurn ? (summary?.files.length ?? 0) : state.total;
  const reviewEditing = commit.trim().length > 0 || state.busy;
  useEffect(() => {
    if (!reviewEditing) return;
    return workbench.markReviewEditing(tab.ownerId);
  }, [workbench, tab.ownerId, reviewEditing]);
  // 每文件增删：上一轮取记录里的行数，Git 维度直接复用 controller 写入 contents 时增量维护的 stats
  const statsByPath = state.stats;
  const statsFor = (entry: ReviewEntry) =>
    lastTurn
      ? { added: entry.added ?? 0, removed: entry.removed ?? 0 }
      : (statsByPath.get(entry.path) ?? { added: 0, removed: 0 });
  const stats = useMemo(
    () =>
      (lastTurn ? (summary?.files ?? []) : entries.map(statsFor)).reduce(
        (total, value) => ({
          added: total.added + value.added,
          removed: total.removed + value.removed,
        }),
        { added: 0, removed: 0 },
      ),
    [lastTurn, summary, entries, statsByPath],
  );
  const shouldMountEntry = useCallback(
    (path: string, index: number) =>
      !virtualized ||
      (!observerReady && index < 2) ||
      inViewportPaths.has(path) ||
      forcedPath === path,
    [virtualized, observerReady, inViewportPaths, forcedPath],
  );
  // 换了一轮（会话日志里新的记录）：默认全部展开
  const turnKey =
    lastTurn && summary ? `${summary.sessionId}:${summary.seq}` : "";
  useEffect(() => setCollapsed(new Set()), [turnKey]);
  // 仅对视口邻域内且展开的条目按需加载 diff，避免对全部 entries 无条件预取。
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
    // 切到后台时冻结视口已挂载集合，切回主视图时零闪动、零重建。
    if (!visible) return;
    if (typeof IntersectionObserver === "undefined") {
      setVirtualized(false);
      return;
    }
    const root = scrollEl.current;
    // 列表尚未挂载（如首次加载转圈态或空态）时保持 virtualized 初始值，避免 entries 刚到达时瞬间全量挂载与预加载。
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
              // 若焦点正位于该文件卡片内（如正在输入评论），保持挂载不卸载。
              if (el.contains(document.activeElement)) continue;
              // 仅在 diff 内容已就绪时记录实测高度，避免把「加载中」占位高度（~56px）误记为卡片高度。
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
  // 定位请求只消费一次：会话里点文件只展开目标并收起其余，树内点击只展开目标并贴顶。
  // 目标还没分页加载时先续载，直到找到或没有下一页。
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
      // 控制器还没随范围或这一轮记录换代时不消费，免得在旧列表里找不到就丢掉请求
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
  ]);
  /** 把文件头贴到粘性头下方；平滑滚动可能被异步渲染打断，400ms 后再校正一次。 */
  function alignToTop(path: string, behavior: ScrollBehavior) {
    const container = scrollEl.current,
      element = container?.querySelector<HTMLElement>(
        `[data-review-path="${CSS.escape(path)}"]`,
      );
    if (!container || !element) return;
    const offset =
      element.getBoundingClientRect().top -
      container.getBoundingClientRect().top -
      (lastTurn ? TURN_HEADER_OFFSET : GIT_HEADER_OFFSET);
    if (Math.abs(offset) >= 2)
      container.scrollTo?.({ top: container.scrollTop + offset, behavior });
  }
  async function reveal(entry: ReviewEntry, fromTree: boolean) {
    setForcedPath(entry.path);
    // Git 维度等 diff 读完再滚动，否则区块高度随后变化会把目标推走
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
    if (scope === "branch" && !reference)
      setSelection((s) => ({
        ...s,
        branch:
          state.references!.defaultBranch ??
          state.references!.branches.find(
            (b) => b !== state.references!.currentBranch,
          ) ??
          state.references!.branches[0],
      }));
  }, [state.references, scope, reference]);
  const treeEntries = useMemo(
    () =>
      state.treeEntries.map((entry) => ({
        path: controller?.absolute(entry.path) ?? entry.path,
        code: reviewStatusCode(entry.code),
      })),
    [state.treeEntries, controller],
  );
  // 切换范围时新视图按方向滑入：去「上一轮」从左侧进，去 Git 维度从右侧进；首次挂载不做动画
  // 范围一旦离开挂载时的值就一直带入场类：类只在新视图挂载时播放一次，切回初始范围同样有过渡
  const mountScope = useRef(scope),
    scopeChanged = useRef(false);
  if (scope !== mountScope.current) scopeChanged.current = true;
  const viewTransition = !scopeChanged.current
    ? ""
      : "animate-in fade-in-0 animation-duration-[var(--sidebar-layout-motion-duration)] ease-[var(--sidebar-layout-motion-ease)] motion-reduce:animate-none " +
        (lastTurn ? "slide-in-from-left-[10px]" : "slide-in-from-right-[10px]");
  function changeScope(value: ChangeScope, commitId?: string) {
    setSelection((s) => ({
      ...s,
      scope: value,
      ...(commitId ? { commit: commitId } : {}),
    }));
    setCollapsed(new Set());
    setViewed(new Set());
    setTreeSelected(undefined);
    setForcedPath(null);
    setObserverReady(false);
    setInViewportPaths(new Set());
    cardHeightsRef.current.clear();
  }
  function option(key: keyof ChangeViewOptions) {
    workbench.setOptions({ ...options, [key]: !options[key] });
  }
  function mutate(
    action: Parameters<ReviewController["mutate"]>[0],
    entry?: ReviewEntry,
  ) {
    void controller?.mutate(action, entry, commit).then((ok) => {
      if (ok && action === "commit") setCommit("");
    });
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
    // 标记为已查看时顺手收起
    if (marking) setCollapsed((s) => new Set(s).add(path));
  }
  // 只要有展开着的文件就提供「折叠全部」，全部折叠后才换成「展开全部」；加载中先显示折叠，避免闪烁
  const shouldCollapseAll =
    state.loading ||
    (count > 0 && entries.some((entry) => !collapsed.has(entry.path)));
  function toggleAll() {
    if (!shouldCollapseAll) setCollapsed(new Set());
    // 上一轮按整份记录收起，后续分批出现的文件同样保持收起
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
      // 上一轮的记录不会再变，刷新无事可做；比对维度连同提交与分支一起重读
      await Promise.all([
        lastTurn ? undefined : controller.refresh(),
        scope === "commit" || scope === "branch"
          ? loadReferences(controller)
          : undefined,
      ]);
    } finally {
      // 手动刷新至少转 320ms，数据瞬间返回时也看得到反馈
      const remaining = 320 - (Date.now() - started);
      if (remaining > 0)
        await new Promise((resolve) => setTimeout(resolve, remaining));
      setManualRefresh(false);
    }
  }
  async function copy() {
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
    const elapsed = Math.max(0, Math.floor(Date.now() / 1_000) - authoredAt),
      match = COMMIT_AGE_UNITS.find(([, seconds]) => elapsed >= seconds);
    if (!match) return t("changes.git.commitAge.justNow");
    return t(`changes.git.commitAge.${match[0]}`, {
      count: n(Math.floor(elapsed / match[1])),
    });
  }
  /** 上一轮的工作区外文件保留绝对位置，其余按记录的工作目录显示。 */
  function displayPath(path: string) {
    if (!lastTurn) return displayFilePath(path, { cwd: current.cwd });
    const cwd = summary?.cwd ?? "";
    return isFilePathOutsideRoots(path, { cwd })
      ? displayExternalFilePath(path, cwd)
      : displayFilePath(path, { cwd });
  }
  const selectedBranch = reference ?? state.references?.defaultBranch ?? "",
    keyword = branchSearch.trim().toLocaleLowerCase(),
    branches = (state.references?.branches ?? []).filter((branch) =>
      branch.toLocaleLowerCase().includes(keyword),
    ),
    commits = state.references?.commits ?? [],
    canCommit = state.total > 0 && commit.trim().length > 0;
  const treeToggleLabel = t(
    treeOpen ? "sidePanel.fileTree.close" : "sidePanel.fileTree.open",
  );
  const collapseLabel = t(
    shouldCollapseAll ? "changes.header.collapseAll" : "changes.header.expandAll",
  );
  const onTreeCollapse = useCallback(() => {
    // 拖拽收起：宽度复位默认值，下次展开有合理宽度
    workbench.setTreeWidth(240);
    panels.toggleReviewTree(scopeKey);
  }, [workbench, panels, scopeKey]);
  const onTreeSelect = useCallback((path: string) => {
    setTreeSelected(path);
    focusRequest.current = { path, fromTree: true };
    setFocusSeq((value) => value + 1);
  }, []);
  const onTreeLoadMore = useCallback(() => controller?.loadTree(true), [controller]);
  function submitCommit() {
    if (canCommit && !busy) mutate("commit");
  }

  function fileSection(entry: ReviewEntry, index: number) {
    const expanded = !collapsed.has(entry.path),
      isViewed = viewed.has(entry.path),
      code = lastTurn
        ? entry.code
        : entry.raw
          ? gitStatusCode(entry.raw, scope === "staged")
          : reviewStatusCode(entry.code),
      path = entry.oldPath
        ? `${displayPath(entry.oldPath)} → ${displayPath(entry.path)}`
        : displayPath(entry.path),
      value = statsFor(entry),
      blocked = busy ? " pointer-events-none opacity-50" : "";
    const shouldMountBody = shouldMountEntry(entry.path, index);
    const placeholderHeight =
      cardHeightsRef.current.get(entry.path) ??
      Math.max(320, Math.min(2400, (value.added + value.removed) * 20 + 60));
    return (
      <div
        key={entry.path}
        data-review-path={entry.path}
      >
        <div
          className={
            "group sticky z-10 flex min-w-0 items-center border-b border-border/40 bg-background hover:bg-accent " +
            (lastTurn ? "top-7" : "top-8")
          }
        >
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-1.5 px-3 py-1.5 text-left soft-ring focus-visible:soft-ring-active"
            aria-expanded={expanded}
            onClick={() => toggle(entry)}
          >
            <FileTypeIcon
              name={fileName(entry.path)}
              className={isViewed ? "opacity-45" : ""}
            />
            <span title={path} className="min-w-0 max-w-full">
              <FilePathLabel
                path={path}
                className={
                  "min-w-0 max-w-full text-xs font-medium" +
                  (isViewed ? " opacity-45" : "")
                }
              />
            </span>
            <span className="shrink-0 text-3xs text-success">
              +{n(value.added)}
            </span>
            <span className="shrink-0 text-3xs text-destructive">
              −{n(value.removed)}
            </span>
            <span
              className={
                "shrink-0 text-2xs font-medium " + reviewStatusTone(code)
              }
            >
              {code}
            </span>
            {/* 悬停操作区：invisible 常驻占位，悬停时不引起布局抖动 */}
            <span className="invisible flex shrink-0 items-center gap-0.5 group-hover:visible">
              <span className={HOVER_ACTION}>
                <IconChevronRight
                  className={"size-3.5 " + (expanded ? "rotate-90" : "")}
                />
              </span>
              <HoverAction
                label={t("sidePanel.file.openInTab")}
                onClick={() =>
                  panels.openFile(controller!.absolute(entry.path), tab.ownerId)
                }
              >
                <IconExternalLink className="size-3" />
              </HoverAction>
              {entry.raw && (scope === "staged" || scope === "unstaged") && (
                <>
                  {!isAdditionCode(code) && (
                    <HoverAction
                      label={t("changes.git.discard")}
                      className={blocked}
                      onClick={() => setDiscard(entry)}
                    >
                      <IconArrowBackUp className="size-3" />
                    </HoverAction>
                  )}
                  <HoverAction
                    label={t(
                      scope === "staged"
                        ? "changes.git.unstage"
                        : "changes.git.stage",
                    )}
                    className={blocked}
                    onClick={() =>
                      mutate(scope === "staged" ? "unstage" : "stage", entry)
                    }
                  >
                    {scope === "staged" ? (
                      <IconMinus className="size-3" />
                    ) : (
                      <IconPlus className="size-3" />
                    )}
                  </HoverAction>
                </>
              )}
            </span>
            {/* 「标记为已查看」只在分支比对维度提供 */}
            {scope === "branch" && (
              <span
                role="button"
                className={
                  "flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1 py-0.5 text-2xs text-muted-foreground hover:text-foreground" +
                  (isViewed ? "" : " invisible group-hover:visible")
                }
                onClick={(event) => {
                  event.stopPropagation();
                  toggleViewed(entry.path);
                }}
              >
                {isViewed && <IconCheck className="size-3" />}
                {t(
                  isViewed
                    ? "changes.header.markedViewed"
                    : "changes.header.markViewed",
                )}
              </span>
            )}
          </button>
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
            {/* 折叠态彻底卸载 ReviewFile / DiffContent；展开态在视口邻域挂载完整 diff，远离视口用等高占位盒维持滚动条稳定 */}
            {expanded ? (
              shouldMountBody ? (
                <ReviewFile
                  entry={entry}
                  controller={controller}
                  ownerId={tab.ownerId}
                  visible={visible}
                  options={options}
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

  const turnView = (
    <div
      ref={scrollEl}
      data-review-scroll
      className="min-h-0 flex-1 overflow-y-auto"
    >
      {/* 有记录就有文件（记录只取有改动的一轮），列表随控制器分批补齐 */}
      {summary ? (
        <section className="pb-2">
          <div className="sticky top-0 z-20 flex h-7 min-w-0 items-center gap-2 border-b border-border/50 bg-background px-3">
            <IconHistory className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
              {t("changes.local.filesModified", { count: n(count) })}
            </span>
            <span className="shrink-0 text-3xs text-muted-foreground/65">
              {d(summary.recordedAt, {
                month: "numeric",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
              })}
            </span>
          </div>
          {entries.map(fileSection)}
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
      {/* 分支比对保留目标选择器；普通变更视图不重复展示分支名 */}
      {scope === "branch" && state.branch && (
        <div className="flex h-8 shrink-0 items-center gap-2 px-3 text-2xs text-muted-foreground">
          <IconGitBranch className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">{state.branch}</span>
          <IconArrowRight className="size-3 shrink-0 text-muted-foreground/60" />
          <DropdownMenu
            open={branchMenuOpen}
            onOpenChange={(open) => {
              setBranchMenuOpen(open);
              if (open) {
                setBranchSearch("");
                void loadReferences();
              }
            }}
          >
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="xs"
                className="h-7 min-w-0 gap-1 px-2 text-2xs font-normal text-foreground"
                aria-label={t("changes.git.selectComparisonBranch")}
              >
                <span className="min-w-0 max-w-44 truncate">
                  {selectedBranch || t("changes.git.selectBranch")}
                </span>
                <IconChevronDown className="size-3 shrink-0 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              side="bottom"
              sideOffset={4}
              className="flex w-72 flex-col overflow-hidden p-0"
            >
              <div className="flex items-center gap-2 border-b px-2.5 py-1.5">
                <IconSearch className="size-3.5 shrink-0 text-muted-foreground" />
                <Input
                  value={branchSearch}
                  onChange={(event) => setBranchSearch(event.target.value)}
                  aria-label={t("changes.git.searchBranches")}
                  placeholder={t("changes.git.searchBranches")}
                  className="h-8 border-0 bg-transparent px-0 py-0 text-xs"
                  // 输入不交给菜单的键盘导航与首字母跳转
                  onKeyDown={(event) => event.stopPropagation()}
                />
              </div>
              <DropdownMenuLabel className="px-3 pb-1 pt-2 text-2xs font-normal text-muted-foreground">
                {t("changes.git.branches")}
              </DropdownMenuLabel>
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1 pt-0">
                {referenceStatus.loading && !state.references ? (
                  <div className="flex items-center justify-center gap-2 px-2 py-3 text-2xs text-muted-foreground">
                    <IconLoader2 className="size-3.5 animate-spin" />
                    {t("changes.git.loadingReferences")}
                  </div>
                ) : (
                  <>
                    {branches.map((branch) => (
                      <DropdownMenuItem
                        key={branch}
                        className="cursor-pointer gap-2 text-xs"
                        onSelect={() => {
                          setSelection((s) => ({ ...s, branch }));
                          setBranchMenuOpen(false);
                        }}
                      >
                        <IconGitBranch className="size-3.5 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate">{branch}</span>
                        {branch === selectedBranch && (
                          <IconCheck className="size-3.5" />
                        )}
                      </DropdownMenuItem>
                    ))}
                    {!branches.length && (
                      <p className="px-2 py-3 text-center text-2xs text-muted-foreground">
                        {t("changes.git.noMatchingBranches")}
                      </p>
                    )}
                  </>
                )}
              </div>
            </DropdownMenuContent>
          </DropdownMenu>
          <span className="min-w-0 flex-1" />
        </div>
      )}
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
          <>
            <div
              ref={scrollEl}
              data-review-scroll
              className="min-h-0 flex-1 overflow-y-auto"
            >
              {entries.length ? (
                <section>
                  <div className="sticky top-0 z-20 flex h-8 items-center border-b border-border/50 bg-background px-3 text-xs font-medium text-muted-foreground">
                    <span>
                      {t(
                        scope === "staged"
                          ? "changes.git.staged"
                          : scope === "unstaged"
                            ? "changes.git.unstaged"
                            : scope === "commit"
                              ? "changes.git.recentCommit"
                              : "changes.git.branchChanges",
                      )}
                    </span>
                    <span className="ml-1 text-muted-foreground/60">
                      {n(state.total)}
                    </span>
                    {(scope === "staged" || scope === "unstaged") && (
                      <button
                        type="button"
                        className="ml-auto rounded px-1.5 py-1 text-2xs font-normal hover:bg-accent hover:text-foreground soft-ring focus-visible:soft-ring-active"
                        disabled={busy}
                        onClick={() =>
                          mutate(scope === "staged" ? "unstageAll" : "stageAll")
                        }
                      >
                        {t(
                          scope === "staged"
                            ? "changes.git.unstageAll"
                            : "changes.git.stageAll",
                        )}
                      </button>
                    )}
                  </div>
                  {entries.map(fileSection)}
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
                    {/* 比对没有可比对象时优先显示宿主给的原因 */}
                    {state.emptyReason ||
                      t(
                        scope === "staged"
                          ? "changes.git.noStaged"
                          : scope === "unstaged"
                            ? "changes.git.noUnstaged"
                            : scope === "commit"
                              ? "changes.git.noCommitChanges"
                              : "changes.git.noBranchChanges",
                      )}
                  </p>
                </div>
              )}
            </div>
            {scope === "staged" && (
              <footer className="shrink-0 p-2">
                <textarea
                  value={commit}
                  onChange={(event) => setCommit(event.target.value)}
                  aria-label={t("changes.git.commitPlaceholder")}
                  placeholder={t("changes.git.commitPlaceholder")}
                  disabled={busy || !state.total}
                  className="min-h-16 w-full resize-none rounded-md bg-muted/40 px-2.5 py-2 text-xs text-foreground outline-none soft-ring placeholder:text-muted-foreground/65 focus:soft-ring-active"
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey))
                      return;
                    event.preventDefault();
                    submitCommit();
                  }}
                />
                <Button
                  variant="secondary"
                  size="xs"
                  className="mt-1.5 w-full bg-accent/70 hover:bg-accent disabled:bg-muted/30 disabled:text-muted-foreground"
                  disabled={!canCommit || busy}
                  onClick={submitCommit}
                >
                  {state.busy ? (
                    <IconLoader2 className="animate-spin" />
                  ) : (
                    <IconGitCommit />
                  )}
                  {state.total
                    ? t("changes.git.commitChanges", { count: n(state.total) })
                    : t("changes.git.commit")}
                </Button>
              </footer>
            )}
          </>
        )
      )}
    </>
  );

  return (
    <section
      data-resource-session={tab.ownerId}
      data-review-panel={tab.id}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      {/* 审阅工具栏：范围切换、增删统计、展开/刷新/文件树/视图选项 */}
      <header
        className="page-toolbar window-no-drag shrink-0"
        data-size="panel"
        data-tabs
      >
        <div className="page-toolbar-content">
          <div className="flex min-w-0 shrink-0 items-center gap-1.5">
            <DropdownMenu
              onOpenChange={(open) => {
                if (!open) return;
                void loadReferences();
                const request = ++scopeCountsRequest.current;
                void controller?.scopeCounts().then((value) => {
                  if (request === scopeCountsRequest.current) setScopeCounts(value);
                });
              }}
            >
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="flex h-7 min-w-0 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-foreground hover:bg-accent/60 data-[state=open]:bg-accent/60 soft-ring focus-visible:soft-ring-active"
                >
                  <span>{t("changes.scope." + scope)}</span>
                  <span className="rounded-full bg-muted px-1.5 py-0.5 text-3xs font-normal leading-4 text-muted-foreground">
                    {n(count)}
                  </span>
                  <IconChevronDown className="size-3.5 text-muted-foreground" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                side="bottom"
                sideOffset={4}
                className="w-40 overflow-visible p-1"
              >
                {CHANGE_SCOPE_OPTIONS.map((item) =>
                  item.id === "commit" ? (
                    <DropdownMenuSub key={item.id}>
                      <DropdownMenuSubTrigger
                        className="cursor-pointer text-sm"
                        disabled={!current.isProjectWorkspace}
                      >
                        <span>{t(item.labelKey)}</span>
                      </DropdownMenuSubTrigger>
                      <DropdownMenuSubContent className="w-96 p-1">
                        {referenceStatus.loading && !state.references ? (
                          <div className="flex items-center justify-center gap-2 px-3 py-4 text-xs text-muted-foreground">
                            <IconLoader2 className="size-3.5 animate-spin" />
                            {t("changes.git.loadingReferences")}
                          </div>
                        ) : referenceStatus.failed && !state.references ? (
                          <p className="px-3 py-4 text-center text-xs text-muted-foreground">
                            {t("changes.git.referencesLoadFailed")}
                          </p>
                        ) : (
                          <>
                            {commits.map((value) => (
                              <Tooltip key={value.id}>
                                <TooltipTrigger asChild>
                                  <DropdownMenuItem
                                    className="cursor-pointer gap-3 py-1.5"
                                    onSelect={() =>
                                      changeScope("commit", value.id)
                                    }
                                  >
                                    <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                                      {value.subject}
                                    </span>
                                    <span className="shrink-0 text-2xs text-muted-foreground">
                                      {formatCommitTime(value.authoredAt)}
                                    </span>
                                  </DropdownMenuItem>
                                </TooltipTrigger>
                                <TooltipContent
                                  side="left"
                                  sideOffset={8}
                                  className="text-xs"
                                  style={{
                                    background: "var(--popover)",
                                    WebkitBackdropFilter: "none",
                                    backdropFilter: "none",
                                  }}
                                >
                                  {value.subject}
                                </TooltipContent>
                              </Tooltip>
                            ))}
                            {!commits.length && (
                              <p className="px-3 py-4 text-center text-xs text-muted-foreground">
                                {t("changes.git.noCommits")}
                              </p>
                            )}
                          </>
                        )}
                      </DropdownMenuSubContent>
                    </DropdownMenuSub>
                  ) : (
                    <DropdownMenuItem
                      key={item.id}
                      className="cursor-pointer"
                      disabled={
                        item.id !== "lastTurn" && !current.isProjectWorkspace
                      }
                      onSelect={() => changeScope(item.id)}
                    >
                      <span>{t(item.labelKey)}</span>
                      {(item.id === "staged" || item.id === "unstaged") && scopeCounts && (
                        <span className="rounded-full bg-muted px-1.5 py-0.5 text-3xs leading-4 text-muted-foreground">
                          {n(scopeCounts[item.id])}
                        </span>
                      )}
                      {scope === item.id && (
                        <IconCheck className="ml-auto size-3.5" />
                      )}
                    </DropdownMenuItem>
                  ),
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            <span className="text-3xs font-normal tabular-nums text-success">
              +{n(stats.added)}
            </span>
            <span className="text-3xs font-normal tabular-nums text-destructive">
              −{n(stats.removed)}
            </span>
          </div>
        </div>
        <div className="page-toolbar-actions window-no-drag">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                className="page-toolbar-button"
                aria-label={collapseLabel}
                disabled={!count || !controller}
                onClick={toggleAll}
              >
                {/* 成对图标同形反向：折叠向内，展开向外 */}
                {shouldCollapseAll ? <IconFold /> : <IconArrowsMoveVertical />}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{collapseLabel}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                className="page-toolbar-button"
                aria-label={t("changes.header.refresh")}
                disabled={manualRefresh || busy || !controller}
                onClick={() => void refresh()}
              >
                <IconRefresh
                  className={manualRefresh || busy ? "animate-spin" : ""}
                />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {t("changes.header.refresh")}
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
              className="w-60 p-1"
            >
              {OPTION_ITEMS.map((item) => {
                const [Glyph, label] = options[item.key]
                  ? item.on
                  : item.off;
                return (
                  <DropdownMenuItem
                    key={item.key}
                    className={MENU_ITEM}
                    onSelect={() => option(item.key)}
                  >
                    <Glyph />
                    {t("changes.options." + label)}
                  </DropdownMenuItem>
                );
              })}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className={MENU_ITEM}
                disabled={!count || !controller}
                onSelect={() => void copy()}
              >
                <IconClipboardCopy />
                {t("changes.options.copyGitApply")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div
            key={scope}
            className={"flex min-h-0 flex-1 flex-col " + viewTransition}
          >
            {lastTurn ? turnView : gitView}
          </div>
        </div>
        {/* 内嵌过滤文件树：只显示当前审阅范围内的变更文件及其路径上的文件夹 */}
        {current.cwd && (
          <ReviewTreeSlot
            workbench={workbench}
            cwd={lastTurn ? (summary?.cwd ?? current.cwd) : current.cwd}
            open={treeOpen}
            visible={visible}
            entries={treeEntries}
            hasMore={state.treeNext !== null}
            // 首批读取时树还没有条目，按整体加载中显示；之后只看树自己的续载
            loading={
              !lastTurn &&
              (state.treeLoading || (state.loading && !state.treeEntries.length))
            }
            selectedPath={treeSelected}
            onCollapse={onTreeCollapse}
            onSelect={onTreeSelect}
            onLoadMore={onTreeLoadMore}
          />
        )}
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

/** 独立订阅 treeWidth，拖拽审阅文件树宽度时只更新树自身，不触发整张审阅列表与 20 个 diff 重渲染。 */
const ReviewTreeSlot = memo(function ReviewTreeSlot({
  workbench,
  cwd,
  open,
  visible,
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

/** 文件头悬停区里的小图标操作；在整行按钮内部，点击不触发展开。用原生 title 避免 20×3 套 Radix Tooltip Fiber。 */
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
    <span
      role="button"
      title={label}
      aria-label={label}
      className={HOVER_ACTION + className}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
    >
      {children}
    </span>
  );
}

/** 富预览取新版本，删除的文件退回旧版本；只有图片和 PDF 走预览。 */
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
}: {
  entry: ReviewEntry;
  controller: ReviewController | null;
  ownerId: string;
  visible: boolean;
  options: ChangeViewOptions;
}) {
  const { t } = useCoreMessages(),
    // 按当前文件路径精准订阅，避免加载其他文件的 diff 时触发本文件 DiffContent O(N^2) 连锁重渲染。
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
  // 稳定 diffOptions 引用，避免 ReviewFile 重渲染时打破 DiffContent 的 memo。
  const diffOptions = useMemo(
    () => ({
      ...options,
      richPreview,
      loadFullFiles: full && options.loadFullFiles,
    }),
    [options, richPreview, full],
  );
  // 上一轮读不到内容按「已不可用」说明；Git 维度读取失败显示错误卡片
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
  // 预览解码失败后回到普通分支，DiffContent 也不再尝试同一张图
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
          className="h-[28rem] w-full rounded-md bg-muted/20"
        >
          <p className="px-3 py-4 text-xs text-muted-foreground">
            {t("changes.diff.previewFailed")}
          </p>
        </object>
      </div>
    );
  const texts = contents.texts;
  if (!full && lastTurn)
    return (
      <p className="px-3 py-4 text-xs text-muted-foreground">
        {t(
          texts.kind === "binary"
            ? "changes.diff.binaryFiles"
            : texts.kind === "oversized"
              ? "changes.diff.diffTooLarge"
              : "changes.diff.unavailable",
        )}
      </p>
    );
  return (
    <>
      {texts.kind === "oversized" && options.loadFullFiles && (
        <p className="px-3 py-2 text-2xs text-muted-foreground">
          {t("changes.diff.fullFileTooLarge")}
        </p>
      )}
      <DiffContent
        path={controller!.absolute(entry.path)}
        leftPath={
          entry.oldPath ? controller!.absolute(entry.oldPath) : undefined
        }
        before={texts.kind === "text" ? texts.before : null}
        after={texts.kind === "text" ? texts.after : null}
        diff={contents.diff}
        ownerId={ownerId}
        scopeId={
          context?.scope === "lastTurn"
            ? `lastTurn:${context.summary?.sessionId ?? ""}:${context.summary?.turnId ?? ""}`
            : `git:${context?.cwd}:${context?.scope}:${context?.reference ?? ""}`
        }
        visible={visible}
        // Git 维度没有完整两侧（二进制、超过 2 MB）时只渲染 git 自己的局部 diff，二进制由 meta 行说明
        options={diffOptions}
        versions={contents.versions}
      />
    </>
  );
});
