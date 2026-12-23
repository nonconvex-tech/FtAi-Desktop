/**
 * 轻量代码编辑器（基于 CodeMirror 6）：对齐 Claude Desktop，无常驻底栏，支持页内 ⌘F 查找替换、⌃G 跳行、
 * 选区引用浮标与行内 ReviewCommentCard。只显示打开的文件（stores/react/open-files.ts）里的文本并上报输入，
 * 自动保存、冲突与未保存的改动都归那里，编辑器卸载不影响它们。
 * 不能编辑的文本（过大、非 UTF-8）也用它显示，只是只读：能选、能查找、能评论，不能改。
 */
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useStore } from "zustand";
import {
  Compartment,
  EditorState,
  StateEffect,
  StateField,
  Transaction,
  type Extension,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
  WidgetType,
} from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import {
  bracketMatching,
  HighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import {
  closeSearchPanel,
  findNext,
  findPrevious,
  highlightSelectionMatches,
  openSearchPanel,
  replaceAll,
  replaceNext,
  search,
  SearchQuery,
  setSearchQuery,
} from "@codemirror/search";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { yaml } from "@codemirror/lang-yaml";
import { sql } from "@codemirror/lang-sql";
import { tags } from "@lezer/highlight";
import {
  IconArrowDown,
  IconArrowUp,
  IconChevronDown,
  IconChevronRight,
  IconClipboard,
  IconClipboardCopy,
  IconCopy,
  IconLineHeight,
  IconMessageCircle,
  IconMessagePlus,
  IconQuote,
  IconReplace,
  IconScissors,
  IconSearch,
  IconSelectAll,
  IconX,
} from "@tabler/icons-react";
import type { ReviewComment } from "@/types";
import { shownText, type OpenFile, type SaveProblem } from "@/stores/react/open-files";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useFileActions } from "@/composables/react/useFileActions";
import { createFileLinesReference } from "@/lib/chat-reference";
import type { HorizontalBounds, ViewportRect } from "@/lib/chat-quote-menu";
import {
  reviewCommentsConflict,
  reviewCommentsForFileView,
  stableTextIdentity,
  type ReviewCommentDraft,
} from "@/lib/review-comment";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { Notice } from "../ui/Notice";
import { SearchInput } from "../ui/SearchInput";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../ui/ContextMenu";
import { ReviewCommentCard } from "./ReviewCommentCard";
import { SelectionRightClickHint } from "./DiffContent";

interface EditorCursorInfo {
  line: number;
  col: number;
}

export interface CodeEditorHandle {
  openFind(): void;
  openGoToLine(): void;
  discardChanges(): void;
  cursor(): EditorCursorInfo | null;
}

/** 选区提示条的位置；`key` 随选区范围变，换一段就重新计时。 */
interface SelectionHint {
  key: string;
  anchor: ViewportRect;
  bounds: HorizontalBounds;
}

/** 选区所在的整行，引用与评论都按行。 */
interface SelectedLines {
  startLine: number;
  endLine: number;
  snapshot: string;
}

function selectedLines(state: EditorState): SelectedLines {
  const { from, to } = state.selection.main,
    start = state.doc.lineAt(from),
    // 选到下一行行首时不算进那一行
    end = state.doc.lineAt(to > from ? to - 1 : to);
  return {
    startLine: start.number,
    endLine: end.number,
    snapshot: state.sliceDoc(start.from, end.to),
  };
}

/** 保存没成功的各种原因的提示、主操作与是否强制覆盖；按类型穷举，新增类型漏写则编译不通过。 */
const PROBLEM_BANNER = {
  conflict: {
    message: "sidePanel.file.conflictDiskChanged",
    action: "sidePanel.file.overrideChanges",
    variant: "destructive",
    force: true,
  },
  missing: {
    message: "sidePanel.file.conflictDiskDeleted",
    action: "sidePanel.file.saveAnyway",
    variant: "default",
    force: true,
  },
  failed: {
    message: "sidePanel.file.saveFailed",
    action: "sidePanel.file.tryAgain",
    variant: "default",
    force: false,
  },
} as const satisfies Record<
  SaveProblem["kind"],
  {
    message: string;
    action: string;
    variant: "default" | "destructive";
    force: boolean;
  }
>;

/** 查找与跳行浮条共用的外壳；两条浮条同位置，同一时刻只开一条。 */
function EditorFloatingBar({
  role,
  children,
}: {
  role?: string;
  children: ReactNode;
}) {
  return (
    <div
      role={role}
      className="absolute right-3 top-2 z-20 flex flex-col gap-1.5 rounded-lg border border-border bg-popover p-1.5 text-xs text-popover-foreground shadow-[var(--popover-shadow)]"
    >
      {children}
    </div>
  );
}

