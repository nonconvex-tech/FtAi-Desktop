import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import {
  IconArrowsMoveVertical,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconClipboardCopy,
  IconDots,
  IconFold,
  IconGitBranch,
  IconHistory,
  IconRefresh,
  IconSearch,
  IconSubtask,
  IconX,
} from "@tabler/icons-react";
import { cn } from "@/lib/utils";
import { createCommentDrafts } from "@/stores/react/comment-drafts";
import type { PanelTab } from "@/stores/react/panel-state";
import { reviewStat, type Review, type ReviewEntry } from "@/stores/react/review";
import { useApplication } from "@/composables/react/useApplication";
import { useShell } from "@/composables/react/useShell";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { resolveSessionWorkspace } from "@/lib/workspace";
import { reviewRange, type ReviewSelection } from "@/lib/change-scope";
import {
  resolveTreeSidebarSide,
  type ChangeViewOptions,
  type TreeSidebarPosition,
} from "@/lib/change-view-options";
import { displayFileName, displayFilePath } from "@/lib/path-display";
import { isAdditionCode, reviewStatusCode } from "@/lib/review-tree";
import { findTurnChanges } from "@/lib/turn-changes";
import { Button } from "../ui/Button";
import { IconButton } from "../ui/IconButton";
import { Notice } from "../ui/Notice";
import { SearchInput } from "../ui/SearchInput";
import { Spinner } from "../ui/Spinner";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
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
import { EmptyState } from "../ui/EmptyState";
import { Toolbar, ToolbarActions, ToolbarContent } from "../ui/Toolbar";
import { LoadingRow } from "../ui/LoadingRow";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "../ui/HoverCard";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
import { FileTypeIcon } from "./FileTypeIcon";
import { DiffStat, ReviewFiles, splitShortPath } from "./ReviewFiles";
import {
  comparisonBase,
  ReviewRangeMenu,
  useComparisonOptions,
  type ComparisonOptions,
} from "./ReviewRangeMenu";
import { ReviewTree, StatusCode } from "./ReviewTree";
import { TreeRow } from "./TreeRow";

type ReviewTab = Extract<PanelTab, { kind: "review" }>;

const EMPTY_DRAFT_COMMENTS: readonly never[] = [];
// 顶栏「快速跳转」最多列出的文件数。
const QUICK_JUMP_LIMIT = 12;
/** ChangeViewOptions 中可开关的布尔选项。 */
type BooleanOption = {
  [K in keyof ChangeViewOptions]: ChangeViewOptions[K] extends boolean
    ? K
    : never;
}[keyof ChangeViewOptions];
const POSITION_CHOICES: { value: TreeSidebarPosition; labelKey: string }[] = [
  { value: "auto", labelKey: "sidePanel.fileTree.positionAuto" },
  { value: "left", labelKey: "sidePanel.fileTree.positionLeft" },
  { value: "right", labelKey: "sidePanel.fileTree.positionRight" },
];

