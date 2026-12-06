import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { useStore } from "zustand";
import {
  IconArrowUpRight,
  IconHistory,
  IconSearch,
  IconWorldMap,
  IconX,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { createBrowserOmnibox } from "@/stores/react/browser-omnibox";
import {
  browserAddressDisplayValue,
  browserSearchUrl,
  compactBrowserAddress,
  BROWSER_BLANK_URL,
} from "@shared/browser/browser-navigation";
import {
  omniboxFillText,
  type OmniboxCandidate,
  type OmniboxTab,
} from "@shared/browser/browser-omnibox";
import {
  imeAutofillSuffix,
  imeCompositionQuery,
  type ImeCompositionBase,
} from "@/lib/browser/browser-ime-autofill";
import {
  insertTrailingSuffix,
  removeTrailingSuffix,
} from "@/lib/browser/input-suffix";
import { highlightMatches } from "@/lib/text-highlight";
import { Button } from "../ui/Button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";

export interface BrowserAddressHandle {
  focus(suggestions?: boolean): void;
  blur(): void;
  submit(): void;
}
/** 输入框保持原生非受控 DOM：组合期只能用原编辑命令增删后缀，React 重写 value 会打断 Blink 的组合区间。 */
export function BrowserAddress({
  id,
  url,
  visible,
  tabs,
  handle,
  navigate,
  switchTab,
  focusPage,
}: {
  id: string;
  url: string;
  visible: boolean;
  tabs: OmniboxTab[];
  handle: { current: BrowserAddressHandle | null };
  navigate(value: string): void;
  switchTab(id: string): void;
  focusPage(): void;
}) {
  const { browserSettings } = useApplication(),
    messages = useCoreMessages(),
    { t } = messages;
  const settings = browserSettings!,
    input = useRef<HTMLInputElement>(null),
    anchor = useRef<HTMLDivElement>(null),
    list = useRef<HTMLDivElement>(null);
  const preferences = useStore(settings.store),
    current = useRef({
      url,
      tabs,
      visible,
      navigate,
      switchTab,
      focusPage,
      messages,
      preferences,
    });
  current.current = {
    url,
    tabs,
    visible,
    navigate,
    switchTab,
    focusPage,
    messages,
    preferences,
  };
  const [focused, setFocused] = useState(false),
    [open, setOpen] = useState(false),
    [bounds, setBounds] = useState({ left: 0, top: 0, width: 0, maxHeight: 0 }),
    [failedIcons, setFailedIcons] = useState(new Set<string>());
  const edit = useRef({
    focused: false,
    open: false,
    edited: false,
    composing: false,
    allow: false,
    suppress: false,
    rowFilled: false,
    autofill: undefined as string | undefined,
    base: undefined as ImeCompositionBase | undefined,
    suffix: "",
    echoes: [] as string[],
    /** 输入框里当前显示的文本：用来识别输入法上屏后补发的、值没变的 input。 */
    display: "",
    selecting: false,
    disposed: false,
  });
  const callbacks = useRef({ key(_key: string) {} });
  const model = useMemo(
    () =>
      createBrowserOmnibox(settings.services.guest, {
        tabId: id,
        tabs: () => current.current.tabs,
        engine: () => current.current.preferences.engine,
        locale: () => current.current.messages.locale(),
        online: () => current.current.preferences.online,
        onDeferredKey: (key) => callbacks.current.key(key),
      }),
    [settings, id],
  );
  const state = useStore(model.store),
    e = edit.current;
  function show(value: boolean) {
    e.open = value;
    setOpen(value);
  }
  function write(text: string, start = text.length, end = text.length) {
    e.display = text;
    if (input.current) {
      input.current.value = text;
      if (document.activeElement === input.current)
        input.current.setSelectionRange(start, end);
    }
  }
  function resetFill() {
    e.autofill = undefined;
    e.rowFilled = false;
  }
  function dismiss() {
    show(false);
    if (e.focused && e.edited) write(model.store.getState().raw);
    resetFill();
    model.close();
  }
  function blur() {
    input.current?.blur();
    e.focused = false;
    e.composing = false;
    e.base = undefined;
    e.suffix = "";
    e.echoes = [];
    setFocused(false);
    dismiss();
    write(compactBrowserAddress(current.current.url));
  }
  function focus(suggestions = true) {
    if (!e.focused) {
      e.focused = true;
      e.edited = false;
      e.suppress = false;
      setFocused(true);
      write(browserAddressDisplayValue(current.current.url));
      model.setRaw(input.current?.value ?? "");
      if (current.current.url === BROWSER_BLANK_URL && suggestions) {
        show(true);
        model.query("");
      } else model.close();
    }
    input.current?.focus();
    if (!e.selecting) input.current?.select();
  }
  function choose(item: OmniboxCandidate) {
    if (!model.store.getState().items.some((entry) => entry.id === item.id))
      return;
    const action = item.action;
    if (e.composing) input.current?.blur();
    blur();
    if (action.kind === "switch") current.current.switchTab(action.tabId);
    else
      current.current.navigate(
        action.kind === "search"
          ? browserSearchUrl(action.query, current.current.preferences.engine)
          : action.url,
      );
  }
  function submit() {
    if (e.composing) return;
    const value = model.store.getState(),
      selected =
        e.open && value.items.find((item) => item.id === value.selectedId);
    if (selected) choose(selected);
    else {
      const text = e.edited
        ? value.raw
        : browserAddressDisplayValue(current.current.url);
      blur();
      current.current.navigate(text);
    }
  }
  function hasSuffix() {
    const field = input.current,
      raw = model.store.getState().raw;
    return (
      e.edited &&
      !e.rowFilled &&
      field?.value !== raw &&
      field?.selectionStart === raw.length &&
      field?.selectionEnd === field?.value.length
    );
  }
  function move(delta: number) {
    const s = model.store.getState();
    if (!s.items.length) return;
    const index = s.items.findIndex((item) => item.id === s.selectedId);
    if (index <= 0 && hasSuffix()) e.autofill = input.current?.value;
    const next =
        (((Math.max(0, index) + delta) % s.items.length) + s.items.length) %
        s.items.length,
      item = s.items[next],
      autofill = next === 0 && e.autofill !== undefined;
    e.allow = false;
    show(true);
    model.select(item.id);
    const text = autofill
      ? e.autofill!
      : omniboxFillText(item, s.raw, current.current.tabs);
    e.rowFilled = !autofill && text !== s.raw;
    write(text, autofill ? s.raw.length : text.length);
    list.current
      ?.querySelector<HTMLElement>(`[data-suggestion-index="${next}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }
  function revert() {
    const raw = model.store.getState().raw;
    write(raw);
    e.suppress = true;
    e.allow = false;
    resetFill();
    model.query(raw, false);
  }
  function key(key: string) {
    if (key === "ArrowDown") move(1);
    else if (key === "Enter") submit();
  }
  callbacks.current.key = key;
  useLayoutEffect(() => {
    const value = { focus, blur, submit };
    handle.current = value;
    return () => {
      if (handle.current === value) handle.current = null;
    };
  });
  function keydown(event: KeyboardEvent<HTMLInputElement>) {
    if (e.composing || event.nativeEvent.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (e.open && model.deferKey(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!e.open) {
        blur();
        current.current.focusPage();
        return;
      }
      const index = model.store
        .getState()
        .items.findIndex(
          (item) => item.id === model.store.getState().selectedId,
        );
      if (index > 0) move(-index);
      else if (hasSuffix()) revert();
      else dismiss();
    } else if (
      hasSuffix() &&
      ["Backspace", "Delete", "ArrowRight"].includes(event.key)
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key !== "ArrowRight") revert();
      else {
        const text = input.current?.value ?? "";
        model.setRaw(text);
        e.allow = false;
        resetFill();
        model.query(text, false);
        write(text);
      }
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      if (e.open) move(event.key === "ArrowDown" ? 1 : -1);
      else {
        e.allow = false;
        show(true);
        model.query(e.edited ? model.store.getState().raw : "", false);
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      submit();
    } else if (event.key === "Home" || event.key === "End")
      event.stopPropagation();
  }
  useLayoutEffect(() => {
    const field = input.current!;
    function onInput(event: Event) {
      const ev = event as InputEvent;
      if (e.echoes[0] === ev.inputType) {
        e.echoes.shift();
        return;
      }
      // 上屏后输入法可能再补一次值没有变化的 input；它不代表新的输入意图，不能重新查询或关掉补全。
      if (e.edited && !e.composing && field.value === e.display) return;
      e.display = field.value;
      e.edited = true;
      resetFill();
      show(true);
      if (e.composing || ev.isComposing) {
        const result = imeCompositionQuery(
          e.base ?? { before: "", after: "" },
          ev.data ?? "",
          "composing",
        );
        e.suppress = false;
        e.allow = result.allowAutofill;
        model.query(result.query, result.allowAutofill);
        return;
      }
      const kind = ev.inputType;
      if (kind === "insertText" || !field.value) e.suppress = false;
      else if (kind?.startsWith("delete")) e.suppress = true;
      e.allow =
        kind === "insertText" &&
        field.selectionStart === field.value.length &&
        field.selectionEnd === field.value.length &&
        !e.suppress &&
        field.value === field.value.trim();
      model.query(field.value, e.allow);
    }
    function start() {
      e.composing = true;
      if (!e.base) {
        const start = field.selectionStart ?? field.value.length,
          end = field.selectionEnd ?? field.value.length;
        e.base = {
          before: field.value.slice(0, start),
          after: field.value.slice(end),
        };
        e.suffix = "";
      }
    }
    function before(event: InputEvent) {
      if (e.suffix && event.inputType.includes("Composition")) {
        e.echoes.push("deleteContentBackward");
        if (!removeTrailingSuffix(field, e.suffix)) e.echoes.pop();
        e.suffix = "";
      }
    }
    function end(event: CompositionEvent) {
      e.composing = false;
      const result = imeCompositionQuery(
          e.base ?? { before: "", after: "" },
          event.data ?? "",
          "committed",
        ),
        previous = model.store.getState().raw,
        suffix = e.suffix;
      e.base = undefined;
      e.suffix = "";
      e.echoes = [];
      if (
        !(
          result.allowAutofill &&
          suffix &&
          previous === result.query &&
          field.value === result.query + suffix
        )
      )
        field.value = result.query;
      e.display = field.value;
      e.edited = true;
      e.suppress = false;
      e.allow = result.allowAutofill;
      show(true);
      model.query(result.query, result.allowAutofill);
    }
    const release = model.store.subscribe((state, before) => {
      const entry = state.completion;
      if (!entry || entry === before.completion || entry.input !== state.raw)
        return;
      queueMicrotask(() => {
        if (
          e.disposed ||
          !e.allow ||
          e.suppress ||
          !e.focused ||
          !e.open ||
          model.store.getState().raw !== entry.input
        )
          return;
        if (e.composing) {
          if (e.suffix) return;
          const suffix = imeAutofillSuffix(state.raw, entry);
          if (suffix) {
            e.echoes.push("insertText");
            insertTrailingSuffix(field, suffix);
            e.suffix = suffix;
            e.display = field.value;
          }
        } else if (field.value === entry.input)
          write(entry.value, entry.input.length);
      });
    });
    field.addEventListener("input", onInput);
    field.addEventListener("compositionstart", start);
    field.addEventListener("beforeinput", before);
    field.addEventListener("compositionend", end);
    return () => {
      release();
      field.removeEventListener("input", onInput);
      field.removeEventListener("compositionstart", start);
      field.removeEventListener("beforeinput", before);
      field.removeEventListener("compositionend", end);
      model.close();
    };
  }, [model]);
  useEffect(() => {
    if (!focused) write(compactBrowserAddress(url));
  }, [url, focused]);
  useEffect(() => {
    if (!visible) blur();
  }, [visible]);
  useEffect(() => {
    if (e.open && !e.composing) {
      e.allow = false;
      resetFill();
      const raw = model.store.getState().raw;
      write(raw);
      model.query(raw, false);
    }
  }, [preferences.engine, preferences.online, messages.locale()]);
  useEffect(() => {
    if (e.open) model.rebuild();
  }, [tabs]);
  useEffect(() => {
    if (!open || !visible) return;
    const place = () => {
      const rect = anchor.current?.getBoundingClientRect();
      if (rect)
        setBounds({
          left: rect.left,
          top: rect.bottom + 4,
          width: Math.min(rect.width, window.innerWidth - rect.left - 8),
          maxHeight: Math.max(
            0,
            Math.min(384, window.innerHeight - rect.bottom - 12),
          ),
        });
    };
    place();
    const resize = new ResizeObserver(place);
    if (anchor.current) resize.observe(anchor.current);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      resize.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, visible]);
  useEffect(() => {
    e.disposed = false;
    return () => {
      e.disposed = true;
      model.close();
    };
  }, [model]);
  const actionLabel = (item: OmniboxCandidate) =>
    t(
      `sidePanel.browser.suggestions.${item.kind === "tab" ? "switchTab" : item.kind === "query" ? "historySearch" : item.action.kind === "search" ? "searchWith" : "visit"}`,
      { engine: t(`browserSearchEngines.${preferences.engine}`) },
    );
  // 标题行命中只加粗；描述行是灰字，命中片段另用前景色。
  const highlight = (text: string, match = "font-semibold") =>
    highlightMatches(text, e.edited ? state.raw : "").map((part, i) => (
      <span key={i} className={part.match ? match : undefined}>
        {part.text}
      </span>
    ));
  const expanded = open && visible && (e.edited || state.localReady);
  return (
    <div ref={anchor} className="relative min-w-0 flex-1">
      <input
        ref={input}
        data-browser-address={id}
        defaultValue={compactBrowserAddress(url)}
        role="combobox"
        aria-label={t("sidePanel.browser.addressLabel")}
        aria-expanded={expanded}
        aria-controls={"browser-suggestions-" + id}
        aria-activedescendant={
          expanded && state.selectedId
            ? "browser-option-" +
              id +
              "-" +
              state.items.findIndex((item) => item.id === state.selectedId)
            : undefined
        }
        aria-autocomplete="both"
        autoComplete="off"
        spellCheck={false}
        inputMode="url"
        placeholder={focused ? t("sidePanel.browser.addressPlaceholder") : ""}
        className={
          "soft-ring flex h-7 w-full rounded-md border border-input bg-background px-2 text-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring/70 focus-visible:soft-ring-active " +
          (focused ? "text-left" : "text-center")
        }
        onFocus={() => focus()}
        onBlur={(event) => {
          if (
            !(event.relatedTarget as HTMLElement)?.closest(
              `[data-browser-suggestions]`,
            )
          )
            blur();
        }}
        onMouseDown={() => {
          e.selecting = !e.focused;
          if (
            e.focused &&
            !e.open &&
            current.current.url === BROWSER_BLANK_URL
          ) {
            show(true);
            model.query("");
          }
        }}
        onMouseUp={() => {
          if (e.selecting) {
            e.selecting = false;
            input.current?.select();
          }
        }}
        onKeyDown={keydown}
      />
      {!focused && !compactBrowserAddress(url) && (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 flex items-center justify-center truncate px-2 text-xs text-muted-foreground"
        >
          {t("sidePanel.browser.addressPlaceholder")}
        </span>
      )}
      {expanded &&
        createPortal(
          <div
            ref={list}
            data-browser-suggestions={id}
            id={"browser-suggestions-" + id}
            role="listbox"
            aria-label={t("sidePanel.browser.addressLabel")}
            className="popover-card fixed z-50 overflow-y-auto overscroll-contain rounded-md border border-border bg-popover p-1 text-popover-foreground"
            style={bounds}
            onBlur={(event) => {
              if (
                !event.currentTarget.contains(event.relatedTarget) &&
                event.relatedTarget !== input.current
              )
                blur();
            }}
          >
            {state.items.map((item, index) => {
              const Icon =
                item.kind === "query"
                  ? IconHistory
                  : item.action.kind === "search"
                    ? IconSearch
                    : item.kind === "tab"
                      ? IconArrowUpRight
                      : IconWorldMap;
              const selected = item.id === state.selectedId;
              const forget = t(
                "sidePanel.browser.suggestions." +
                  (item.remove && "query" in item.remove
                    ? "forgetQuery"
                    : "forgetUrl"),
              );
              return (
                <div
                  key={item.id}
                  id={"browser-option-" + id + "-" + index}
                  role="option"
                  aria-selected={selected}
                  data-suggestion-id={item.id}
                  data-suggestion-index={index}
                  data-suggestion-kind={item.kind}
                  data-highlighted={selected ? "" : undefined}
                  className="browser-suggestion group soft-ring flex cursor-default select-none items-center gap-2 rounded-md px-2 py-1.5 text-xs text-foreground outline-none data-[highlighted]:soft-ring-active"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(item)}
                >
                  {item.faviconUrl && !failedIcons.has(item.faviconUrl) ? (
                    <img
                      src={item.faviconUrl}
                      alt=""
                      className="size-4 shrink-0 rounded-sm"
                      onError={() =>
                        setFailedIcons((old) =>
                          new Set(old).add(item.faviconUrl!),
                        )
                      }
                    />
                  ) : (
                    <Icon className="size-4 shrink-0 text-muted-foreground" />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs">{highlight(item.title)}</p>
                    <p className="truncate text-2xs text-muted-foreground">
                      {item.detail
                        ? highlight(item.detail, "font-semibold text-foreground")
                        : actionLabel(item)}
                    </p>
                    {item.kind === "tab" && (
                      <span className="text-2xs text-muted-foreground">
                        {actionLabel(item)}
                      </span>
                    )}
                  </div>
                  {/* 只有可删除的行有按钮，不占位；行悬停、高亮或按钮键盘聚焦时才显出 */}
                  {item.remove && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          size="icon-2xs"
                          variant="ghost"
                          aria-label={forget}
                          className="shrink-0 text-muted-foreground opacity-0 focus-visible:opacity-100 group-hover:opacity-100 group-data-[highlighted]:opacity-100"
                          onClick={(event) => {
                            event.stopPropagation();
                            void model.remove(item);
                          }}
                          onMouseDown={(event) => event.preventDefault()}
                        >
                          <IconX className="size-3.5" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>{forget}</TooltipContent>
                    </Tooltip>
                  )}
                </div>
              );
            })}
            {(state.status || !state.items.length) && (
              <p
                role="status"
                aria-live="polite"
                className="px-2 py-2 text-2xs text-muted-foreground"
              >
                {t(
                  "sidePanel.browser.suggestions." +
                    (state.status || (state.loading ? "loading" : "empty")),
                )}
              </p>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