/** 复用现有 highlight.js 语义类，确保编辑器与源码/Diff 视图在亮暗主题下色彩完全统一。 */
const ftaiSyntaxHighlight = HighlightStyle.define([
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], class: "hljs-comment" },
  { tag: [tags.keyword, tags.controlKeyword, tags.operatorKeyword, tags.definitionKeyword, tags.moduleKeyword, tags.modifier], class: "hljs-keyword" },
  { tag: [tags.typeName, tags.className, tags.namespace], class: "hljs-type" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], class: "hljs-string" },
  { tag: [tags.number, tags.integer, tags.float, tags.bool, tags.null, tags.atom], class: "hljs-number" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.definition(tags.variableName)], class: "hljs-title" },
  { tag: [tags.attributeName, tags.propertyName, tags.labelName], class: "hljs-attr" },
  { tag: [tags.standard(tags.variableName), tags.standard(tags.typeName), tags.self], class: "hljs-built_in" },
  { tag: [tags.tagName, tags.heading, tags.list], class: "hljs-name" },
  { tag: [tags.meta, tags.processingInstruction, tags.annotation], class: "hljs-meta" },
  { tag: tags.emphasis, class: "hljs-emphasis" },
  { tag: tags.strong, class: "hljs-strong" },
]);

/** 轻量无边框主题：对齐 Claude Desktop `EpitaxyCodeMirrorFile`，无焦点时隐藏当前行底色，保留舒适行高与留白。 */
const ftaiEditorTheme = EditorView.theme({
  "&": {
    height: "100%",
    fontSize: "0.75rem",
    lineHeight: "1.6",
    backgroundColor: "transparent",
    color: "var(--foreground)",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    overflow: "auto",
  },
  ".cm-content": {
    caretColor: "var(--foreground)",
    paddingBlock: "10px",
    paddingRight: "16px",
  },
  ".cm-line": {
    paddingLeft: "8px",
    paddingRight: "8px",
  },
  ".cm-gutters": {
    backgroundColor: "transparent",
    color: "color-mix(in oklab, var(--muted-foreground) 45%, transparent)",
    border: "none",
    paddingLeft: "4px",
    userSelect: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    minWidth: "2.5rem",
    paddingRight: "10px",
    textAlign: "right",
    fontVariantNumeric: "tabular-nums",
  },
  ".cm-activeLine": {
    backgroundColor: "color-mix(in oklab, var(--accent) 40%, transparent)",
  },
  "&:not(.cm-focused) .cm-activeLine": {
    backgroundColor: "transparent",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "transparent",
    color: "var(--foreground)",
  },
  "&:not(.cm-focused) .cm-activeLineGutter": {
    color: "inherit",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--foreground)",
    borderLeftWidth: "1.5px",
  },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection": {
    backgroundColor: "color-mix(in oklab, var(--primary) 22%, transparent)",
  },
  ".cm-searchMatch": {
    backgroundColor: "color-mix(in oklab, var(--warning) 35%, transparent)",
    borderRadius: "2px",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "color-mix(in oklab, var(--warning) 65%, transparent)",
    outline: "1px solid color-mix(in oklab, var(--warning) 85%, transparent)",
  },
  ".cm-selectionMatch": {
    backgroundColor: "color-mix(in oklab, var(--accent) 75%, transparent)",
    borderRadius: "2px",
  },
  ".cm-matchingBracket": {
    backgroundColor: "color-mix(in oklab, var(--accent) 90%, transparent)",
    outline: "1px solid color-mix(in oklab, var(--border) 90%, transparent)",
    borderRadius: "2px",
  },
  ".cm-comment-portal-host": {
    fontFamily: "var(--font-sans)",
    whiteSpace: "normal",
    // 卡片的上下外边距要算进自己的高度，否则下面的行号会和正文错开
    display: "flow-root",
  },
});

/** 按扩展名选择对应语言包，未知扩展名以纯文本打开。 */
export function languageExtensionForPath(path: string): Extension {
  const lower = path.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot <= 0) return [];
  const ext = lower.slice(dot + 1);
  switch (ext) {
    case "ts":
    case "mts":
    case "cts":
      return javascript({ typescript: true });
    case "tsx":
      return javascript({ typescript: true, jsx: true });
    case "js":
    case "mjs":
    case "cjs":
      return javascript();
    case "jsx":
      return javascript({ jsx: true });
    case "json":
    case "jsonc":
      return json();
    case "md":
    case "mdx":
    case "markdown":
      return markdown();
    case "css":
    case "scss":
    case "less":
      return css();
    case "html":
    case "htm":
    case "xml":
    case "svg":
      return html();
    case "py":
    case "pyi":
      return python();
    case "rs":
      return rust();
    case "yml":
    case "yaml":
      return yaml();
    case "sql":
      return sql();
    default:
      return [];
  }
}

