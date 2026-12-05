import type { KeybindingId } from "@/lib/keybinding-utils";
import { featureCommandKey } from "@/lib/feature-ids";
import type { FeatureIcon } from "@ftai/plugin-sdk/features";
import { BrowserControl } from "./BrowserControl";
import { BrowserDownloads } from "./BrowserDownloads";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import {
  IconArrowLeft,
  IconArrowRight,
  IconChevronDown,
  IconChevronUp,
  IconExternalLink,
  IconRefresh,
  IconSearch,
  IconX,
  IconFileText,
  IconGitCompare,
  IconLoader2,
  IconMessages,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useShell } from "@/composables/react/useShell";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import {
  resolveBrowserAddress,
  BROWSER_BLANK_URL,
} from "@shared/browser/browser-navigation";
import {
  localServiceLabel,
  localServiceUrl,
  type LocalServicesSnapshot,
} from "@shared/browser/browser-local-services";
import type { OmniboxTab } from "@shared/browser/browser-omnibox";
import { shouldFocusAddressOnActivation } from "@/lib/browser/browser-address-focus";
import { resolveBrowserFailure } from "@/lib/browser/browser-error";
import ftaiMark from "@/assets/ftai-mark.svg";
import { BrowserAddress, type BrowserAddressHandle } from "./BrowserAddress";
import { Button, Input, Kbd } from "@ftai/design-system";

