import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useStore } from "zustand";
import {
  IconClipboardCopy,
  IconCopy,
  IconMessageCircle,
  IconMessagePlus,
  IconQuote,
} from "@tabler/icons-react";
import { createFileLinesReference } from "@/lib/chat-reference";
import { quoteMenuPosition, type ViewportRect } from "@/lib/chat-quote-menu";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useFileActions } from "@/composables/react/useFileActions";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "../ui/ContextMenu";

/** 在代码里选中的一段。 */
export interface CodeSelection {
  text: string;
  /** 引用与提问带上的行；选中的地方没有行号时为 null。 */
  lines: { startLine: number; endLine: number; content: string } | null;
  /** 开始给这一段写评论；不能评论时没有。 */
  comment?(): void;
  /** 选区开头在窗口里的位置；看不到开头时为 null。 */
  anchor: ViewportRect | null;
}

/** 各视图菜单里都有的几项，由视图决定放在哪里。 */
export interface SelectionMenuItems {
  selection: CodeSelection | null;
  copy: ReactNode;
  /** 引用、在侧边对话中提问、评论；没有可用的选区时为 null。 */
  actions: ReactNode;
  copyPath: ReactNode;
}

/**
 * 可以选中代码的区域，编辑器与更改面板共用：右键菜单，以及选中后短暂出现的「点击右键」提示。
 * 视图只负责说明现在选中了什么（`read`）；菜单与提示的开合不会让里面的代码重绘。
 */
export function CodeSelectionArea({
  area,
  ownerId,
  path,
  hints,
  read,
  menu,
  children,
  ...props
}: Omit<ComponentPropsWithoutRef<"div">, "onContextMenu" | "onPointerUp" | "onKeyUp"> & {
  area: RefObject<HTMLDivElement>;
  ownerId: string;
  path: string;
  /** 现在是否适合出提示：标签不可见、正在写评论时不出。 */
  hints: boolean;
  read(): CodeSelection | null;
  menu(items: SelectionMenuItems): ReactNode;
}) {
  const app = useApplication(),
    { t } = useCoreMessages(),
    { copyPath } = useFileActions(),
    available = useStore(app.workspace.store, (state) => {
      const session = state.sessions.get(ownerId);
      return !!session && !session.archived;
    }),
    // 右键那一刻的选区，菜单各项都针对它
    [selection, setSelection] = useState<CodeSelection | null>(null),
    [hint, setHint] = useState<CodeSelection | null>(null),
    canHint = hints && available,
    latestRead = useRef(read);
  latestRead.current = read;

  function showHint() {
    const next = canHint ? read() : null;
    setHint(next?.lines && next.anchor ? next : null);
  }
  useEffect(() => {
    if (!canHint) setHint(null);
  }, [canHint]);
  // 取消选中、滚动或按 Esc 时立即收起，不留在旧位置
  useEffect(() => {
    if (!hint) return;
    const dismiss = () => setHint(null),
      onSelectionChange = () => {
        if (!latestRead.current()) dismiss();
      },
      onKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") dismiss();
      },
      onScroll = ({ target }: Event) => {
        // 只管代码自己和它的外层，别处（如正在输出的对话）滚动不算
        if (target instanceof Node && (target.contains(area.current) || area.current?.contains(target)))
          dismiss();
      };
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [hint, area]);

  const lines = available ? selection?.lines : null;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          {...props}
          ref={area}
          onContextMenu={() => {
            setHint(null);
            setSelection(read());
          }}
          onPointerUp={(event) => {
            if (event.button === 0) showHint();
          }}
          onKeyUp={(event) => {
            if (event.key !== "Escape") showHint();
          }}
        >
          {children}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-48">
        {menu({
          selection,
          copy: (
            <ContextMenuItem
              disabled={!selection}
              onSelect={() => selection && void app.content.copy(selection.text)}
            >
              <IconCopy />
              {t("sidePanel.browser.contextMenu.copy")}
            </ContextMenuItem>
          ),
          actions: lines && (
            <>
              <ContextMenuItem
                onSelect={() =>
                  app.composer.addReference(ownerId, createFileLinesReference({ path, ...lines }))
                }
              >
                <IconQuote />
                {t("sidePanel.file.quoteSelection")}
              </ContextMenuItem>
              {app.sideChats.parentAvailable(ownerId) && (
                <ContextMenuItem
                  onSelect={() =>
                    void app.sideChats.open(ownerId, [createFileLinesReference({ path, ...lines })])
                  }
                >
                  <IconMessageCircle />
                  {t("chat.quote.askInSideChat")}
                </ContextMenuItem>
              )}
              {selection?.comment && (
                <ContextMenuItem onSelect={selection.comment}>
                  <IconMessagePlus />
                  {t("sidePanel.file.commentSelection")}
                </ContextMenuItem>
              )}
            </>
          ),
          copyPath: (
            <ContextMenuItem onSelect={() => void copyPath(path)}>
              <IconClipboardCopy />
              {t("sidePanel.file.copyPath")}
            </ContextMenuItem>
          ),
        })}
      </ContextMenuContent>
      {hint?.lines && hint.anchor && (
        <SelectionHint
          // 换一段选区就重新计时
          key={`${hint.lines.startLine}-${hint.lines.endLine}:${hint.text.length}`}
          area={area}
          anchor={hint.anchor}
          text={t(
            hint.comment
              ? "changes.diff.selectionRightClickHint"
              : "changes.diff.selectionRightClickHintNoComment",
          )}
          onDismiss={() => setHint(null)}
        />
      )}
    </ContextMenu>
  );
}