/** 解析跳行输入（支持 `42` 或 `42:12`），非法时返回 null。 */
export function parseGoToLineInput(
  raw: string,
  maxLines: number,
): { line: number; col: number } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^(\d+)(?::(\d+))?$/.exec(trimmed);
  if (!match) return null;
  const line = Number(match[1]);
  const col = match[2] ? Math.max(1, Number(match[2])) : 1;
  if (!Number.isInteger(line) || line < 1 || line > Math.max(1, maxLines)) {
    return null;
  }
  return { line, col };
}

interface InlineCommentSlot {
  key: string;
  line: number;
}

const setCommentSlotsEffect = StateEffect.define<readonly InlineCommentSlot[]>();

class CommentPortalWidget extends WidgetType {
  constructor(
    readonly slotKey: string,
    readonly getHost: (key: string) => HTMLDivElement,
  ) {
    super();
  }
  eq(other: CommentPortalWidget) {
    return other.slotKey === this.slotKey;
  }
  toDOM() {
    return this.getHost(this.slotKey);
  }
  ignoreEvent() {
    return true;
  }
}

function createCommentDecorationsField(getHost: (key: string) => HTMLDivElement) {
  return StateField.define<DecorationSet>({
    create() {
      return Decoration.none;
    },
    update(decorations, tr) {
      let next = decorations.map(tr.changes);
      for (const effect of tr.effects) {
        if (effect.is(setCommentSlotsEffect)) {
          const doc = tr.state.doc;
          const items = [...effect.value]
            .filter((slot) => slot.line >= 1 && slot.line <= doc.lines)
            .sort((a, b) => a.line - b.line)
            .map((slot) => {
              const lineObj = doc.line(slot.line);
              return Decoration.widget({
                widget: new CommentPortalWidget(slot.key, getHost),
                block: true,
                side: 1,
              }).range(lineObj.to);
            });
          next = Decoration.set(items, true);
        }
      }
      return next;
    },
    provide: (field) => EditorView.decorations.from(field),
  });
}

const EMPTY_COMMENTS: readonly ReviewComment[] = [];
/** 只读文本可以有十几万行，超过这个字符数不着色：快速滚动时要从头解析，会一卡一卡的。 */
const READ_ONLY_SYNTAX_MAX_CHARS = 300_000;

/** 换成另一份文本，只改不同的那一段，光标与滚动位置不动。`undoable` 为 false 时撤销不会把旧内容带回来。 */
function setDocument(view: EditorView, next: string, undoable = true) {
  const prev = view.state.doc.toString();
  const shorter = Math.min(prev.length, next.length);
  let from = 0;
  while (from < shorter && prev.charCodeAt(from) === next.charCodeAt(from)) from += 1;
  let tail = 0;
  while (
    tail < shorter - from &&
    prev.charCodeAt(prev.length - 1 - tail) === next.charCodeAt(next.length - 1 - tail)
  ) {
    tail += 1;
  }
  view.dispatch({
    changes: { from, to: prev.length - tail, insert: next.slice(from, next.length - tail) },
    annotations: Transaction.addToHistory.of(undoable),
  });
}

