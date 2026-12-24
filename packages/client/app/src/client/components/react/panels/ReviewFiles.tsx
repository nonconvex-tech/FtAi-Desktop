import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { IconArrowBackUp, IconCheck, IconCopy, IconPencil } from "@tabler/icons-react";
import { cn } from "@/lib/utils";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useShell } from "@/composables/react/useShell";
import { isAuxiliaryChangePath, type ChangeViewOptions } from "@/lib/change-view-options";
import { displayFileName } from "@/lib/path-display";
import { isAdditionCode, reviewStatusCode, reviewStatusTone } from "@/lib/review-tree";
import { reviewStat, type Review, type ReviewEntry } from "@/stores/react/review";
import { Button } from "../ui/Button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "../ui/HoverCard";
import { LoadingRow } from "../ui/LoadingRow";
import { Notice } from "../ui/Notice";
import { Placeholder } from "../ui/Placeholder";
import { DiffContent } from "./DiffContent";
import { FileTypeIcon } from "./FileTypeIcon";
import { LoadMoreSentinel } from "./LoadMoreSentinel";
import { ExpandChevron } from "./TreeRow";

/** 文件卡片滚到底再接着画的个数。 */
const RENDER_STEP = 20;

/** 拆出文件名与简短父目录，文件头默认只露文件名 + 末段父目录，完整路径退入 HoverCard。 */
export function splitShortPath(path: string) {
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
  if (code === "A" || code === "U" || code === "?")
    return "changes.compare.statusAdded";
  if (code === "D") return "changes.compare.statusDeleted";
  if (code === "R") return "changes.compare.statusRenamed";
  return "changes.compare.statusModified";
}

/** 增删行数：全面板统一的字号与间距。 */
export function DiffStat({
  added,
  removed,
  className,
}: {
  added: number;
  removed: number;
  className?: string;
}) {
  const { n } = useCoreMessages();
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 text-xs tabular-nums",
        className,
      )}
    >
      <span className="text-success">+{n(added)}</span>
      <span className="text-destructive">−{n(removed)}</span>
    </span>
  );
}

interface Pin {
  path: string;
  /** 从对话里点开的：至少露出半屏内容就不再滚；从列表点的对齐到顶部。 */
  alone: boolean;
}

/**
 * 跳到一个文件并停在那里，返回停止函数。跳过去之后，它上方的文件还会读到内容、改变高度，
 * 所以布局每变一次就重新对齐，直到用户自己滚动。途经的文件没画过、不知道真实高度，因此直接跳，不做滚动动画。
 */
function holdInView(
  scroller: HTMLElement,
  card: HTMLElement,
  alone: boolean,
  onUserScroll: () => void,
) {
  const start = scroller.scrollTop,
    // 开始观察时就会通知一次，第一次对齐也在这里
    layout = new ResizeObserver(() => {
      const { scrollTop, clientHeight } = scroller,
        box = card.getBoundingClientRect(),
        top = scrollTop + box.top - scroller.getBoundingClientRect().top,
        enough = top + Math.min(box.height, clientHeight / 2) - clientHeight;
      scroller.scrollTop = alone ? Math.min(top, Math.max(start, enough)) : top;
    }),
    controller = new AbortController();
  layout.observe(scroller.firstElementChild!);
  for (const type of ["wheel", "pointerdown", "keydown"])
    scroller.addEventListener(type, onUserScroll, { signal: controller.signal, passive: true });
  return () => {
    layout.disconnect();
    controller.abort();
  };
}