const HINT_VISIBLE_MS = 2400,
  HINT_FADE_OUT_MS = 200;

/** 贴在选区上方的提示，约 2.4 秒后淡出；不接收指针，不挡选中与右键。 */
function SelectionHint({
  area,
  anchor,
  text,
  onDismiss,
}: {
  area: RefObject<HTMLDivElement>;
  anchor: ViewportRect;
  text: string;
  onDismiss(): void;
}) {
  const ref = useRef<HTMLDivElement>(null),
    [size, setSize] = useState<{ width: number; height: number } | null>(null),
    [leaving, setLeaving] = useState(false),
    latestDismiss = useRef(onDismiss);
  latestDismiss.current = onDismiss;
  useLayoutEffect(() => {
    const rect = ref.current?.getBoundingClientRect();
    if (rect) setSize({ width: rect.width, height: rect.height });
  }, [text]);
  useEffect(() => {
    const fade = setTimeout(() => setLeaving(true), HINT_VISIBLE_MS),
      remove = setTimeout(() => latestDismiss.current(), HINT_VISIBLE_MS + HINT_FADE_OUT_MS);
    return () => {
      clearTimeout(fade);
      clearTimeout(remove);
    };
  }, []);
  const position =
    size &&
    area.current &&
    quoteMenuPosition({
      anchor,
      menu: size,
      viewportWidth: window.innerWidth,
      horizontalBounds: area.current.getBoundingClientRect(),
    });
  return createPortal(
    <div
      ref={ref}
      role="status"
      aria-live="polite"
      data-selection-right-click-hint
      className={
        "pointer-events-none fixed z-40 select-none rounded-md border border-border bg-popover px-2 py-1 text-xs text-muted-foreground backdrop-blur-xs transition-none [box-shadow:var(--popover-shadow)]" +
        (leaving
          ? " animate-out fade-out-0 fill-mode-forwards"
          : position
            ? " animate-in fade-in-0"
            : "")
      }
      style={
        position
          ? { top: position.top, left: position.left }
          : { visibility: "hidden", top: anchor.top, left: anchor.left }
      }
    >
      {text}
    </div>,
    document.body,
  );
}