export const CodeEditor = memo(
  forwardRef<
    CodeEditorHandle,
    {
      file: OpenFile;
      path: string;
      ownerId: string;
      visible: boolean;
      line?: number;
      revealSeq?: number;
    }
  >(function CodeEditor(
    { file, path, ownerId, visible, line, revealSeq },
    ref,
  ) {
    const app = useApplication();
    const { t, n } = useCoreMessages();
    const { copyPath } = useFileActions();
    const mountRef = useRef<HTMLDivElement>(null);
    const viewRef = useRef<EditorView | null>(null);
    const mountedRef = useRef(true);
    const languageComp = useRef(new Compartment());

    const readOnly = useStore(file.store, (s) => s.text === null);
    const dirty = useStore(file.store, (s) => s.text !== s.savedText);
    const saving = useStore(file.store, (s) => s.saving);
    const problem = useStore(file.store, (s) => s.problem);
    const savedText = useStore(file.store, (s) => s.savedText ?? s.snapshot?.text ?? "");
    const hasReplacementChars = useStore(file.store, (s) => s.hasReplacementChars);

    // 页内查找替换与跳行浮条
    const [bar, setBar] = useState<"find" | "goto" | null>(null);
    const findOpen = bar === "find";
    const goToOpen = bar === "goto";
    const [replaceOpen, setReplaceOpen] = useState(false);
    const [findText, setFindText] = useState("");
    const [replaceText, setReplaceText] = useState("");
    const [matchStats, setMatchStats] = useState({ current: 0, total: 0 });
    const findInputRef = useRef<HTMLInputElement>(null);

    const [goToInput, setGoToInput] = useState("");
    const [goToError, setGoToError] = useState(false);
    const goToInputRef = useRef<HTMLInputElement>(null);

    // 选区浮标与行内评论
    const [hint, setHint] = useState<SelectionHint | null>(null);
    const [pendingComment, setPendingComment] = useState<
      (SelectedLines & { sourceIdentity: string; contextIdentity: string }) | null
    >(null);

    // 供 CodeMirror WidgetType 渲染 React Portal 的稳定宿主容器
    const commentHostsRef = useRef(new Map<string, HTMLDivElement>());
    const [, setPortalTick] = useState(0);
    const getCommentHost = useCallback((key: string) => {
      let el = commentHostsRef.current.get(key);
      if (!el) {
        el = document.createElement("div");
        el.className = "cm-comment-portal-host";
        el.dataset.cmCommentHost = key;
        commentHostsRef.current.set(key, el);
        queueMicrotask(() => {
          if (mountedRef.current) setPortalTick((v) => v + 1);
        });
      }
      return el;
    }, []);

    const draftComments = useStore(
      app.workspace.drafts.store,
      (s) => s.drafts.get(ownerId)?.draftReviewComments ?? EMPTY_COMMENTS,
    );
    const sessionAvailable = useStore(app.workspace.store, (s) => {
      const session = s.sessions.get(ownerId);
      return !!session && !session.archived;
    });

    // 评论按保存过的那份原文认领；换行与 BOM 保持文件里的写法，才能和「更改」面板对上
    const sourceIdentity = useMemo(
      () => stableTextIdentity(file.source(savedText)),
      [file, savedText],
    );
    const fileComments = useMemo(
      () =>
        reviewCommentsForFileView(draftComments, {
          path,
          sourceIdentity,
        }),
      [draftComments, path, sourceIdentity],
    );

    /** 放弃改动。保存没成功时磁盘内容已经变了，重新读取；否则改回打开时的文本，仍可撤销。 */
    const discardChanges = useCallback(() => {
      const { problem, savedText } = file.store.getState();
      if (problem) void file.discard();
      else if (viewRef.current && savedText !== null) {
        setDocument(viewRef.current, savedText);
      }
    }, [file]);

    const jumpToLine = useCallback((targetLine: number, targetCol = 1) => {
      const view = viewRef.current;
      if (!view) return;
      const clampedLine = Math.max(1, Math.min(view.state.doc.lines, targetLine));
      const lineInfo = view.state.doc.line(clampedLine);
      const offset = Math.max(0, Math.min(lineInfo.length, targetCol - 1));
      const pos = lineInfo.from + offset;
      view.dispatch({
        selection: { anchor: pos },
        effects: EditorView.scrollIntoView(pos, { y: "center" }),
      });
      view.focus();
    }, []);

    const openFind = useCallback(() => {
      setBar("find");
      const view = viewRef.current;
      if (view) {
        const sel = view.state.selection.main;
        if (!sel.empty && sel.to - sel.from <= 120) {
          const selectedText = view.state.sliceDoc(sel.from, sel.to);
          if (!selectedText.includes("\n")) setFindText(selectedText);
        }
      }
      requestAnimationFrame(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      });
    }, []);

    const openGoToLine = useCallback(() => {
      setBar("goto");
      setGoToError(false);
      const view = viewRef.current;
      if (view) {
        const lineNum = view.state.doc.lineAt(view.state.selection.main.head).number;
        setGoToInput(String(lineNum));
      }
      requestAnimationFrame(() => {
        goToInputRef.current?.focus();
        goToInputRef.current?.select();
      });
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        openFind,
        openGoToLine,
        discardChanges,
        cursor: () => {
          const state = viewRef.current?.state;
          if (!state) return null;
          const { head } = state.selection.main,
            line = state.doc.lineAt(head);
          return { line: line.number, col: head - line.from + 1 };
        },
      }),
      [openFind, openGoToLine, discardChanges],
    );

    const showSelectionHint = useCallback(() => {
      const view = viewRef.current;
      const container = mountRef.current;
      const selection = view?.state.selection.main;
      // 锚定在选区起点字符位置，与 Diff 视图的弱提示条保持一致
      const start = view && selection && !selection.empty && view.coordsAtPos(selection.from);
      if (!start || !container || !visible || !sessionAvailable) return setHint(null);
      const { left, right } = container.getBoundingClientRect();
      setHint({
        key: `${selection.from}-${selection.to}`,
        anchor: { left: start.left, right: start.right, top: start.top, bottom: start.bottom },
        bounds: { left, right },
      });
    }, [visible, sessionAvailable]);

    // 右键那一刻的选区，菜单各项都针对它
    const [context, setContext] = useState<(SelectedLines & { text: string }) | null>(null);
    const skipContextAutoFocusRef = useRef(false);

    // 右键时同步记录 CodeMirror 当前选区，并收起浮动提示，避免两套浮层重叠。
    const captureContext = useCallback(() => {
      setHint(null);
      const state = viewRef.current?.state;
      const selection = state?.selection.main;
      setContext(
        state && selection && !selection.empty
          ? { text: state.sliceDoc(selection.from, selection.to), ...selectedLines(state) }
          : null,
      );
    }, []);

    const handleCutSelection = useCallback(() => {
      const view = viewRef.current;
      if (!view || !context) return;
      void app.content.copy(context.text);
      const { from, to } = view.state.selection.main;
      if (to > from) {
        view.dispatch({ changes: { from, to, insert: "" } });
      }
      view.focus();
    }, [app.content, context]);

    const handlePasteClipboard = useCallback(async () => {
      const view = viewRef.current;
      if (!view || typeof navigator === "undefined" || !navigator.clipboard?.readText) return;
      try {
        const text = await navigator.clipboard.readText();
        if (!text) return;
        const { from, to } = view.state.selection.main;
        view.dispatch({
          changes: { from, to, insert: text },
          selection: { anchor: from + text.length },
        });
        view.focus();
      } catch {
        // 剪贴板不可读时静默忽略
      }
    }, []);

    const handleSelectAll = useCallback(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
      view.focus();
    }, []);

    // 挂载 CodeMirror 6 实例
    useEffect(() => {
      mountedRef.current = true;
      const host = mountRef.current;
      if (!host) return;

      const commentField = createCommentDecorationsField(getCommentHost);
      // 编辑器里现在的文本，用来分辨文件的变化是不是自己上报的
      let shown = shownText(file.store.getState()) ?? "";
      const state = EditorState.create({
        doc: shown,
        extensions: [
          // 只读时仍能获得焦点：键盘选择、⌘F 与 ⌃G 照常可用
          readOnly
            ? [
                EditorState.readOnly.of(true),
                EditorView.editable.of(false),
                EditorView.contentAttributes.of({ tabindex: "0" }),
              ]
            : [],
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightSpecialChars(),
          EditorView.lineWrapping,
          history(),
          drawSelection(),
          rectangularSelection(),
          indentOnInput(),
          bracketMatching(),
          highlightActiveLine(),
          highlightSelectionMatches(),
          search({
            createPanel: () => {
              const hidden = document.createElement("div");
              hidden.style.display = "none";
              return { dom: hidden };
            },
          }),
          languageComp.current.of(
            readOnly && shown.length > READ_ONLY_SYNTAX_MAX_CHARS ? [] : languageExtensionForPath(path),
          ),
          syntaxHighlighting(ftaiSyntaxHighlight),
          ftaiEditorTheme,
          commentField,
          keymap.of([
            {
              key: "Mod-s",
              preventDefault: true,
              run: () => {
                void file.save();
                return true;
              },
            },
            {
              key: "Mod-f",
              preventDefault: true,
              run: () => {
                openFind();
                return true;
              },
            },
            {
              key: "Ctrl-g",
              preventDefault: true,
              run: () => {
                openGoToLine();
                return true;
              },
            },
            indentWithTab,
            ...defaultKeymap,
            ...historyKeymap,
          ]),
          EditorView.updateListener.of((update) => {
            if (update.selectionSet && update.state.selection.main.empty) {
              setHint(null);
            }
            if (update.docChanged) {
              setHint(null);
              shown = update.state.doc.toString();
              file.edit(shown);
            }
          }),
          EditorView.domEventHandlers({
            blur: () => {
              file.saveIfPending();
              return false;
            },
            scroll: () => {
              setHint(null);
              return false;
            },
          }),
        ],
      });

      const view = new EditorView({ state, parent: host });
      viewRef.current = view;
      // 文本也会从别处变：刷新、放弃改动，或另一个标签在编辑同一个文件
      const stopSync = file.store.subscribe((state, prev) => {
        if (state.text === prev.text && state.snapshot === prev.snapshot) return;
        const text = shownText(state);
        if (text !== null && text !== shown) setDocument(view, text, false);
      });

      return () => {
        stopSync();
        mountedRef.current = false;
        view.destroy();
        viewRef.current = null;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps -- 换文件时由父组件 key 重建实例
    }, [file, path, readOnly]);

    // 外部要求跳转到指定行（如从更改面板点「在文件中编辑」或全文搜索结果点入）
    useEffect(() => {
      if (!visible || !line || line < 1) return;
      jumpToLine(line, 1);
    }, [visible, line, revealSeq, jumpToLine]);

    // 页内搜索同步到 CodeMirror SearchQuery（开启隐形 searchPanel 以激活 .cm-searchMatch 高亮）并统计命中总数
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      if (!findOpen) {
        closeSearchPanel(view);
        view.dispatch({
          effects: setSearchQuery.of(new SearchQuery({ search: "" })),
        });
        setMatchStats({ current: 0, total: 0 });
        return;
      }
      openSearchPanel(view);
      if (!findText) {
        view.dispatch({
          effects: setSearchQuery.of(new SearchQuery({ search: "" })),
        });
        setMatchStats({ current: 0, total: 0 });
        return;
      }
      const query = new SearchQuery({
        search: findText,
        replace: replaceText,
        caseSensitive: false,
      });
      view.dispatch({ effects: setSearchQuery.of(query) });
      const cursor = query.getCursor(view.state.doc);
      const selFrom = view.state.selection.main.from;
      let total = 0;
      let current = 0;
      for (let step = cursor.next(); !step.done; step = cursor.next()) {
        total += 1;
        if (current === 0 && step.value.from >= selFrom) {
          current = total;
        }
        if (total >= 9999) break;
      }
      if (total > 0 && current === 0) current = 1;
      setMatchStats({ current, total });
    }, [findOpen, findText, replaceText, dirty]);

    // 同步行内 ReviewCommentCard 与正在新建的评论卡到 CodeMirror 块级装饰
    const commentSlots = useMemo(() => {
      const slots: InlineCommentSlot[] = [];
      for (const c of fileComments) {
        slots.push({ key: `saved:${c.id}`, line: c.endLine });
      }
      if (pendingComment && visible && sessionAvailable) {
        slots.push({ key: `new:${pendingComment.contextIdentity}`, line: pendingComment.endLine });
      }
      return slots;
    }, [fileComments, pendingComment, visible, sessionAvailable]);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({ effects: setCommentSlotsEffect.of(commentSlots) });
    }, [commentSlots]);

    const lineReference = ({ startLine, endLine, snapshot }: SelectedLines) =>
      createFileLinesReference({ path, content: snapshot, startLine, endLine });

    /** 评论针对此刻编辑器里的内容，可能还没保存。 */
    const startComment = ({ startLine, endLine, snapshot }: SelectedLines) => {
      const sourceIdentity = stableTextIdentity(
        file.source(shownText(file.store.getState()) ?? ""),
      );
      setPendingComment({
        startLine,
        endLine,
        snapshot,
        sourceIdentity,
        contextIdentity: `${path}:${startLine}-${endLine}:${sourceIdentity}`,
      });
    };

    const handleCreateComment = useCallback(
      (target: NonNullable<typeof pendingComment>, commentText: string) => {
        const draft: ReviewCommentDraft = {
          path,
          side: "right",
          startLine: target.startLine,
          endLine: target.endLine,
          snapshot: target.snapshot,
          sourceIdentity: target.sourceIdentity,
          scopeId: "file",
          origin: "file",
          contextIdentity: target.contextIdentity,
          comment: commentText,
        };
        const created =
          !!app.composer.addReviewComment(ownerId, draft) ||
          (app.workspace.drafts.get(ownerId).draftReviewComments ?? []).some((item) =>
            reviewCommentsConflict(item, draft),
          );
        if (created) setPendingComment(null);
      },
      [app, ownerId, path],
    );

    const handleFindNext = () => {
      const view = viewRef.current;
      if (!view || !findText) return;
      findNext(view);
      setMatchStats((s) =>
        s.total > 0 ? { ...s, current: (s.current % s.total) + 1 } : s,
      );
    };

    const handleFindPrev = () => {
      const view = viewRef.current;
      if (!view || !findText) return;
      findPrevious(view);
      setMatchStats((s) =>
        s.total > 0 ? { ...s, current: s.current <= 1 ? s.total : s.current - 1 } : s,
      );
    };

    const handleGoToSubmit = () => {
      const maxLines = viewRef.current?.state.doc.lines ?? 1;
      const parsed = parseGoToLineInput(goToInput, maxLines);
      if (!parsed) {
        setGoToError(true);
        return;
      }
      setGoToError(false);
      setBar(null);
      jumpToLine(parsed.line, parsed.col);
    };

    return (
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {/* 含 U+FFFD 替换字符提示：避免静默覆写损失原始非 UTF-8 字节 */}
        {hasReplacementChars && !problem && (
          <Notice
            tone="warning"
            className="m-2 shrink-0"
            title={t("sidePanel.file.replacementCharsNotice")}
          />
        )}

        {/* 自动保存冲突 / 磁盘删除 / 写失败横幅（对齐 Claude Desktop role="alert" 模式） */}
        {problem && (
          <Notice
            tone="danger"
            className="m-2 shrink-0"
            title={
              problem.kind === "failed"
                ? `${t(PROBLEM_BANNER.failed.message)}${problem.reason ? ` (${problem.reason})` : ""}`
                : t(PROBLEM_BANNER[problem.kind].message)
            }
            action={
              <div className="flex items-center gap-1.5">
                <Button variant="outline" size="xs" onClick={discardChanges}>
                  {t("sidePanel.file.discardChanges")}
                </Button>
                <Button
                  variant={PROBLEM_BANNER[problem.kind].variant}
                  size="xs"
                  disabled={saving}
                  onClick={() =>
                    void file.save(PROBLEM_BANNER[problem.kind].force)
                  }
                >
                  {t(PROBLEM_BANNER[problem.kind].action)}
                </Button>
              </div>
            }
          />
        )}

        {/* 页内查找与替换浮条（⌘F） */}
        {findOpen && (
          <EditorFloatingBar role="search">
            <div className="flex items-center gap-1">
              {!readOnly && (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-expanded={replaceOpen}
                  aria-label={t("sidePanel.file.replace")}
                  onClick={() => setReplaceOpen((v) => !v)}
                >
                  {replaceOpen ? <IconChevronDown /> : <IconChevronRight />}
                </Button>
              )}
              <SearchInput
                ref={findInputRef}
                type="text"
                value={findText}
                onChange={(e) => setFindText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setBar(null);
                    viewRef.current?.focus();
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    if (e.shiftKey) handleFindPrev();
                    else handleFindNext();
                  }
                }}
                placeholder={t("sidePanel.file.findPlaceholder")}
                aria-label={t("sidePanel.file.findInFile")}
                containerClassName="w-44"
              />
              <span className="min-w-12 text-center text-xs tabular-nums text-muted-foreground">
                {findText
                  ? matchStats.total > 0
                    ? t("sidePanel.file.matchCount", {
                        current: n(matchStats.current),
                        total: n(matchStats.total),
                      })
                    : t("sidePanel.file.noMatches")
                  : ""}
              </span>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t("sidePanel.file.previousMatch")}
                disabled={!matchStats.total}
                onClick={handleFindPrev}
              >
                <IconArrowUp />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t("sidePanel.file.nextMatch")}
                disabled={!matchStats.total}
                onClick={handleFindNext}
              >
                <IconArrowDown />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t("sidePanel.browser.find.close")}
                onClick={() => {
                  setBar(null);
                  viewRef.current?.focus();
                }}
              >
                <IconX />
              </Button>
            </div>
            {replaceOpen && !readOnly && (
              <div className="flex items-center gap-1 pl-7">
                <Input
                  type="text"
                  value={replaceText}
                  onChange={(e) => setReplaceText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setBar(null);
                      viewRef.current?.focus();
                    } else if (e.key === "Enter" && viewRef.current && findText) {
                      e.preventDefault();
                      replaceNext(viewRef.current);
                    }
                  }}
                  placeholder={t("sidePanel.file.replacePlaceholder")}
                  aria-label={t("sidePanel.file.replace")}
                  size="sm"
                  className="w-44"
                />
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={!matchStats.total}
                  onClick={() => viewRef.current && replaceNext(viewRef.current)}
                >
                  <IconReplace />
                  {t("sidePanel.file.replace")}
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={!matchStats.total}
                  onClick={() => viewRef.current && replaceAll(viewRef.current)}
                >
                  {t("sidePanel.file.replaceAll")}
                </Button>
              </div>
            )}
          </EditorFloatingBar>
        )}

        {/* 跳至指定行浮条（⌃G，对齐 Claude Desktop） */}
        {goToOpen && (
          <EditorFloatingBar>
            <div className="flex items-center gap-1.5">
              <Input
                ref={goToInputRef}
                type="text"
                value={goToInput}
                onChange={(e) => {
                  setGoToInput(e.target.value);
                  setGoToError(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setBar(null);
                    viewRef.current?.focus();
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    handleGoToSubmit();
                  }
                }}
                placeholder={t("sidePanel.file.goToLinePlaceholder")}
                aria-label={t("sidePanel.file.goToLine")}
                size="sm"
                className="w-36"
              />
              <span className="text-xs tabular-nums text-muted-foreground">
                {t("sidePanel.file.lineOfLines", {
                  lines: n(viewRef.current?.state.doc.lines ?? 1),
                })}
              </span>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t("sidePanel.browser.find.close")}
                onClick={() => {
                  setBar(null);
                  viewRef.current?.focus();
                }}
              >
                <IconX />
              </Button>
            </div>
            {goToError && (
              <p className="text-xs text-destructive">
                {t("sidePanel.file.lineRangeError", {
                  lines: n(viewRef.current?.state.doc.lines ?? 1),
                })}
              </p>
            )}
          </EditorFloatingBar>
        )}

        {/* CodeMirror 6 画布（零常驻底栏，支持右键菜单） */}
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div
              ref={mountRef}
              data-code-editor={path}
              className="min-h-0 min-w-0 flex-1 overflow-hidden"
              onContextMenu={captureContext}
              onPointerUp={(e) => {
                if (e.button === 0) showSelectionHint();
              }}
              onKeyUp={(e) => {
                if (e.key === "Escape") setHint(null);
                else showSelectionHint();
              }}
            />
          </ContextMenuTrigger>
          <ContextMenuContent
            className="w-48"
            onCloseAutoFocus={(event) => {
              if (skipContextAutoFocusRef.current) {
                event.preventDefault();
                skipContextAutoFocusRef.current = false;
              }
            }}
          >
            {!readOnly && (
              <ContextMenuItem disabled={!context} onSelect={handleCutSelection}>
                <IconScissors />
                {t("sidePanel.browser.contextMenu.cut")}
              </ContextMenuItem>
            )}
            <ContextMenuItem
              disabled={!context}
              onSelect={() => context && void app.content.copy(context.text)}
            >
              <IconCopy />
              {t("sidePanel.browser.contextMenu.copy")}
            </ContextMenuItem>
            {!readOnly && (
              <ContextMenuItem onSelect={() => void handlePasteClipboard()}>
                <IconClipboard />
                {t("sidePanel.browser.contextMenu.paste")}
              </ContextMenuItem>
            )}
            <ContextMenuItem onSelect={handleSelectAll}>
              <IconSelectAll />
              {t("sidePanel.browser.contextMenu.selectAll")}
            </ContextMenuItem>
            {context && sessionAvailable && (
              <>
                <ContextMenuSeparator />
                <ContextMenuItem
                  onSelect={() => {
                    app.composer.addReference(ownerId, lineReference(context));
                  }}
                >
                  <IconQuote />
                  {t("sidePanel.file.quoteSelection")}
                </ContextMenuItem>
                {app.sideChats.parentAvailable(ownerId) && (
                  <ContextMenuItem
                    onSelect={() => {
                      void app.sideChats.open(ownerId, [lineReference(context)]);
                    }}
                  >
                    <IconMessageCircle />
                    {t("chat.quote.askInSideChat")}
                  </ContextMenuItem>
                )}
                <ContextMenuItem
                  onSelect={() => {
                    skipContextAutoFocusRef.current = true;
                    startComment(context);
                  }}
                >
                  <IconMessagePlus />
                  {t("sidePanel.file.commentSelection")}
                </ContextMenuItem>
              </>
            )}
            <ContextMenuSeparator />
            <ContextMenuItem
              onSelect={() => {
                skipContextAutoFocusRef.current = true;
                openFind();
              }}
            >
              <IconSearch />
              {t("sidePanel.file.findInFile")}
            </ContextMenuItem>
            <ContextMenuItem
              onSelect={() => {
                skipContextAutoFocusRef.current = true;
                openGoToLine();
              }}
            >
              <IconLineHeight />
              {t("sidePanel.file.goToLine")}
            </ContextMenuItem>
            {readOnly && (
              <ContextMenuItem onSelect={() => void copyPath(path)}>
                <IconClipboardCopy />
                {t("sidePanel.file.copyPath")}
              </ContextMenuItem>
            )}
          </ContextMenuContent>
        </ContextMenu>

        {/* 选区弱悬浮提示：选中代码后短暂提示右键菜单入口，约 2.4 秒后自动淡出，不遮挡编辑 */}
        {hint && visible && sessionAvailable && (
          <SelectionRightClickHint
            key={hint.key}
            anchor={hint.anchor}
            bounds={hint.bounds}
            text={t("changes.diff.selectionRightClickHint")}
            onDismiss={() => setHint(null)}
          />
        )}

        {/* 行内评论卡片 Portal：与「更改」面板共享 draftReviewComments，双向同步 */}
        {fileComments.map((comment) => {
          const hostEl = commentHostsRef.current.get(`saved:${comment.id}`);
          if (!hostEl) return null;
          return createPortal(
            <ReviewCommentCard
              key={comment.id}
              comment={comment}
              side={comment.side}
              startLine={comment.startLine}
              endLine={comment.endLine}
              onUpdate={(value) => !!app.composer.editReviewComment(ownerId, comment.id, value)}
              onDelete={() => app.composer.removeReviewComment(ownerId, comment.id)}
            />,
            hostEl,
            `portal-saved:${comment.id}`,
          );
        })}
        {pendingComment &&
          visible &&
          sessionAvailable &&
          (() => {
            const hostEl = commentHostsRef.current.get(
              `new:${pendingComment.contextIdentity}`,
            );
            if (!hostEl) return null;
            return createPortal(
              <ReviewCommentCard
                key={`new:${pendingComment.contextIdentity}`}
                creating
                side="right"
                startLine={pendingComment.startLine}
                endLine={pendingComment.endLine}
                onCreate={(value) => handleCreateComment(pendingComment, value)}
                onCancel={() => setPendingComment(null)}
              />,
              hostEl,
              `portal-new:${pendingComment.contextIdentity}`,
            );
          })()}
      </div>
    );
  }),
);