/** 面板只持有地址编辑与查找状态；导航/Guest/工具执行仍由应用持有，换位置不会重新挂载网页。 */
export function BrowserContent({
  id,
  visible,
}: {
  id: string;
  visible: boolean;
}) {
  const app = useApplication(),
    { panels } = useShell(),
    { t } = useCoreMessages(),
    runtime = app.browserRuntime,
    settings = app.browserSettings;
  const tab = useStore(runtime.store, (s) => s.tabs.get(id)),
    all = useStore(runtime.store, (s) => s.tabs),
    panelState = useStore(
      panels.store,
      useShallow((s) => ({ scopeKey: s.scopeKey, scopes: s.scopes })),
    );
  const host = useRef<HTMLDivElement>(null),
    root = useRef<HTMLDivElement>(null),
    findInput = useRef<HTMLInputElement>(null),
    address = useRef<BrowserAddressHandle | null>(null),
    initialFocus = useRef(true);
  const [findOpen, setFindOpen] = useState(false),
    [query, setQuery] = useState(""),
    [hostRect, setHostRect] = useState({ top: 0, right: 0, width: 0 });
  const tabs = useMemo<OmniboxTab[]>(
    () =>
      [...all.values()].flatMap((tab) => {
        const location = panels.find(tab.id);
        return tab.id !== id && location?.key === panelState.scopeKey
          ? [
              {
                id: tab.id,
                url: tab.url,
                title: tab.title,
                faviconUrl: tab.faviconUrl,
                surface: location.surface,
              },
            ]
          : [];
      }),
    [all, panels, panelState.scopes, panelState.scopeKey, id],
  );
  const focusPage = () => runtime.focus(id);
  async function navigate(raw: string) {
    if (!settings || !tab) return;
    const owner = tab.sessionId;
    await settings.connect();
    const current = runtime.store.getState().tabs.get(id);
    if (!current || current.sessionId !== owner) return;
    const url = resolveBrowserAddress(raw, settings.store.getState().engine);
    if (!url) runtime.failAddress(id, raw);
    else runtime.navigate(id, url);
    focusPage();
  }
  function reload(cache = true) {
    const failed = runtime.store.getState().tabs.get(id)?.failure;
    if (failed?.description === "unsupported_protocol") {
      void navigate(failed.url ?? "");
      return;
    }
    if (cache) runtime.reload(id);
    else runtime.action(id, "reloadIgnoringCache");
  }
  function closeFind(focus = true) {
    setFindOpen(false);
    runtime.find(id, null);
    if (focus) focusPage();
  }
  function openFind() {
    setFindOpen(true);
    queueMicrotask(() => {
      findInput.current?.focus();
      findInput.current?.select();
    });
  }
  /** 查找条挂在 body：按视口右缘换算，贴宿主右上角。位置没变就不重渲染整条工具栏。 */
  function measureHost() {
    const rect = host.current?.getBoundingClientRect();
    if (!rect) return;
    const next = { top: rect.top, right: document.documentElement.clientWidth - rect.right, width: rect.width };
    setHostRect((old) => old.top === next.top && old.right === next.right && old.width === next.width ? old : next);
  }
  const findShown = useRef(findOpen);
  findShown.current = findOpen;
  // 查找条打开的那一刻先量一次，之后随窗口缩放更新；查找条关闭时不额外挂 window.resize。
  useLayoutEffect(() => {
    if (!findOpen || !visible) return;
    measureHost();
    const onResize = () => measureHost();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [findOpen, visible]);
  useLayoutEffect(() => {
    if (!host.current) return;
    const release = runtime.registerHost(id, host.current);
    if (!visible) return release;
    const resize = new ResizeObserver(() => {
      runtime.scheduleSyncGeometry();
      // 拖宽右栏、开合动画时每帧都会回调：只在查找条开着时才跟踪宿主位置。
      if (findShown.current) measureHost();
    });
    resize.observe(host.current);
    return () => {
      resize.disconnect();
      release();
    };
  }, [runtime, id, visible]);
  useEffect(() => {
    if (!visible) {
      closeFind(false);
      runtime.flushNavigation();
      return;
    }
    if (initialFocus.current && tab) {
      if (shouldFocusAddressOnActivation({ ...tab, agentTurnId: tab.turnId })) {
        // 新页可以由模态菜单创建；等菜单卸下焦点约束再聚焦，不能被旧菜单抢回，也不展开建议。
        // 新建时 visible 会先抖一次，这一帧被取消就留到下次显示；聚焦真正执行了才算用掉这次机会。
        const frame = requestAnimationFrame(() => {
          initialFocus.current = false;
          address.current?.focus(false);
        });
        return () => cancelAnimationFrame(frame);
      }
      initialFocus.current = false;
    }
  }, [visible, tab?.id]);
  useEffect(() => {
    closeFind(false);
  }, [tab?.url]);
  // 网页进程退出后旧 Guest 已移除，查找结果作废，收起查找条。
  useEffect(() => {
    if (tab?.recovering) closeFind(false);
  }, [tab?.recovering]);
  useEffect(() => {
    if (!visible) return;
    const action = (action: string) => {
      if (action === "focus-address") address.current?.focus();
      else if (action === "find") openFind();
      else if (action === "back" || action === "forward")
        runtime.action(id, action);
      else if (action === "reload") reload();
      else if (action === "reload-ignoring-cache") reload(false);
    };
    const off = runtime.attachUI(id, action);
    const key = (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        event.defaultPrevented ||
        document.querySelector('[aria-modal="true"],[data-radix-menu-content]')
      )
        return;
      if (!root.current?.contains(document.activeElement)) return;
      const mod = event.metaKey || event.ctrlKey;
      if (mod && event.key.toLowerCase() === "l") {
        event.preventDefault();
        address.current?.focus();
      } else if (mod && event.key.toLowerCase() === "f") {
        event.preventDefault();
        openFind();
      } else if (mod && event.key.toLowerCase() === "r") {
        event.preventDefault();
        reload(!event.shiftKey);
      } else if (
        event.altKey &&
        ["ArrowLeft", "ArrowRight"].includes(event.key)
      ) {
        event.preventDefault();
        runtime.action(id, event.key === "ArrowLeft" ? "back" : "forward");
      } else if (
        event.key === "Escape" &&
        findOpen &&
        !(event.target as HTMLElement)?.closest("[data-browser-address]")
      ) {
        event.preventDefault();
        closeFind();
      }
    };
    window.addEventListener("keydown", key);
    return () => {
      off();
      window.removeEventListener("keydown", key);
    };
  }, [visible, runtime, id, settings, tab?.sessionId, findOpen]);
  useEffect(() => {
    if (!findOpen || !visible) return;
    runtime.find(id, query);
  }, [query, findOpen, visible]);
  if (!tab) return null;
  const failed = tab.failure,
    loading = tab.loading && tab.url !== BROWSER_BLANK_URL;
  // 整页截图撑大 webview 期间收起工具栏（保留地址栏状态）与进度条，撑大时内容区里看不到工具栏。
  const capturing = !!tab.captureSurface;
  const toolbar = settings && (
    <form
      className="page-toolbar browser-panel-toolbar"
      data-size="panel"
      data-tabs
      style={capturing ? { display: "none" } : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        address.current?.submit();
      }}
    >
      <div className="page-toolbar-content">
        <BrowserControl
          label={t("sidePanel.browser.back")}
          disabled={!tab.canGoBack}
          onClick={() => runtime.action(id, "back")}
        >
          <IconArrowLeft />
        </BrowserControl>
        <BrowserControl
          label={t("sidePanel.browser.forward")}
          disabled={!tab.canGoForward}
          onClick={() => runtime.action(id, "forward")}
        >
          <IconArrowRight />
        </BrowserControl>
        <BrowserControl
          label={t("sidePanel.browser." + (loading ? "stop" : "reload"))}
          onClick={() => (loading ? runtime.action(id, "stop") : reload())}
        >
          {loading ? <IconX /> : <IconRefresh />}
        </BrowserControl>
        <BrowserControl
          label={t("sidePanel.browser.find.open")}
          disabled={tab.url === BROWSER_BLANK_URL || !!failed}
          onClick={openFind}
        >
          <IconSearch />
        </BrowserControl>
        <BrowserAddress
          id={id}
          url={failed?.url || tab.url}
          visible={visible}
          tabs={tabs}
          handle={address}
          navigate={(raw) => void navigate(raw)}
          switchTab={(target) => {
            const found = panels.find(target);
            if (found) panels.activate(target);
          }}
          focusPage={focusPage}
        />
      </div>
      <div className="page-toolbar-actions window-no-drag">
        <BrowserDownloads id={id} visible={visible} />
        <BrowserControl
          label={t("sidePanel.browser.openExternal")}
          disabled={tab.url === BROWSER_BLANK_URL}
          onClick={() => {
            void settings.services
              .openExternal(tab.url)
              .catch(() =>
                app.foundation.notices.showNotice(
                  "error",
                  t("externalResource.errors.openFailed"),
                ),
              );
          }}
        >
          <IconExternalLink />
        </BrowserControl>
      </div>
    </form>
  );
  return (
    <section
      ref={root}
      data-browser-panel
      data-browser-tab-id={id}
      tabIndex={-1}
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-background outline-none"
    >
      {toolbar}
      {loading && !capturing && (
        <div
          data-browser-loading-bar
          className="h-px shrink-0 overflow-hidden bg-primary/15"
          aria-hidden
        >
          <div className="react-browser-loading-progress h-full w-1/3 bg-primary" />
        </div>
      )}
      <div
        ref={host}
        data-react-browser-host={id}
        className="relative min-h-0 flex-1 overflow-hidden"
      >
        {tab.recovering ? (
          <div
            data-browser-recovering
            className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-background px-8 text-center"
          >
            <IconLoader2 className="size-8 animate-spin text-muted-foreground" />
            <p className="text-sm font-medium">
              {t("sidePanel.browser.recoveringTitle")}
            </p>
            <p className="max-w-72 text-xs leading-5 text-muted-foreground">
              {t("sidePanel.browser.recoveringDescription")}
            </p>
          </div>
        ) : failed ? (
          <BrowserFailure
            code={failed.code}
            description={failed.description}
            url={failed.url || tab.url}
            loading={!!loading}
            reload={() => reload()}
          />
        ) : tab.url === BROWSER_BLANK_URL && settings ? (
          <BrowserNewTab
            id={id}
            visible={visible}
            navigate={(value) => void navigate(value)}
          />
        ) : null}
      </div>
      {findOpen &&
        visible &&
        createPortal(
          <div
            data-browser-find
            // 网页在 z-40 的常驻层，查找条只能挂 body 并压在其上；贴右上角（right-2 top-2）、宽度随内容。
            className="popover-card fixed z-50 flex h-9 items-center gap-1 rounded-md px-1.5"
            style={{
              top: hostRect.top + 8,
              right: hostRect.right + 8,
              maxWidth: Math.max(0, hostRect.width - 16),
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                closeFind();
              }
            }}
          >
            <Input
              ref={findInput}
              size="sm"
              borderless
              data-browser-find-input
              aria-label={t("sidePanel.browser.find.label")}
              placeholder={t("sidePanel.browser.find.placeholder")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="min-w-0 flex-1 text-xs"
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  runtime.find(id, query, true, !event.shiftKey);
                }
              }}
            />
            <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
              {t("sidePanel.browser.find.count", {
                active: tab.find?.ordinal ?? 0,
                total: tab.find?.matches ?? 0,
              })}
            </span>
            <BrowserControl
              label={t("sidePanel.browser.find.previous")}
              disabled={!query}
              onClick={() => runtime.find(id, query, true, false)}
            >
              <IconChevronUp />
            </BrowserControl>
            <BrowserControl
              label={t("sidePanel.browser.find.next")}
              disabled={!query}
              onClick={() => runtime.find(id, query, true)}
            >
              <IconChevronDown />
            </BrowserControl>
            <BrowserControl
              label={t("sidePanel.browser.find.close")}
              onClick={() => closeFind()}
            >
              <IconX />
            </BrowserControl>
          </div>,
          document.body,
        )}
    </section>
  );
}
function BrowserNewTab({
  id,
  visible,
  navigate,
}: {
  id: string;
  visible: boolean;
  navigate(url: string): void;
}) {
  const app = useApplication(),
    { panels, features } = useShell(),
    { t } = useCoreMessages(),
    [snapshot, setSnapshot] = useState<LocalServicesSnapshot>();
  const expanded = useStore(
    app.browserSettings!.store,
    (state) => state.localExpanded,
  );
  // 读生效的组合键而非默认值，用户改绑后跟着变
  const keybindings = useStore(
    app.foundation.keybindings.store,
    (state) => state.effective,
  );
  const registrations = useStore(
      features.registry.store,
      (state) => state.registrations,
    ),
    service = app.browserSettings!.services.local;
  useEffect(() => {
    let stop: (() => void) | undefined,
      token: string | undefined,
      generation = 0;
    const sync = () => {
      const mine = ++generation;
      stop?.();
      stop = undefined;
      if (token) {
        void service.unsubscribe(token).catch(() => {});
        token = undefined;
      }
      if (!visible || document.visibilityState === "hidden") return;
      const key = crypto.randomUUID();
      token = key;
      stop = service.onChanged((value) => {
        if (mine === generation) setSnapshot(value);
      });
      void service
        .subscribe(key)
        .then((value) => {
          if (mine === generation) setSnapshot(value);
        })
        .catch(() => {
          if (mine === generation)
            setSnapshot({
              status: "unavailable",
              services: [],
              scannedAtMs: Date.now(),
            });
        });
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      generation++;
      stop?.();
      if (token) void service.unsubscribe(token).catch(() => {});
      document.removeEventListener("visibilitychange", sync);
    };
  }, [visible, service]);
  const found = panels.find(id),
    surface = found?.surface ?? "side";
  // 工具卡片与「＋」菜单同源同序：功能标签、侧边对话、审阅、文件。
  // 审阅与文件只在右栏、且会话绑定本机工作区时提供；单例已开着也列出，点它切过去并撤掉新标签页。
  const chatScope = !!found?.key.startsWith("chat:") && !panels.browserOnly(),
    localWorkspace = useStore(panels.store, (state) => state.bottomAvailable),
    // 侧边对话等工具的来源是主列会话（已安排页里是右栏的会话），不是首页的当前会话。
    currentSession = useStore(panels.store, (state) => state.mainSessionId),
    sourceId = chatScope ? currentSession : null;
  const tools: {
    id: string;
    icon: FeatureIcon;
    label: string;
    shortcut?: KeybindingId;
    run(): unknown;
  }[] = [
    ...registrations
      .filter(
        (r) =>
          !panels.browserOnly() &&
          r.feature.sidePanelTab &&
          r.feature.sidePanelTab.surfaces.includes(surface) &&
          r.feature.sidePanelTab.create.available(),
      )
      .map((r) => ({
        id: r.feature.id,
        icon: r.feature.sidePanelTab!.icon,
        label: r.feature.sidePanelTab!.create.label(),
        shortcut: r.feature.sidePanelTab!.shortcutCommand
          ? featureCommandKey(
              r.feature.id,
              r.feature.sidePanelTab!.shortcutCommand!,
            )
          : undefined,
        run: () => panels.openFeature(r.feature.id, surface),
      })),
    ...(surface === "side" &&
    sourceId &&
    app.sideChats.parentAvailable(sourceId)
      ? [
          {
            id: "sideChat",
            icon: IconMessages,
            label: t("sidePanel.actions.sideChat"),
            shortcut: "openSideChat" as const,
            run: () => {
              void app.sideChats.open(sourceId);
            },
          },
        ]
      : []),
    ...(surface === "side" && chatScope && app.workbench && localWorkspace
      ? [
          {
            id: "review",
            icon: IconGitCompare,
            label: t("sidePanel.actions.review"),
            shortcut: "openReview" as const,
            run: () => panels.openReview(),
          },
          {
            id: "file",
            icon: IconFileText,
            label: t("sidePanel.actions.file"),
            shortcut: "openFileTab" as const,
            run: () => panels.openFile(),
          },
        ]
      : []),
  ];
  return (
    <div
      data-browser-new-tab-page
      className="absolute inset-0 z-20 overflow-y-auto bg-background"
    >
      {/* 参考 Claude 的新标签页：整块纵向居中，先是图标与欢迎语，再是工具入口；内容超出可视区时照常滚动。
          本机服务只在真有服务（或探测失败）时出现，没有就整段不渲染，不留空标题。 */}
      <div className="react-browser-new-tab mx-auto flex min-h-full w-full max-w-xl flex-col justify-center gap-6 px-6 py-10">
        <div className="flex flex-col items-center gap-3 text-center">
          <img src={ftaiMark} alt="" className="size-12" />
          <h1 className="text-lg font-medium text-foreground">
            {t("sidePanel.browser.welcome.title")}
          </h1>
          <p className="max-w-xs text-xs leading-5 text-muted-foreground">
            {t("sidePanel.browser.welcome.subtitle")}
          </p>
        </div>
        {!!tools.length && (
          <section className="flex w-full flex-col gap-2">
            <div className="react-browser-new-tools">
              {tools.map(({ id: key, icon: Icon, label, run, shortcut }) => {
                const combo = shortcut && keybindings.get(shortcut);
                return (
                <button
                  key={key}
                  type="button"
                  className="soft-ring flex h-11 min-w-0 items-center gap-2.5 rounded-surface-inner border border-border/70 bg-background px-3 text-left hover:bg-accent/60 focus-visible:soft-ring-active"
                  onClick={() => {
                    panels.replaceBlank(id, run);
                  }}
                >
                  <Icon className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">
                    {label}
                  </span>
                  {combo && <Kbd keys={combo.split("+")} />}
                </button>
                );
              })}
            </div>
          </section>
        )}
        {snapshot?.scannedAtMs != null &&
          (snapshot.status === "unavailable" ||
            !!snapshot.services.length) && (
            <section className="flex w-full flex-col gap-1">
              <h2 className="text-center text-xs font-medium text-muted-foreground">
                {t("sidePanel.browser.localServices.title")}
                {!!snapshot.services.length && (
                  <span className="font-normal">
                    {" · "}
                    {snapshot.services.length}
                  </span>
                )}
              </h2>
              {snapshot.status === "unavailable" && (
                <p className="py-2 text-center text-xs text-muted-foreground">
                  {t("sidePanel.browser.localServices.unavailable")}
                </p>
              )}
              {!!snapshot.services.length && (
                <>
                  {/* hover 底铺满整宽，文字与工具卡片的图标同样内缩 px-3 */}
                  <ul className="flex flex-col">
                    {(expanded
                      ? snapshot.services
                      : snapshot.services.slice(0, 5)
                    ).map((service) => (
                      <li key={service.pid + ":" + service.port}>
                        <button
                          type="button"
                          className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs outline-none hover:bg-accent focus-visible:bg-accent"
                          onClick={() => navigate(localServiceUrl(service))}
                        >
                          <span className="min-w-0 flex-1 truncate font-mono tabular-nums">
                            {localServiceLabel(service)}
                          </span>
                          <span className="max-w-[45%] shrink-0 truncate text-muted-foreground">
                            {service.processName}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                  {(expanded || snapshot.services.length > 5) && (
                    <button
                      type="button"
                      className="rounded-lg px-3 py-1.5 text-center text-xs text-muted-foreground outline-none hover:bg-accent focus-visible:bg-accent"
                      onClick={() => app.browserSettings!.expandLocal(!expanded)}
                    >
                      {t(
                        "sidePanel.browser.localServices." +
                          (expanded ? "showLess" : "showMore"),
                        { count: snapshot.services.length - 5 },
                      )}
                    </button>
                  )}
                </>
              )}
            </section>
          )}
      </div>
    </div>
  );
}
function BrowserFailure({
  code,
  description,
  url,
  loading,
  reload,
}: {
  code: number | "renderer" | "setup";
  description: string;
  url: string;
  loading: boolean;
  reload(): void;
}) {
  const { t } = useCoreMessages(),
    [expanded, setExpanded] = useState(false),
    failure = resolveBrowserFailure(code, description);
  let host = url;
  try {
    host = new URL(url).host || url;
  } catch {}
  useEffect(() => setExpanded(false), [code, url]);
  return (
    <div
      data-browser-failure
      className="absolute inset-0 z-20 overflow-y-auto bg-background"
    >
      <div className="mx-auto w-full max-w-md px-8 pt-24 pb-12">
        <img src={ftaiMark} alt="" className="size-8" />
        <h2 className="mt-6 text-sm font-semibold text-foreground">
          {t("sidePanel.browser.error.title." + failure.title)}
        </h2>
        <p className="mt-2 whitespace-pre-line text-xs leading-5 text-muted-foreground">
          {t("sidePanel.browser.error.reason." + failure.category, { host })}
        </p>
        {!!failure.suggestions.length && (
          <>
            <p className="mt-5 text-xs text-muted-foreground">
              {t("sidePanel.browser.error.tryLabel")}
            </p>
            <ul className="mt-1 list-disc space-y-1 pl-5 text-xs leading-5 text-muted-foreground">
              {failure.suggestions.map((key) => (
                <li key={key}>
                  {/* 展开入口与其余建议同为灰色正文，悬停才加深并出现下划线 */}
                  {key === "checkProxy" && failure.expandable ? (
                    <button
                      type="button"
                      className="cursor-pointer text-left underline-offset-2 hover:text-foreground hover:underline"
                      aria-expanded={expanded}
                      onClick={() => setExpanded(!expanded)}
                    >
                      {t("sidePanel.browser.error.suggestion." + key)}
                    </button>
                  ) : (
                    <span>{t("sidePanel.browser.error.suggestion." + key)}</span>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
        <div className="text-selectable mt-6 cursor-text space-y-0.5 text-2xs leading-5 text-muted-foreground">
          <p data-browser-failure-reason>{failure.errorCode}</p>
          {url && url !== BROWSER_BLANK_URL && (
            <p
              data-browser-failure-address
              className="break-all text-muted-foreground/70"
            >
              {url}
            </p>
          )}
        </div>
        <Button
          type="button"
          variant="secondary"
          size="lg"
          className="mt-8"
          data-browser-failure-reload
          disabled={loading}
          onClick={reload}
        >
          {t("sidePanel.browser.error.reload")}
        </Button>
        {expanded && (
          <div data-browser-failure-details className="mt-8 space-y-4">
            {["connection", "dns", "firewall", "proxy"].map((key) => (
              <div key={key}>
                <p className="text-xs font-medium text-foreground">
                  {t("sidePanel.browser.error.detail." + key + ".title")}
                </p>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  {t("sidePanel.browser.error.detail." + key + ".description")}
                </p>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