/** 改动文件的连续列表：滚到附近才画差异，滚远了换成等高的占位。 */
export const ReviewFiles = memo(function ReviewFiles({
  review,
  entries,
  ownerId,
  visible,
  options,
  searchQuery,
  auxiliaryOpen,
  onAuxiliaryOpenChange,
  onDiscard,
}: {
  review: Review;
  /** 查找筛选后的文件。 */
  entries: readonly ReviewEntry[];
  ownerId: string;
  visible: boolean;
  options: ChangeViewOptions;
  searchQuery: string;
  auxiliaryOpen: boolean;
  onAuxiliaryOpenChange(open: boolean): void;
  onDiscard(entry: ReviewEntry): void;
}) {
  const { t, n } = useCoreMessages(),
    scrollEl = useRef<HTMLDivElement>(null),
    // 跳到并停住的文件，用户自己滚动后清空
    [pinned, setPinned] = useState<Pin | null>(null),
    [shown, setShown] = useState(RENDER_STEP);
  const { target, loading, complete } = useStore(
    review.store,
    useShallow((s) => ({ target: s.target, loading: s.loading, complete: s.complete })),
  );
  const { primary, auxiliary } = useMemo(() => {
    const aside = (entry: ReviewEntry) =>
      options.separateGenerated && isAuxiliaryChangePath(entry.path);
    return {
      primary: entries.filter((entry) => !aside(entry)),
      auxiliary: entries.filter(aside),
    };
  }, [entries, options.separateGenerated]);
  // 画到第几个只是界面的事，列表刷新不影响它
  const ordered = useMemo(
      () => (auxiliaryOpen ? [...primary, ...auxiliary] : primary),
      [primary, auxiliary, auxiliaryOpen],
    ),
    rendered = useMemo(() => ordered.slice(0, shown), [ordered, shown]);

  useEffect(() => {
    if (!target || !visible || loading) return;
    const { entries: all, collapsed } = review.store.getState(),
      entry = all.find(({ path }) => path === target.path || review.absolute(path) === target.path);
    if (!entry) {
      if (complete) review.revealed();
      else void review.more();
      return;
    }
    if (auxiliary.includes(entry) && !auxiliaryOpen) return onAuxiliaryOpenChange(true);
    const index = ordered.indexOf(entry);
    // 还没画到它：先画出来，下一轮再定位
    if (index >= shown) return setShown(index + 1);
    review.revealed();
    review.setCollapsed(
      [...(target.alone ? all.map(({ path }) => path) : collapsed)].filter(
        (path) => path !== entry.path,
      ),
    );
    setPinned({ path: entry.path, alone: target.alone });
  }, [target, visible, loading, complete, review, auxiliary, auxiliaryOpen, onAuxiliaryOpenChange, ordered, shown]);
  const unpin = useCallback(() => setPinned(null), []);

  const card = (entry: ReviewEntry) => (
    <ReviewFileCard
      key={entry.path}
      review={review}
      entry={entry}
      ownerId={ownerId}
      visible={visible}
      options={options}
      searchQuery={searchQuery}
      scroller={scrollEl}
      pin={pinned?.path === entry.path ? pinned : null}
      onUnpin={unpin}
      onDiscard={onDiscard}
    />
  );
  return (
    <div ref={scrollEl} data-review-scroll className="min-h-0 flex-1 overflow-y-auto">
      <section className={review.context.scope === "lastTurn" ? "pb-2" : undefined}>
        {rendered.slice(0, primary.length).map(card)}
        {auxiliary.length > 0 && (
          <div className="border-t border-border/50">
            <button
              type="button"
              aria-expanded={auxiliaryOpen}
              className="flex h-8 w-full items-center gap-1.5 bg-muted/25 px-3 text-xs text-muted-foreground hover:bg-muted/45 hover:text-foreground"
              onClick={() => onAuxiliaryOpenChange(!auxiliaryOpen)}
            >
              <ExpandChevron expanded={auxiliaryOpen} />
              <span>{t("changes.compare.auxiliaryGroup")}</span>
              <span className="ml-auto text-xs tabular-nums text-tertiary">
                {n(auxiliary.length)}
              </span>
            </button>
            {rendered.slice(primary.length).map(card)}
          </div>
        )}
        {(rendered.length < ordered.length || !complete) && (
          <LoadMoreSentinel
            // 画出或读到一批后仍在可视范围内时，重新观察才会接着来
            key={`${rendered.length}/${entries.length}`}
            root={scrollEl}
            loading={rendered.length >= ordered.length}
            label={t("changes.git.loading")}
            canLoadMore={() => true}
            onLoadMore={() =>
              rendered.length < ordered.length
                ? setShown(rendered.length + RENDER_STEP)
                : review.more()
            }
          />
        )}
      </section>
    </div>
  );
});

