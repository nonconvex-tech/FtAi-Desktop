/**
 * 轻量代码编辑器（基于 CodeMirror 6）：对齐 Claude Desktop 真实前端实现（无常驻底栏、普通文件 1000ms
 * 静默自动保存 + expectedHash 乐观并发锁，失焦/切换/卸载自动 flush，受保护文件或含 U+FFFD 替换字符
 * 退回显式「取消 / 保存」；支持页内 ⌘F 查找替换、⌃G 跳行、选区引用浮标与行内 ReviewCommentCard）。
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
} from "react";
import { createPortal } from "react-dom";
import { useStore } from "zustand";
import {
  Compartment,
  EditorState,
  StateEffect,
  StateField,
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
  IconAlertTriangle,
  IconArrowDown,
  IconArrowUp,
  IconChevronDown,
  IconChevronRight,
  IconClipboard,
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
import type { WriteTextCheckedResult } from "@/types/host/files";
import type { ReviewComment } from "@/types";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { createFileLinesReference } from "@/lib/chat-reference";
import type { HorizontalBounds, ViewportRect } from "@/lib/chat-quote-menu";
import {
  reviewCommentsConflict,
  reviewCommentsForFileView,
  stableTextIdentity,
  type ReviewCommentDraft,
} from "@/lib/review-comment";
import { Button } from "../ui/Button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../ui/ContextMenu";
import { ReviewCommentCard } from "./ReviewCommentCard";
import { SelectionRightClickHint } from "./SourceText";

/** 与 Claude Desktop 一致：普通文件静默自动保存防抖 1000ms。 */
export const AUTO_SAVE_DELAY_MS = 1000;

export interface EditorCursorInfo {
  line: number;
  col: number;
  lineCount: number;
}

export interface EditorManualSaveState {
  savesOnlyOnPress: boolean;
  dirty: boolean;
  saving: boolean;
  hasConflict: boolean;
}

export interface CodeEditorHandle {
  openFind(): void;
  openGoToLine(): void;
  jumpToLine(line: number, col?: number): void;
  saveNow(): Promise<void>;
  discardChanges(): void;
  getText(): string;
}

interface SelectionQuote {
  path: string;
  startLine: number;
  endLine: number;
  snapshot: string;
  sourceIdentity: string;
  contextIdentity: string;
  anchor: ViewportRect;
  bounds: HorizontalBounds;
}

type ConflictState =
  | { kind: "conflict" }
  | { kind: "missing" }
  | { kind: "denied"; reason: string }
  | { kind: "error"; reason: string };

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
    display: "block",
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

