import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from "react";
import type { FeatureTab, MessageScope } from "@ftai/plugin-sdk/features";
import {
  Button,
  Input,
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  useWorkspace,
  useAppShortcut,
  useSidePanel,
  useMessages,
  useShellNotice,
  droppedFilePaths,
} from '@ftai/plugin-sdk/app'
import { useEnsureHostSession } from '@ftai/plugin-sdk-internal/app'
import {
  IconChevronDown,
  IconChevronUp,
  IconClipboard,
  IconCopy,
  IconEraser,
  IconLetterCase,
  IconRegex,
  IconSearch,
  IconSelectAll,
  IconX,
} from "@tabler/icons-react";
import type {
  TerminalSessions,
  TerminalSearchResult,
} from "../feature/session-resources.ts";
import {
  clampTerminalTitle,
  TERMINAL_FEATURE_ID,
  type TerminalTabData,
} from "../feature/tab.ts";
import type {
  AppPorts,
  TerminalBridge,
  createTerminalHandles,
} from "./runtime.ts";

const NO_RESULT: TerminalSearchResult = { resultIndex: -1, resultCount: 0 };

export function createTerminalComponents(
  bridge: TerminalBridge,
  sessions: TerminalSessions,
  handles: ReturnType<typeof createTerminalHandles>,
  messages: MessageScope,
) {
  /** 组件树内接应用 hook，插件持有资源；StrictMode 的短暂摘挂不会关闭 shell。 */
  function Runtime() {
    const { sessionId, hostSessionId, cwd, localAvailable, settingsOpen } =
      useWorkspace();
    const ensureHostSession = useEnsureHostSession(),
      isAppShortcut = useAppShortcut(),
      panel = useSidePanel();
    const locale = useMessages(messages).locale();
    const ports = useMemo<AppPorts>(
      () => ({
        workspace: {
          sessionId,
          hostSessionId,
          cwd,
          localAvailable,
          settingsOpen,
        },
        ensureHostSession,
        isAppShortcut,
        openFeatureTab: () =>
          panel.openFeatureTab(TERMINAL_FEATURE_ID, "bottom"),
      }),
      [
        sessionId,
        hostSessionId,
        cwd,
        localAvailable,
        settingsOpen,
        ensureHostSession,
        isAppShortcut,
        panel,
      ],
    );
    useLayoutEffect(() => bridge.bindApp(ports), [ports]);
    useLayoutEffect(() => {
      sessions.syncTerminalLocalization();
    }, [locale]);
    return null;
  }
  function TerminalView({ handle }: { handle: string }) {
    const container = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
      const node = container.current;
      if (!node) return;
      let frame: number | undefined;
      const observer = new ResizeObserver(() => {
        if (frame !== undefined) cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          frame = undefined;
          sessions.fitTerminalSession(handle);
        });
      });
      sessions.attachTerminalSession(handle, node);
      sessions.focusTerminalSession(handle);
      observer.observe(node);
      return () => {
        if (frame !== undefined) cancelAnimationFrame(frame);
        observer.disconnect();
        // 只摘仍属于此容器的宿主，不能删掉已经被新视图接管的 DOM。
        sessions.detachTerminalSession(handle, node);
      };
    }, [handle]);
    return (
      <div ref={container} className="terminal-view h-full w-full min-h-0" />
    );
  }
  function View({ tab }: { tab: FeatureTab<TerminalTabData> }) {
    const m = useMessages(messages),
      panel = useSidePanel(),
      { showNotice } = useShellNotice();
    const root = useRef<HTMLDivElement>(null),
      searchInput = useRef<HTMLInputElement>(null);
    const [handle, setHandle] = useState<string | null>(null);
    const [searchOpen, setSearchOpen] = useState(false),
      [query, setQuery] = useState(""),
      [caseSensitive, setCase] = useState(false),
      [regex, setRegex] = useState(false);
    const [result, setResult] = useState(NO_RESULT),
      [menuSelection, setMenuSelection] = useState(false);
    const searchVisible = useRef(false);
    searchVisible.current = searchOpen;
    const update = (change: (data: TerminalTabData) => TerminalTabData) =>
      panel.updateFeatureTab(TERMINAL_FEATURE_ID, tab.id, change);
    // 副作用在提交阶段执行；句柄按稳定内容身份去重，React 重放 effect 不重复分配终端；
    // 会话接替改绑 sessionId 后重新获取句柄并连到新会话。
    useLayoutEffect(() => {
      const next = handles.ensure(tab.data);
      setHandle(next);
      if (tab.data.handle !== next)
        update((data) => ({ ...data, handle: next }));
    }, [tab.id, tab.data.contentId, tab.data.sessionId]);
    function openSearch() {
      setSearchOpen(true);
    }
    function closeSearch() {
      setSearchOpen(false);
      setResult(NO_RESULT);
      if (handle) {
        sessions.clearTerminalSearch(handle);
        sessions.focusTerminalSession(handle);
      }
    }
    function runSearch(direction: "next" | "previous", incremental = false) {
      if (!handle) return;
      if (!query) setResult(NO_RESULT);
      sessions.findInTerminal(
        handle,
        query,
        { caseSensitive, regex },
        direction,
        incremental,
      );
    }
    useLayoutEffect(() => {
      if (!handle) return;
      const stops = [
        sessions.onTerminalTitleChange(handle, (title) =>
          update((data) => ({ ...data, title: clampTerminalTitle(title) })),
        ),
        sessions.onTerminalExit(handle, () =>
          update((data) => ({ ...data, exited: true })),
        ),
        sessions.onTerminalNotice(handle, (message) =>
          showNotice("error", message),
        ),
        sessions.onTerminalSearchRequest(handle, openSearch),
        sessions.onTerminalSearchResults(handle, setResult),
      ];
      return () => {
        for (const stop of stops) stop();
      };
    }, [handle, tab.id, panel, showNotice]);
    useLayoutEffect(() => {
      if (searchOpen) {
        searchInput.current?.focus();
        searchInput.current?.select();
      }
    }, [searchOpen]);
    useLayoutEffect(() => {
      if (searchOpen) runSearch("next", true);
    }, [handle, searchOpen, query, caseSensitive, regex]);
    const count = !query
      ? ""
      : result.resultCount === 0
        ? m.t("search.noResults")
        : result.resultIndex < 0
          ? m.t("search.overLimit", { total: m.n(result.resultCount) })
          : m.t("search.count", {
              active: m.n(result.resultIndex + 1),
              total: m.n(result.resultCount),
            });
    const action = (run: (handle: string) => void) => {
      if (handle) run(handle);
    };
    function drag(event: DragEvent, drop: boolean) {
      if (!handle || !event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      if (drop)
        sessions.pasteDroppedPathsIntoTerminal(
          handle,
          droppedFilePaths(event.dataTransfer.files),
        );
      else event.dataTransfer.dropEffect = "copy";
    }
    return (
      <div
        ref={root}
        className="terminal-content relative flex min-h-0 flex-1 flex-col"
      >
        {searchOpen && (
          <div
            data-terminal-search
            className="popover-card absolute right-2 top-2 z-30 flex h-9 max-w-[calc(100%-1rem)] items-center gap-1 rounded-md px-1.5"
          >
            <Input
              ref={searchInput}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              data-terminal-search-input
              className="h-7 min-w-0 flex-1 border-0 bg-transparent px-1.5 text-xs shadow-none"
              placeholder={m.t("search.placeholder")}
              aria-label={m.t("search.label")}
              onKeyDown={(event) => {
                if (event.key === "Escape" || event.key === "Enter") {
                  event.preventDefault();
                  event.stopPropagation();
                  if (event.key === "Escape") closeSearch();
                  else runSearch(event.shiftKey ? "previous" : "next");
                }
              }}
            />
            <span
              className="shrink-0 text-2xs tabular-nums text-muted-foreground"
              aria-live="polite"
            >
              {count}
            </span>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-2xs"
                  className={
                    caseSensitive
                      ? "!bg-sidebar-row-fill-strong !text-foreground"
                      : ""
                  }
                  aria-pressed={caseSensitive}
                  aria-label={m.t("search.caseSensitive")}
                  onClick={() => setCase(!caseSensitive)}
                >
                  <IconLetterCase />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {m.t("search.caseSensitive")}
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-2xs"
                  className={
                    regex ? "!bg-sidebar-row-fill-strong !text-foreground" : ""
                  }
                  aria-pressed={regex}
                  aria-label={m.t("search.regex")}
                  onClick={() => setRegex(!regex)}
                >
                  <IconRegex />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {m.t("search.regex")}
              </TooltipContent>
            </Tooltip>
            <Button
              variant="ghost"
              size="icon-2xs"
              disabled={!query}
              aria-label={m.t("search.previous")}
              onClick={() => runSearch("previous")}
            >
              <IconChevronUp />
            </Button>
            <Button
              variant="ghost"
              size="icon-2xs"
              disabled={!query}
              aria-label={m.t("search.next")}
              onClick={() => runSearch("next")}
            >
              <IconChevronDown />
            </Button>
            <Button
              variant="ghost"
              size="icon-2xs"
              aria-label={m.t("search.close")}
              onClick={closeSearch}
            >
              <IconX />
            </Button>
          </div>
        )}
        <ContextMenu
          onOpenChange={(open) => {
            if (open)
              setMenuSelection(
                !!handle && sessions.terminalHasSelection(handle),
              );
          }}
        >
          <ContextMenuTrigger asChild disabled={!handle}>
            <div
              className="terminal-host"
              data-file-drop-owner
              onDragOver={(event) => drag(event, false)}
              onDrop={(event) => drag(event, true)}
            >
              {handle && <TerminalView handle={handle} />}
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent
            className="min-w-40"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              // 刚点了「查找」时留在查找框并选中已有查询词，便于直接覆盖输入。
              if (searchVisible.current) {
                searchInput.current?.focus();
                searchInput.current?.select();
              } else if (handle) sessions.focusTerminalSession(handle);
            }}
          >
            <ContextMenuItem
              disabled={!menuSelection}
              onSelect={() => action(sessions.copyTerminalSelection)}
            >
              <IconCopy />
              {m.t("contextMenu.copy")}
            </ContextMenuItem>
            <ContextMenuItem
              onSelect={() => action(sessions.pasteClipboardIntoTerminal)}
            >
              <IconClipboard />
              {m.t("contextMenu.paste")}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem
              onSelect={() => action(sessions.selectAllInTerminal)}
            >
              <IconSelectAll />
              {m.t("contextMenu.selectAll")}
            </ContextMenuItem>
            <ContextMenuItem
              onSelect={() => action(sessions.clearTerminalScreen)}
            >
              <IconEraser />
              {m.t("contextMenu.clear")}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={openSearch}>
              <IconSearch />
              {m.t("contextMenu.find")}
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      </div>
    );
  }
  return { View, Runtime };
}