/** 由选择与会话算出实际对比什么，范围变了就换一个审阅对象；其余都交给 ReviewView。 */
export const ReviewPanel = memo(function ReviewPanel({
  tab,
  visible,
}: {
  tab: ReviewTab;
  visible: boolean;
}) {
  const app = useApplication(),
    { panels } = useShell(),
    workbench = app.workbench!,
    scopeKey = panels.find(tab.id)?.key ?? "chat:" + tab.ownerId;
  const { cwd, project } = useStore(
      app.workspace.store,
      useShallow((s) => {
        const resolved = resolveSessionWorkspace(s.sessions.get(tab.ownerId), [...s.projects]);
        return { cwd: resolved.cwd, project: resolved.isProjectWorkspace && !!resolved.cwd };
      }),
    ),
    chosen = useStore(panels.store, (s) => s.scopes.get(scopeKey)?.review),
    lastScope = useStore(workbench.store, (s) => s.scope),
    showWhitespace = useStore(workbench.store, (s) => s.options.showWhitespace),
    selection = useMemo(() => chosen ?? { scope: lastScope }, [chosen, lastScope]),
    bases = useComparisonOptions(cwd, project && visible),
    { scope, reference } = reviewRange(selection, project, bases.value),
    [commentDrafts] = useState(createCommentDrafts),
    // 自动跟着的那一轮有评论没写完：来了新一轮也先不换，写完或取消后再换
    writingTurn = useStore(
      commentDrafts.store,
      ({ drafts, written }) =>
        drafts.find(({ id, latestTurn }) => latestTurn && written.has(id))?.latestTurn,
    ),
    summary = useStore(app.workspace.messages.store, (s) =>
      scope === "lastTurn"
        ? findTurnChanges(s.messages.get(tab.ownerId), selection.turnId ?? writingTurn)
        : undefined,
    ),
    key = JSON.stringify([cwd, scope, reference, summary?.sessionId, summary?.seq]);

  const review = useMemo(
    () =>
      workbench.review(
        { cwd, scope, reference, summary },
        commentDrafts.within(key, selection.turnId ? undefined : summary?.turnId),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- key 就是这几项
    [workbench, key],
  );
  useEffect(() => {
    review.setVisible(visible);
    return () => review.setVisible(false);
  }, [review, visible]);
  useEffect(() => review.setShowWhitespace(showWhitespace), [review, showWhitespace]);

  // 写了一半的评论只在这个面板里：切去别的会话时面板要保留
  const unfinished = useStore(commentDrafts.store, (s) => s.written.size > 0);
  useEffect(() => {
    if (unfinished) return workbench.markReviewEditing(tab.ownerId);
  }, [workbench, tab.ownerId, unfinished]);
  useEffect(
    () =>
      commentDrafts.store.subscribe(({ drafts }, before) => {
        if (drafts.length < before.drafts.length) void review.release();
      }),
    [commentDrafts, review],
  );
  const saved = useStore(
    app.workspace.drafts.store,
    (s) => s.drafts.get(tab.ownerId)?.draftReviewComments ?? EMPTY_DRAFT_COMMENTS,
  );
  useEffect(() => commentDrafts.prune(saved), [commentDrafts, saved]);

  // 从对话里点开某个文件，每次点开只定位一次
  const revealed = useRef<number>();
  useEffect(() => {
    if (revealed.current === tab.revealSeq) return;
    revealed.current = tab.revealSeq;
    if (tab.path && scope === "lastTurn") review.reveal(tab.path, true);
  }, [review, scope, tab.path, tab.revealSeq]);

  const select = useCallback(
    (change: Partial<ReviewSelection> & Pick<ReviewSelection, "scope">) => {
      panels.selectReview(scopeKey, { ...selection, turnId: undefined, ...change });
      workbench.setReviewScope(change.scope);
    },
    [panels, workbench, scopeKey, selection],
  );
  return (
    <ReviewView
      tab={tab}
      visible={visible}
      scopeKey={scopeKey}
      review={review}
      project={project}
      selection={selection}
      bases={bases}
      onSelect={select}
    />
  );
});

function ReviewView({
  tab,
  visible,
  scopeKey,
  review,
  project,
  selection,
  bases,
  onSelect,
}: {
  tab: ReviewTab;
  visible: boolean;
  scopeKey: string;
  review: Review;
  project: boolean;
  selection: ReviewSelection;
  bases: ComparisonOptions;
  onSelect(change: Partial<ReviewSelection> & Pick<ReviewSelection, "scope">): void;
}) {
  const app = useApplication(),
    { panels } = useShell(),
    { t, n, d } = useCoreMessages(),
    workbench = app.workbench!,
    findInputRef = useRef<HTMLInputElement>(null),
    commentCursorRef = useRef(-1),
    [discard, setDiscard] = useState<ReviewEntry | null>(null),
    [findOpen, setFindOpen] = useState(false),
    [findQuery, setFindQuery] = useState(""),
    [auxiliaryOpen, setAuxiliaryOpen] = useState(false);
  const { cwd, scope, summary } = review.context,
    lastTurn = scope === "lastTurn",
    draftComments = useStore(
      app.workspace.drafts.store,
      (s) => s.drafts.get(tab.ownerId)?.draftReviewComments ?? EMPTY_DRAFT_COMMENTS,
    ),
    options = useStore(workbench.store, (s) => s.options),
    treeOpen = useStore(panels.store, (s) => s.scopes.get(scopeKey)?.reviewTreeOpen ?? false);
  const state = useStore(
      review.store,
      useShallow((s) => ({
        entries: s.entries,
        total: s.total,
        complete: s.complete,
        files: s.files,
        loading: s.loading,
        error: s.error,
        outcome: s.outcome,
        emptyReason: s.emptyReason,
        availability: s.availability,
        busy: s.busy,
        branch: s.branch,
        resolvedReference: s.resolvedReference,
        collapsed: s.collapsed,
        selected: s.selected,
      })),
    ),
    { entries, files } = state,
    busy = state.busy || state.loading;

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
        requestAnimationFrame(() => findInputRef.current?.focus({ preventScroll: true }));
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

  const stats = useMemo(
    () =>
      entries.reduce(
        (total, entry) => {
          const { added, removed } = reviewStat(entry, files);
          return { added: total.added + added, removed: total.removed + removed };
        },
        { added: 0, removed: 0 },
      ),
    [entries, files],
  );

  // 文件状态分布统计，收进顶栏计数 HoverCard；只列数量大于 0 的状态。
  const statusDistribution = useMemo(() => {
    let added = 0,
      modified = 0,
      deleted = 0;
    for (const entry of entries) {
      const code = reviewStatusCode(entry.code);
      if (isAdditionCode(code)) added += 1;
      else if (code === "D") deleted += 1;
      else modified += 1;
    }
    return (
      [
        ["M", modified],
        ["A", added],
        ["D", deleted],
      ] as const
    ).filter(([, value]) => value > 0);
  }, [entries]);

  // 搜索过滤：输入关键词时保留路径或已加载 diff 内容命中的文件。
  const filteredEntries = useMemo(() => {
    const q = findQuery.trim().toLocaleLowerCase();
    if (!q) return entries;
    const { files } = review.store.getState();
    return entries.filter((entry) => {
      if (entry.path.toLocaleLowerCase().includes(q)) return true;
      const diff = files.get(entry.path)?.contents?.diff;
      return diff ? diff.toLocaleLowerCase().includes(q) : true;
    });
  }, [entries, findQuery, review]);

  const treeEntries = useMemo(
    () =>
      entries.map((entry) => ({
        path: review.absolute(entry.path),
        code: reviewStatusCode(entry.code),
      })),
    [entries, review],
  );

  function setOption<K extends keyof ChangeViewOptions>(
    key: K,
    value: ChangeViewOptions[K],
  ) {
    workbench.setOptions({ ...options, [key]: value });
  }
  function toggleOption(key: BooleanOption) {
    setOption(key, !options[key]);
  }
  function optionItem(
    key: BooleanOption,
    label: string,
    checked = options[key],
  ) {
    return (
      <DropdownMenuCheckboxItem
        checked={checked}
        onCheckedChange={() => toggleOption(key)}
      >
        {label}
      </DropdownMenuCheckboxItem>
    );
  }

  const shouldCollapseAll =
    state.loading || entries.some((entry) => !state.collapsed.has(entry.path));
  function toggleAll() {
    review.setCollapsed(shouldCollapseAll ? entries.map((entry) => entry.path) : []);
  }

  const refreshing = busy || bases.loading;
  function refresh() {
    void review.refresh();
    if (scope === "commit" || scope === "branch") void bases.load();
  }

  async function copyPatch() {
    try {
      const patch = await review.patch();
      if (!patch) {
        app.foundation.notices.showNotice(
          "error",
          t("changes.options.noPatchToCopy"),
        );
        return;
      }
      await app.content.copy(review.applyCommand(patch));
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

  // 在多条评论间循环跳转并展开对应文件。
  function jumpComment(direction: 1 | -1) {
    if (!draftComments.length) return;
    const total = draftComments.length;
    commentCursorRef.current =
      (commentCursorRef.current + direction + total) % total;
    const comment = draftComments[commentCursorRef.current];
    if (comment) review.reveal(comment.path);
  }

  const treePosition = resolveTreeSidebarSide(options.fileListPosition);
  const treeToggleLabel = t(
    treeOpen ? "sidePanel.fileTree.close" : "sidePanel.fileTree.open",
  );
  const collapseLabel = t(
    shouldCollapseAll
      ? "changes.header.collapseAll"
      : "changes.header.expandAll",
  );
  const onTreeCollapse = useCallback(
    () => panels.toggleReviewTree(scopeKey),
    [panels, scopeKey],
  );

  const fileList = (
    <ReviewFiles
      key={review.id}
      review={review}
      entries={filteredEntries}
      ownerId={tab.ownerId}
      visible={visible}
      options={options}
      searchQuery={findOpen ? findQuery.trim() : ""}
      auxiliaryOpen={auxiliaryOpen}
      onAuxiliaryOpenChange={setAuxiliaryOpen}
      onDiscard={setDiscard}
    />
  );
  const turnView = summary ? (
    fileList
  ) : (
    <EmptyState
      fill
      icon={<IconHistory />}
      title={t("changes.local.emptyTitle")}
      description={t("changes.local.emptyDescription")}
    />
  );
  const gitView = (
    <>
      {state.error ? (
        <Notice tone="danger" title={state.error} className="mx-2 mt-2" />
      ) : (
        state.outcome && (
          <Notice
            tone={state.outcome.ok ? "success" : "danger"}
            title={state.outcome.message}
            className="mx-2 mt-2"
          />
        )
      )}
      {state.loading && !state.availability ? (
        <LoadingRow fill label={t("changes.git.loading")} />
      ) : state.availability && !state.availability.available ? (
        <EmptyState
          fill
          icon={<IconGitBranch />}
          title={t("changes.git.notEnabled")}
          description={
            <span
              className={cn(
                state.availability.reasonCode === "cwd-missing" && "text-destructive",
              )}
            >
              {state.availability.reason || t("changes.git.notRepository")}
            </span>
          }
          action={
            <>
              {state.availability.canInitialize && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void review.mutate("initialize").then(() => bases.load())}
                >
                  {state.busy ? <Spinner /> : <IconGitBranch />}
                  {t("changes.git.initialize")}
                </Button>
              )}
              <p className="mt-3 text-xs text-tertiary">{t("changes.git.localRecordsHint")}</p>
            </>
          }
        />
      ) : !state.availability ? null : filteredEntries.length ? (
        fileList
      ) : (
        <EmptyState
          fill
          icon={<IconCheck />}
          title={
            state.emptyReason ||
            t(
              scope === "uncommitted"
                ? "changes.git.noUncommitted"
                : scope === "commit"
                  ? "changes.git.noCommitChanges"
                  : "changes.git.noBranchChanges",
            )
          }
        />
      )}
    </>
  );

  const quickJumpList = entries.slice(0, QUICK_JUMP_LIMIT);

  const treeCwd = lastTurn ? summary?.cwd ?? cwd : cwd;
  const treeSlot = cwd ? (
    <ReviewTree
      key={treeCwd}
      cwd={treeCwd}
      open={treeOpen}
      visible={visible}
      position={treePosition}
      groupByFolder={options.groupByFolder}
      separateGenerated={options.separateGenerated}
      entries={treeEntries}
      hasMore={!state.complete}
      loading={state.loading}
      selectedPath={state.selected}
      onCollapse={onTreeCollapse}
      onSelect={review.reveal}
      onLoadMore={review.more}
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
      <Toolbar as="header" size="panel">
        <ToolbarContent>
          <div className="flex min-w-0 items-center gap-1.5">
            <ReviewRangeMenu
              scope={scope}
              selection={selection}
              project={project}
              resolvedReference={state.resolvedReference}
              options={bases}
              onSelect={onSelect}
            />

            {/* 极简文件计数 + HoverCard（变更统计概览与快速文件跳转） */}
            <HoverCard openDelay={180} closeDelay={140}>
              <HoverCardTrigger asChild>
                <Button variant="ghost" size="sm" className="shrink-0">
                  <span className="tabular-nums">
                    {t("changes.compare.fileCount", { count: n(state.total) })}
                  </span>
                </Button>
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
                  <DiffStat added={stats.added} removed={stats.removed} />
                </div>
                <div className="space-y-1 border-b border-border/50 pb-2 text-xs text-muted-foreground">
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
                          : state.resolvedReference ||
                            comparisonBase(selection, scope, "", bases.value)}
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
                    <span className="flex gap-2 tabular-nums text-foreground">
                      {statusDistribution.length
                        ? statusDistribution.map(([code, value]) => (
                            <span key={code}>
                              {code} {n(value)}
                            </span>
                          ))
                        : "0"}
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
                    <div className="text-xs text-muted-foreground">
                      {t("changes.compare.quickJump")}
                    </div>
                    <div className="max-h-44 overflow-y-auto">
                      {quickJumpList.map((entry) => {
                        const rel = review.display(entry.path);
                        const itemStat = reviewStat(entry, files);
                        return (
                          <TreeRow
                            key={entry.path}
                            onClick={() =>
                              review.reveal(review.absolute(entry.path))
                            }
                          >
                            <FileTypeIcon name={displayFileName(entry.path)} />
                            <span className="min-w-0 flex-1 truncate text-foreground">
                              {splitShortPath(rel).name}
                            </span>
                            {itemStat.added > 0 || itemStat.removed > 0 ? (
                              <DiffStat
                                added={itemStat.added}
                                removed={itemStat.removed}
                                className="shrink-0"
                              />
                            ) : (
                              <StatusCode code={reviewStatusCode(entry.code)} />
                            )}
                          </TreeRow>
                        );
                      })}
                    </div>
                  </div>
                )}
              </HoverCardContent>
            </HoverCard>
          </div>
        </ToolbarContent>

        <ToolbarActions>
          {draftComments.length > 0 && (
            <div className="inline-flex items-center gap-0.5">
              <Tooltip>
                <TooltipTrigger asChild>
                  <IconButton
                    aria-label={t("changes.compare.prevComment")}
                    onClick={() => jumpComment(-1)}
                  >
                    <IconChevronUp />
                  </IconButton>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {t("changes.compare.prevComment")}
                </TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <IconButton
                    aria-label={t("changes.compare.nextComment")}
                    onClick={() => jumpComment(1)}
                  >
                    <IconChevronDown />
                  </IconButton>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {t("changes.compare.nextComment")}
                </TooltipContent>
              </Tooltip>
            </div>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <IconButton
                aria-label={t("changes.compare.findInChanges")}
                aria-pressed={findOpen}
                onClick={() => {
                  setFindOpen((prev) => {
                    const next = !prev;
                    if (!next) setFindQuery("");
                    else
                      requestAnimationFrame(() =>
                        findInputRef.current?.focus({ preventScroll: true }),
                      );
                    return next;
                  });
                }}
              >
                <IconSearch />
              </IconButton>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {t("changes.compare.findInChanges")}
            </TooltipContent>
          </Tooltip>
          {cwd && (
            <Tooltip>
              <TooltipTrigger asChild>
                <IconButton
                  aria-label={treeToggleLabel}
                  aria-pressed={treeOpen}
                  onClick={() => panels.toggleReviewTree(scopeKey)}
                >
                  <IconSubtask />
                </IconButton>
              </TooltipTrigger>
              <TooltipContent side="bottom">{treeToggleLabel}</TooltipContent>
            </Tooltip>
          )}
          {/* 对齐 Claude 降噪：顶层只暴露最常用 3 项，其余折叠进二级「更多设置」 */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton
                aria-label={t("changes.header.reviewOptions")}
              >
                <IconDots />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              side="bottom"
              sideOffset={4}
              className="w-56"
            >
              {optionItem("sideBySide", t("changes.options.sideBySide"))}
              {/* 双栏始终换行，没有这一项可选 */}
              {!options.sideBySide && optionItem("wordWrap", t("changes.options.wordWrap"))}
              {/* 菜单文案是「隐藏空白」，与选项值 showWhitespace 相反。 */}
              {optionItem(
                "showWhitespace",
                t("changes.options.hideWhitespaceOption"),
                !options.showWhitespace,
              )}
              <DropdownMenuSeparator />
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  {t("changes.options.moreSettings")}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-56">
                  {optionItem(
                    "wordDiffs",
                    t("changes.options.enableWordDiffs"),
                  )}
                  {optionItem(
                    "loadFullFiles",
                    t("changes.options.loadFullFiles"),
                  )}
                  {optionItem(
                    "richPreview",
                    t("changes.options.enableRichPreview"),
                  )}
                  <DropdownMenuSeparator />
                  {optionItem(
                    "groupByFolder",
                    t("changes.options.groupByFolder"),
                  )}
                  {optionItem(
                    "separateGenerated",
                    t("changes.options.separateGenerated"),
                  )}
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>
                      {t("changes.options.fileListPosition")}
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent>
                      <DropdownMenuRadioGroup value={options.fileListPosition}>
                        {POSITION_CHOICES.map((choice) => (
                          <DropdownMenuRadioItem
                            key={choice.value}
                            value={choice.value}
                            onSelect={() =>
                              setOption("fileListPosition", choice.value)
                            }
                          >
                            {t(choice.labelKey)}
                          </DropdownMenuRadioItem>
                        ))}
                      </DropdownMenuRadioGroup>
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={!state.total}
                    onSelect={toggleAll}
                  >
                    {shouldCollapseAll ? (
                      <IconFold />
                    ) : (
                      <IconArrowsMoveVertical />
                    )}
                    {collapseLabel}
                  </DropdownMenuItem>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={refreshing}
                onSelect={refresh}
              >
                {refreshing ? <Spinner /> : <IconRefresh />}
                {t("changes.header.refresh")}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!state.total}
                onSelect={() => void copyPatch()}
              >
                <IconClipboardCopy />
                {t("changes.options.copyGitApply")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </ToolbarActions>
      </Toolbar>

      <div className="relative flex min-h-0 flex-1">
        {/* 更改内查找浮条（⌘F 唤出） */}
        {findOpen && (
          <div className="popover-card absolute right-3 top-2 z-30 flex w-72 items-center gap-1.5 rounded-xl p-1.5">
            <SearchInput
              ref={findInputRef}
              value={findQuery}
              onValueChange={setFindQuery}
              placeholder={t("changes.compare.findPlaceholder")}
              aria-label={t("changes.compare.findInChanges")}
              containerClassName="min-w-0 flex-1"
            />
            {findQuery && (
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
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
              <IconX />
            </Button>
          </div>
        )}

        {treePosition === "left" && treeSlot}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {lastTurn ? turnView : gitView}
        </div>
        {treePosition === "right" && treeSlot}
      </div>

      <Dialog
        open={!!discard}
        onOpenChange={(open) => {
          if (!open) setDiscard(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("changes.git.discardTitle")}</DialogTitle>
            <DialogDescription>
              {t("changes.git.discardDescription", {
                path: discard
                  ? displayFilePath(discard.path, { cwd })
                  : "",
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDiscard(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (discard) void review.mutate("discard", discard);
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
}