const ReviewFileCard = memo(function ReviewFileCard({
  review,
  entry,
  ownerId,
  visible,
  options,
  searchQuery,
  scroller,
  pin,
  onUnpin,
  onDiscard,
}: {
  review: Review;
  entry: ReviewEntry;
  ownerId: string;
  visible: boolean;
  options: ChangeViewOptions;
  searchQuery: string;
  scroller: RefObject<HTMLDivElement>;
  /** 跳到这个文件并停住。 */
  pin: Pin | null;
  onUnpin(): void;
  onDiscard(entry: ReviewEntry): void;
}) {
  const app = useApplication(),
    { panels } = useShell(),
    { t } = useCoreMessages(),
    card = useRef<HTMLDivElement>(null),
    body = useRef<HTMLDivElement>(null),
    [near, setNear] = useState(false),
    // 上次画出来的高度，滚远后占位用
    [height, setHeight] = useState<number>(),
    [copied, setCopied] = useState(false),
    copiedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);
  useEffect(() => {
    if (!visible) return;
    const observer = new IntersectionObserver(
      (records) => {
        const { isIntersecting } = records[records.length - 1]!;
        if (!isIntersecting) {
          // 焦点还在里面（比如正在写评论），留着
          if (card.current!.contains(document.activeElement)) return;
          const drawn = review.store.getState().files.get(entry.path)?.contents;
          if (drawn && body.current!.offsetHeight) setHeight(body.current!.offsetHeight);
        }
        setNear(isIntersecting);
      },
      { root: scroller.current, rootMargin: "600px 0px" },
    );
    observer.observe(card.current!);
    return () => observer.disconnect();
  }, [visible, review, entry.path, scroller]);
  useEffect(() => {
    if (pin && visible) return holdInView(scroller.current!, card.current!, pin.alone, onUnpin);
  }, [pin, visible, scroller, onUnpin]);
  const { expanded, isViewed, busy, added, removed } = useStore(
    review.store,
    useShallow((s) => ({
      expanded: !s.collapsed.has(entry.path),
      isViewed: s.viewed.has(entry.path),
      busy: s.busy || s.loading,
      ...reviewStat(entry, s.files),
    })),
  );
  const { scope } = review.context,
    stat = { added, removed },
    code = reviewStatusCode(entry.code),
    relPath = review.display(entry.path),
    renameDisplay = entry.oldPath ? `${review.display(entry.oldPath)} → ${relPath}` : null,
    short = splitShortPath(relPath),
    canDiscardFile = (scope === "branch" || scope === "uncommitted") && !isAdditionCode(code);

  async function copyPath() {
    try {
      await app.content.copy(relPath);
      setCopied(true);
      clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      app.foundation.notices.showNotice("error", t("sidePanel.tabMenu.file.copyPathFailed"));
    }
  }

  return (
    <div ref={card} data-review-path={entry.path}>
      <div className="group sticky top-0 z-10 flex h-8 min-w-0 items-center border-b border-border/40 bg-background hover:bg-muted/45">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-1.5 px-3 py-1 text-left focus-ring"
          aria-expanded={expanded}
          onClick={() => review.toggle(entry.path)}
        >
          <ExpandChevron expanded={expanded} />
          <span className="flex min-w-0 items-center gap-1.5">
            <FileTypeIcon name={displayFileName(entry.path)} />
            <HoverCard openDelay={260} closeDelay={120}>
              <HoverCardTrigger asChild>
                <span
                  className={cn(
                    "min-w-0 truncate text-xs font-medium",
                    isViewed ? "text-tertiary" : "text-foreground",
                  )}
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
                  <span className="text-xs text-muted-foreground">
                    {renameDisplay
                      ? t("changes.compare.renamePath")
                      : t("changes.compare.fullPath")}
                  </span>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => void copyPath()}
                  >
                    {copied ? (
                      <IconCheck className="text-success" />
                    ) : (
                      <IconCopy />
                    )}
                    {t(
                      copied
                        ? "sidePanel.file.pathCopied"
                        : "sidePanel.file.copyPath",
                    )}
                  </Button>
                </div>
                <div className="text-selectable break-all rounded-md bg-muted/60 px-2 py-1.5 font-mono text-xs text-foreground">
                  {renameDisplay ?? relPath}
                </div>
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span className={cn("font-medium", reviewStatusTone(code))}>
                    {t(statusLabelKey(code))} ({code})
                  </span>
                  <DiffStat added={stat.added} removed={stat.removed} />
                </div>
              </HoverCardContent>
            </HoverCard>
            {short.shortDir && (
              <span className="min-w-0 truncate text-xs text-tertiary">
                {short.shortDir}
              </span>
            )}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-2">
            {isViewed && (
              <IconCheck
                className="size-3.5 text-success"
                aria-label={t("changes.header.markedViewed")}
              />
            )}
            {(stat.added > 0 || stat.removed > 0) && (
              <DiffStat added={stat.added} removed={stat.removed} />
            )}
          </span>
        </button>
        {/* 悬停操作区以悬浮渐变遮罩覆盖右侧，不预占布局宽度，把全部宽度还给文件名。 */}
        <div className="pointer-events-none absolute right-2 top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded-md bg-background/95 pl-3 pr-0.5 opacity-0 backdrop-blur-xs transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
          <HoverAction
            label={t("sidePanel.file.editInFile")}
            onClick={() =>
              panels.openFile(review.absolute(entry.path), ownerId)
            }
          >
            <IconPencil />
          </HoverAction>
          <HoverAction
            label={t(
              isViewed
                ? "changes.header.markedViewed"
                : "changes.header.markViewed",
            )}
            onClick={() => review.toggleViewed(entry.path)}
          >
            <IconCheck className={isViewed ? "text-success" : undefined} />
          </HoverAction>
          {canDiscardFile && (
            <HoverAction
              label={t("changes.git.discard")}
              disabled={busy}
              onClick={() => onDiscard(entry)}
            >
              <IconArrowBackUp />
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
        <div ref={body} className="min-h-0 overflow-hidden">
          {expanded &&
            (near ? (
              <ReviewFileBody
                entry={entry}
                review={review}
                ownerId={ownerId}
                visible={visible}
                options={options}
                searchQuery={searchQuery}
              />
            ) : (
              <div
                aria-hidden="true"
                style={{ height: height ?? Math.max(320, Math.min(2400, (added + removed) * 20 + 60)) }}
              />
            ))}
        </div>
      </div>
    </div>
  );
});