export const CodeEditor = memo(
  forwardRef<
    CodeEditorHandle,
    {
      path: string;
      initialText: string;
      initialHash: string | null;
      savesOnlyOnPress: boolean;
      hasReplacementChars: boolean;
      ownerId: string;
      visible: boolean;
      line?: number;
      revealSeq?: number;
      writeChecked(
        path: string,
        text: string,
        expectedHash?: string | null,
      ): Promise<WriteTextCheckedResult>;
      onSaved(text: string, hash: string, sizeBytes: number): void;
      onReload(): void;
      onCursorChange?(info: EditorCursorInfo): void;
      onManualSaveStateChange?(state: EditorManualSaveState): void;
    }
  >(function CodeEditor(
    {
      path,
      initialText,
      initialHash,
      savesOnlyOnPress,
      hasReplacementChars,
      ownerId,
      visible,
      line,
      revealSeq,
      writeChecked,
      onSaved,
      onReload,
      onCursorChange,
      onManualSaveStateChange,
    },
    ref,
  ) {
    const app = useApplication();
    const { t, n } = useCoreMessages();
    const workbench = app.workbench!;

    const mountRef = useRef<HTMLDivElement>(null);
    const viewRef = useRef<EditorView | null>(null);
    const languageComp = useRef(new Compartment());

    // 同步保存状态与防抖计时器（ref 保证失焦/卸载/切页 flush 拿到最新值）
    const baseHashRef = useRef<string | null>(initialHash);
    const savedTextRef = useRef<string>(initialText);
    const dirtyRef = useRef(false);
    const savingRef = useRef(false);
    const conflictRef = useRef<ConflictState | null>(null);
    const saveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>();
    const mountedRef = useRef(true);
    const latestCallbacksRef = useRef({
      writeChecked,
      onSaved,
      onCursorChange,
      onManualSaveStateChange,
      savesOnlyOnPress,
      path,
    });
    latestCallbacksRef.current = {
      writeChecked,
      onSaved,
      onCursorChange,
      onManualSaveStateChange,
      savesOnlyOnPress,
      path,
    };

    const [dirty, setDirty] = useState(false);
    const [saving, setSaving] = useState(false);
    const [conflict, setConflict] = useState<ConflictState | null>(null);
    const [docTextForIdentity, setDocTextForIdentity] = useState(initialText);

    // 页内查找替换与跳行浮条
    const [findOpen, setFindOpen] = useState(false);
    const [replaceOpen, setReplaceOpen] = useState(false);
    const [findText, setFindText] = useState("");
    const [replaceText, setReplaceText] = useState("");
    const [matchStats, setMatchStats] = useState({ current: 0, total: 0 });
    const findInputRef = useRef<HTMLInputElement>(null);

    const [goToOpen, setGoToOpen] = useState(false);
    const [goToInput, setGoToInput] = useState("");
    const [goToError, setGoToError] = useState(false);
    const goToInputRef = useRef<HTMLInputElement>(null);

    // 选区浮标与行内评论
    const [quote, setQuote] = useState<SelectionQuote | null>(null);
    const [pendingComment, setPendingComment] = useState<SelectionQuote | null>(null);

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

    const sourceIdentity = useMemo(
      () => stableTextIdentity(docTextForIdentity),
      [docTextForIdentity],
    );
    const fileComments = useMemo(
      () =>
        reviewCommentsForFileView(draftComments, {
          path,
          sourceIdentity,
        }),
      [draftComments, path, sourceIdentity],
    );

    // 有未保存改动或冲突时标记为编辑态，防止 PanelWorkspace LRU 淘汰本标签页。
    useEffect(() => {
      if (!dirty && !conflict) return;
      return workbench.markReviewEditing(ownerId);
    }, [workbench, ownerId, dirty, conflict]);

    // 通知父组件手动保存按钮状态（仅受保护文件在改脏后显示「取消 / 保存」）。
    useEffect(() => {
      latestCallbacksRef.current.onManualSaveStateChange?.({
        savesOnlyOnPress,
        dirty,
        saving,
        hasConflict: conflict !== null,
      });
    }, [savesOnlyOnPress, dirty, saving, conflict]);

    const performSave = useCallback(async (forceOverride = false) => {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = undefined;
      const view = viewRef.current;
      if (!view || savingRef.current) return;
      const currentText = view.state.doc.toString();
      if (!forceOverride && currentText === savedTextRef.current && !conflictRef.current) {
        dirtyRef.current = false;
        if (mountedRef.current) setDirty(false);
        return;
      }
      savingRef.current = true;
      if (mountedRef.current) setSaving(true);
      try {
        const expected = forceOverride ? null : baseHashRef.current;
        const result = await latestCallbacksRef.current.writeChecked(
          latestCallbacksRef.current.path,
          currentText,
          expected,
        );
        if (result.status === "ok") {
          baseHashRef.current = result.hash;
          savedTextRef.current = currentText;
          conflictRef.current = null;
          const latestDoc = viewRef.current?.state.doc.toString() ?? currentText;
          const stillDirty = latestDoc !== savedTextRef.current;
          dirtyRef.current = stillDirty;
          if (mountedRef.current) {
            setConflict(null);
            setDirty(stillDirty);
            setDocTextForIdentity(currentText);
          }
          latestCallbacksRef.current.onSaved(currentText, result.hash, result.sizeBytes);
          // 若保存期间用户又继续输入且非手动模式，续排下一次静默防抖
          if (stillDirty && !latestCallbacksRef.current.savesOnlyOnPress && mountedRef.current) {
            saveTimerRef.current = setTimeout(() => {
              void performSave(false);
            }, AUTO_SAVE_DELAY_MS);
          }
        } else if (result.status === "conflict") {
          conflictRef.current = { kind: "conflict" };
          if (mountedRef.current) setConflict({ kind: "conflict" });
        } else if (result.status === "missing") {
          conflictRef.current = { kind: "missing" };
          if (mountedRef.current) setConflict({ kind: "missing" });
        } else {
          conflictRef.current = { kind: "denied", reason: result.reason };
          if (mountedRef.current) setConflict({ kind: "denied", reason: result.reason });
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        conflictRef.current = { kind: "error", reason };
        if (mountedRef.current) setConflict({ kind: "error", reason });
      } finally {
        savingRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    }, []);

    const discardChanges = useCallback(() => {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = undefined;
      const view = viewRef.current;
      if (conflictRef.current) {
        conflictRef.current = null;
        setConflict(null);
        dirtyRef.current = false;
        setDirty(false);
        onReload();
        return;
      }
      if (view && view.state.doc.toString() !== savedTextRef.current) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: savedTextRef.current },
        });
      }
      dirtyRef.current = false;
      setDirty(false);
    }, [onReload]);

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
      setGoToOpen(false);
      setFindOpen(true);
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
      setFindOpen(false);
      setGoToOpen(true);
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
        jumpToLine,
        saveNow: () => performSave(false),
        discardChanges,
        getText: () => viewRef.current?.state.doc.toString() ?? savedTextRef.current,
      }),
      [openFind, openGoToLine, jumpToLine, performSave, discardChanges],
    );

    const captureSelectionQuote = useCallback(() => {
      const view = viewRef.current;
      const container = mountRef.current;
      if (!view || !container || !visible || !sessionAvailable) {
        setQuote(null);
        return;
      }
      const sel = view.state.selection.main;
      if (sel.empty) {
        setQuote(null);
        return;
      }
      const startLineObj = view.state.doc.lineAt(sel.from);
      const endPos = sel.to > sel.from ? sel.to - 1 : sel.to;
      const endLineObj = view.state.doc.lineAt(endPos);
      const fromRect = view.coordsAtPos(sel.from);
      const toRect = view.coordsAtPos(sel.to);
      if (!fromRect || !toRect) {
        setQuote(null);
        return;
      }
      const hostRect = container.getBoundingClientRect();
      // 锚定在选区起点字符位置，与 Diff 视图的弱提示条保持一致
      const anchor: ViewportRect = {
        left: fromRect.left,
        right: fromRect.right,
        top: fromRect.top,
        bottom: fromRect.bottom,
      };
      const bounds: HorizontalBounds = {
        left: hostRect.left,
        right: hostRect.right,
      };
      const snapshot = view.state.sliceDoc(startLineObj.from, endLineObj.to);
      const docIdentity = stableTextIdentity(view.state.doc.toString());
      setQuote({
        path,
        startLine: startLineObj.number,
        endLine: endLineObj.number,
        snapshot,
        sourceIdentity: docIdentity,
        contextIdentity: `${path}:${startLineObj.number}-${endLineObj.number}:${docIdentity}`,
        anchor,
        bounds,
      });
    }, [path, visible, sessionAvailable]);

    const [editorContext, setEditorContext] = useState<{
      from: number;
      to: number;
      selectedText: string;
      startLine: number;
      endLine: number;
      snapshot: string;
      sourceIdentity: string;
      contextIdentity: string;
    } | null>(null);
    const skipContextAutoFocusRef = useRef(false);

    // 右键时同步记录 CodeMirror 当前选区，并收起浮动选区工具栏，避免两套浮层重叠。
    const captureEditorContext = useCallback(() => {
      setQuote(null);
      const view = viewRef.current;
      if (!view) {
        setEditorContext(null);
        return;
      }
      const sel = view.state.selection.main;
      const selectedText = sel.empty ? "" : view.state.sliceDoc(sel.from, sel.to);
      const startLineObj = view.state.doc.lineAt(sel.from);
      const endPos = sel.to > sel.from ? sel.to - 1 : sel.to;
      const endLineObj = view.state.doc.lineAt(endPos);
      const snapshot = sel.empty ? "" : view.state.sliceDoc(startLineObj.from, endLineObj.to);
      const docIdentity = stableTextIdentity(view.state.doc.toString());
      setEditorContext({
        from: sel.from,
        to: sel.to,
        selectedText,
        startLine: startLineObj.number,
        endLine: endLineObj.number,
        snapshot,
        sourceIdentity: docIdentity,
        contextIdentity: `${path}:${startLineObj.number}-${endLineObj.number}:${docIdentity}`,
      });
    }, [path]);

    const handleCutSelection = useCallback(() => {
      const view = viewRef.current;
      if (!view || !editorContext?.selectedText) return;
      void app.content.copy(editorContext.selectedText);
      const { from, to } = view.state.selection.main;
      if (to > from) {
        view.dispatch({ changes: { from, to, insert: "" } });
      }
      view.focus();
    }, [app.content, editorContext]);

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
      const state = EditorState.create({
        doc: initialText,
        extensions: [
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
          languageComp.current.of(languageExtensionForPath(path)),
          syntaxHighlighting(ftaiSyntaxHighlight),
          ftaiEditorTheme,
          commentField,
          keymap.of([
            {
              key: "Mod-s",
              preventDefault: true,
              run: () => {
                void performSave(false);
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
            if (update.selectionSet || update.docChanged) {
              const head = update.state.selection.main.head;
              const lineObj = update.state.doc.lineAt(head);
              latestCallbacksRef.current.onCursorChange?.({
                line: lineObj.number,
                col: head - lineObj.from + 1,
                lineCount: update.state.doc.lines,
              });
              if (update.state.selection.main.empty) {
                setQuote(null);
              }
            }
            if (update.docChanged) {
              const nextText = update.state.doc.toString();
              const nextDirty = nextText !== savedTextRef.current;
              dirtyRef.current = nextDirty;
              setDirty(nextDirty);
              setQuote(null);
              if (!latestCallbacksRef.current.savesOnlyOnPress && !conflictRef.current) {
                clearTimeout(saveTimerRef.current);
                if (nextDirty) {
                  saveTimerRef.current = setTimeout(() => {
                    void performSave(false);
                  }, AUTO_SAVE_DELAY_MS);
                }
              }
            }
          }),
          EditorView.domEventHandlers({
            blur: () => {
              if (
                dirtyRef.current &&
                !latestCallbacksRef.current.savesOnlyOnPress &&
                !conflictRef.current
              ) {
                void performSave(false);
              }
              return false;
            },
            scroll: () => {
              setQuote(null);
              return false;
            },
          }),
        ],
      });

      const view = new EditorView({ state, parent: host });
      viewRef.current = view;
      const firstLine = view.state.doc.line(1);
      latestCallbacksRef.current.onCursorChange?.({
        line: firstLine.number,
        col: 1,
        lineCount: view.state.doc.lines,
      });

      return () => {
        // 卸载或切文件前对普通文件的未落盘修改做一次即时 flush（受保护文件绝不自动写）
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = undefined;
        if (
          dirtyRef.current &&
          !latestCallbacksRef.current.savesOnlyOnPress &&
          !conflictRef.current
        ) {
          const textToFlush = view.state.doc.toString();
          if (textToFlush !== savedTextRef.current) {
            void latestCallbacksRef.current
              .writeChecked(
                latestCallbacksRef.current.path,
                textToFlush,
                baseHashRef.current,
              )
              .catch(() => {});
          }
        }
        mountedRef.current = false;
        view.destroy();
        viewRef.current = null;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps -- 换文件或显式刷新时由父组件 key 重建实例
    }, [path]);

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

    const handleCreateComment = useCallback(
      (target: SelectionQuote, commentText: string) => {
        const draft: ReviewCommentDraft = {
          path: target.path,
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
      [app, ownerId],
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
      setGoToOpen(false);
      jumpToLine(parsed.line, parsed.col);
    };

    return (
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {/* 含 U+FFFD 替换字符提示：避免静默覆写损失原始非 UTF-8 字节 */}
        {hasReplacementChars && !conflict && (
          <div
            role="status"
            className="flex shrink-0 items-center gap-2 border-b border-border/60 bg-warning/10 px-3 py-1.5 text-xs text-foreground"
          >
            <IconAlertTriangle className="size-3.5 shrink-0 text-warning" />
            <span className="min-w-0 flex-1">{t("sidePanel.file.replacementCharsNotice")}</span>
          </div>
        )}

        {/* 自动保存冲突 / 磁盘删除 / 写失败横幅（对齐 Claude Desktop role="alert" 模式） */}
        {conflict && (
          <div
            role="alert"
            className="flex shrink-0 flex-wrap items-center gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs text-foreground"
          >
            <IconAlertTriangle className="size-3.5 shrink-0 text-destructive" />
            <span className="min-w-0 flex-1">
              {conflict.kind === "conflict"
                ? t("sidePanel.file.conflictDiskChanged")
                : conflict.kind === "missing"
                  ? t("sidePanel.file.conflictDiskDeleted")
                  : `${t("sidePanel.file.saveFailed")}${conflict.reason ? ` (${conflict.reason})` : ""}`}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button variant="outline" size="2xs" onClick={discardChanges}>
                {t("sidePanel.file.discardChanges")}
              </Button>
              {conflict.kind === "conflict" ? (
                <Button
                  variant="destructive"
                  size="2xs"
                  disabled={saving}
                  onClick={() => void performSave(true)}
                >
                  {t("sidePanel.file.overrideChanges")}
                </Button>
              ) : conflict.kind === "missing" ? (
                <Button
                  variant="default"
                  size="2xs"
                  disabled={saving}
                  onClick={() => void performSave(true)}
                >
                  {t("sidePanel.file.saveAnyway")}
                </Button>
              ) : (
                <Button
                  variant="default"
                  size="2xs"
                  disabled={saving}
                  onClick={() => void performSave(false)}
                >
                  {t("sidePanel.file.tryAgain")}
                </Button>
              )}
            </div>
          </div>
        )}

        {/* 页内查找与替换浮条（⌘F） */}
        {findOpen && (
          <div
            role="search"
            className="absolute right-3 top-2 z-20 flex flex-col gap-1.5 rounded-lg border border-border bg-popover p-1.5 text-xs text-popover-foreground [box-shadow:var(--popover-shadow)]"
          >
            <div className="flex items-center gap-1">
              <button
                type="button"
                className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-expanded={replaceOpen}
                aria-label={t("sidePanel.file.replace")}
                onClick={() => setReplaceOpen((v) => !v)}
              >
                {replaceOpen ? (
                  <IconChevronDown className="size-3" />
                ) : (
                  <IconChevronRight className="size-3" />
                )}
              </button>
              <input
                ref={findInputRef}
                type="text"
                value={findText}
                onChange={(e) => setFindText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setFindOpen(false);
                    viewRef.current?.focus();
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    if (e.shiftKey) handleFindPrev();
                    else handleFindNext();
                  }
                }}
                placeholder={t("sidePanel.file.findPlaceholder")}
                aria-label={t("sidePanel.file.findInFile")}
                className="h-6 w-44 rounded border border-input bg-background px-2 text-xs focus-visible:outline-none focus-visible:border-ring/70"
              />
              <span className="min-w-12 text-center text-2xs tabular-nums text-muted-foreground">
                {findText
                  ? matchStats.total > 0
                    ? t("sidePanel.file.matchCount", {
                        current: n(matchStats.current),
                        total: n(matchStats.total),
                      })
                    : t("sidePanel.file.noMatches")
                  : ""}
              </span>
              <button
                type="button"
                className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                aria-label={t("sidePanel.file.previousMatch")}
                disabled={!matchStats.total}
                onClick={handleFindPrev}
              >
                <IconArrowUp className="size-3.5" />
              </button>
              <button
                type="button"
                className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                aria-label={t("sidePanel.file.nextMatch")}
                disabled={!matchStats.total}
                onClick={handleFindNext}
              >
                <IconArrowDown className="size-3.5" />
              </button>
              <button
                type="button"
                className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label={t("sidePanel.browser.find.close")}
                onClick={() => {
                  setFindOpen(false);
                  viewRef.current?.focus();
                }}
              >
                <IconX className="size-3.5" />
              </button>
            </div>
            {replaceOpen && (
              <div className="flex items-center gap-1 pl-6">
                <input
                  type="text"
                  value={replaceText}
                  onChange={(e) => setReplaceText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setFindOpen(false);
                      viewRef.current?.focus();
                    } else if (e.key === "Enter" && viewRef.current && findText) {
                      e.preventDefault();
                      replaceNext(viewRef.current);
                    }
                  }}
                  placeholder={t("sidePanel.file.replacePlaceholder")}
                  aria-label={t("sidePanel.file.replace")}
                  className="h-6 w-44 rounded border border-input bg-background px-2 text-xs focus-visible:outline-none focus-visible:border-ring/70"
                />
                <Button
                  variant="ghost"
                  size="2xs"
                  disabled={!matchStats.total}
                  onClick={() => viewRef.current && replaceNext(viewRef.current)}
                >
                  <IconReplace className="size-3" />
                  {t("sidePanel.file.replace")}
                </Button>
                <Button
                  variant="ghost"
                  size="2xs"
                  disabled={!matchStats.total}
                  onClick={() => viewRef.current && replaceAll(viewRef.current)}
                >
                  {t("sidePanel.file.replaceAll")}
                </Button>
              </div>
            )}
          </div>
        )}

        {/* 跳至指定行浮条（⌃G，对齐 Claude Desktop） */}
        {goToOpen && (
          <div className="absolute right-3 top-2 z-20 flex flex-col gap-1 rounded-lg border border-border bg-popover p-2 text-xs text-popover-foreground [box-shadow:var(--popover-shadow)]">
            <div className="flex items-center gap-1.5">
              <input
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
                    setGoToOpen(false);
                    viewRef.current?.focus();
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    handleGoToSubmit();
                  }
                }}
                placeholder={t("sidePanel.file.goToLinePlaceholder")}
                aria-label={t("sidePanel.file.goToLine")}
                className="h-6 w-36 rounded border border-input bg-background px-2 text-xs tabular-nums focus-visible:outline-none focus-visible:border-ring/70"
              />
              <span className="text-2xs tabular-nums text-muted-foreground">
                {t("sidePanel.file.lineOfLines", {
                  lines: n(viewRef.current?.state.doc.lines ?? 1),
                })}
              </span>
              <button
                type="button"
                className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label={t("sidePanel.browser.find.close")}
                onClick={() => {
                  setGoToOpen(false);
                  viewRef.current?.focus();
                }}
              >
                <IconX className="size-3.5" />
              </button>
            </div>
            {goToError && (
              <p className="text-2xs text-destructive">
                {t("sidePanel.file.lineRangeError", {
                  lines: n(viewRef.current?.state.doc.lines ?? 1),
                })}
              </p>
            )}
          </div>
        )}

        {/* CodeMirror 6 画布（零常驻底栏，支持右键菜单） */}
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div
              ref={mountRef}
              data-code-editor={path}
              className="min-h-0 min-w-0 flex-1 overflow-hidden"
              onContextMenu={captureEditorContext}
              onPointerUp={(e) => {
                if (e.button === 0) captureSelectionQuote();
              }}
              onKeyUp={(e) => {
                if (e.key === "Escape") setQuote(null);
                else captureSelectionQuote();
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
            <ContextMenuItem
              disabled={!editorContext?.selectedText}
              onSelect={handleCutSelection}
            >
              <IconScissors />
              {t("sidePanel.browser.contextMenu.cut")}
            </ContextMenuItem>
            <ContextMenuItem
              disabled={!editorContext?.selectedText}
              onSelect={() => {
                if (editorContext?.selectedText) {
                  void app.content.copy(editorContext.selectedText);
                }
              }}
            >
              <IconCopy />
              {t("sidePanel.browser.contextMenu.copy")}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => void handlePasteClipboard()}>
              <IconClipboard />
              {t("sidePanel.browser.contextMenu.paste")}
            </ContextMenuItem>
            <ContextMenuItem onSelect={handleSelectAll}>
              <IconSelectAll />
              {t("sidePanel.browser.contextMenu.selectAll")}
            </ContextMenuItem>
            {editorContext?.selectedText && sessionAvailable && (
              <>
                <ContextMenuSeparator />
                <ContextMenuItem
                  onSelect={() => {
                    app.composer.addReference(
                      ownerId,
                      createFileLinesReference({
                        path,
                        content: editorContext.snapshot,
                        startLine: editorContext.startLine,
                        endLine: editorContext.endLine,
                      }),
                    );
                  }}
                >
                  <IconQuote />
                  {t("sidePanel.file.quoteSelection")}
                </ContextMenuItem>
                {app.sideChats.parentAvailable(ownerId) && (
                  <ContextMenuItem
                    onSelect={() => {
                      const reference = createFileLinesReference({
                        path,
                        content: editorContext.snapshot,
                        startLine: editorContext.startLine,
                        endLine: editorContext.endLine,
                      });
                      void app.sideChats.open(ownerId, {
                        kind: "references",
                        references: [reference],
                      });
                    }}
                  >
                    <IconMessageCircle />
                    {t("chat.quote.askInSideChat")}
                  </ContextMenuItem>
                )}
                <ContextMenuItem
                  onSelect={() => {
                    skipContextAutoFocusRef.current = true;
                    setPendingComment({
                      path,
                      startLine: editorContext.startLine,
                      endLine: editorContext.endLine,
                      snapshot: editorContext.snapshot,
                      sourceIdentity: editorContext.sourceIdentity,
                      contextIdentity: editorContext.contextIdentity,
                      anchor: { left: 0, right: 0, top: 0, bottom: 0 },
                      bounds: { left: 0, right: 0 },
                    });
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
          </ContextMenuContent>
        </ContextMenu>

        {/* 选区弱悬浮提示：选中代码后短暂提示右键菜单入口，约 2.4 秒后自动淡出，不遮挡编辑 */}
        {quote && visible && sessionAvailable && (
          <SelectionRightClickHint
            key={quote.contextIdentity}
            anchor={quote.anchor}
            bounds={quote.bounds}
            text={t("changes.diff.selectionRightClickHint")}
            onDismiss={() => setQuote(null)}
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