function HoverAction({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick(): void;
  children: ReactNode;
}) {
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
    >
      {children}
    </Button>
  );
}

const ReviewFileBody = memo(function ReviewFileBody({
  entry,
  review,
  ownerId,
  visible,
  options,
  searchQuery,
}: {
  entry: ReviewEntry;
  review: Review;
  ownerId: string;
  visible: boolean;
  options: ChangeViewOptions;
  searchQuery: string;
}) {
  const { t } = useCoreMessages(),
    file = useStore(review.store, (s) => s.files.get(entry.path)),
    contents = file?.contents,
    preview = contents?.preview,
    // 记录加载失败的预览内容：内容变化后自然不再视为失败。
    [failedPreview, setFailedPreview] = useState<string>(),
    previewFailed = !!preview && failedPreview === preview.base64;
  useEffect(() => review.want(entry.path), [review, entry.path]);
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
  if (file?.error)
    return review.context.scope === "lastTurn" ? (
      <p className="px-3 py-4 text-xs text-muted-foreground">
        {t("changes.diff.unavailable")}
      </p>
    ) : (
      <Notice
        tone="danger"
        title={file.error}
        className="mx-2 my-1"
      />
    );
  if (!contents)
    return <LoadingRow label={t("changes.diff.loading")} />;
  if (richPreview && preview?.mimeType.startsWith("image/"))
    return (
      <div className="flex justify-center px-3 py-2">
        <img
          src={`data:${preview.mimeType};base64,${preview.base64}`}
          alt={t("changes.diff.previewAlt", { path: entry.path })}
          className="max-h-112 max-w-full rounded-md object-contain"
          onError={() => setFailedPreview(preview.base64)}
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
          onError={() => setFailedPreview(preview.base64)}
        >
          <Placeholder plain>
            {t("changes.diff.previewFailed")}
          </Placeholder>
        </object>
      </div>
    );
  const fullTexts = contents.texts.kind === "text" ? contents.texts : null;
  return (
    <DiffContent
      path={review.absolute(entry.path)}
      leftPath={entry.oldPath ? review.absolute(entry.oldPath) : undefined}
      before={fullTexts?.before ?? null}
      after={fullTexts?.after ?? null}
      diff={contents.diff}
      ownerId={ownerId}
      scopeId={review.commentScope()}
      visible={visible}
      options={diffOptions}
      searchQuery={searchQuery}
    />
  );
});
