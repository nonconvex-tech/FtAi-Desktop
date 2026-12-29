import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import {
  IconChevronDown,
  IconChevronUp,
  IconDots,
  IconExternalLink,
  IconRefresh,
  IconTrash,
  IconWorldMap,
} from "@tabler/icons-react";
import { onRemoteDevice } from "@/lib/session-location";
import { settingsDetailOf } from "@/lib/shell-place";
import { useApplication } from "@/composables/react/useApplication";
import { useShell } from "@/composables/react/useShell";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useFeatureAvailability } from "@/composables/react/useFeatureAvailability";
import { BROWSER_EXTENSION_PACKAGE } from "@/stores/react/browser-settings";
import {
  createBrowserData,
  type ReactBrowserSettings,
} from "@/stores/react/browser-settings";
import {
  BROWSER_SEARCH_ENGINE_IDS,
  compactBrowserAddress,
} from "@shared/browser/browser-navigation";
import {
  BROWSER_STORAGE_DATA_CATEGORIES,
  type BrowserStorageDataCategory,
} from "@shared/browser/browser-storage";
import {
  groupVisitsByDay,
  type VisitListItem,
} from "@shared/browser/browser-visit";
import { SettingsPage } from "./SettingsPage";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";
import {
  ChromeExtensionDetail,
  ChromeExtensionGroupView,
  useChromeOnBrowserPage,
  useChromeSettings,
  type ChromeSettings,
} from "./BrowserExtensionSettings";
import { Button } from "../ui/Button";
import { Checkbox } from "../ui/Checkbox";
import { EmptyState } from "../ui/EmptyState";
import { SearchInput } from "../ui/SearchInput";
import { Select } from "../ui/Select";
import { Spinner } from "../ui/Spinner";
import { SurfaceCard } from "../ui/SurfaceCard";
import { Switch } from "../ui/Switch";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../ui/Dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/DropdownMenu";

type DataModel = ReturnType<typeof createBrowserData>;
type Notices = ReturnType<typeof useApplication>["foundation"]["notices"];
/** 浏览器数据、始终允许的网站与历史页共用结果提示，都用 page 模式。 */
const PAGE = { page: true } as const;
/** 选中的是「访问」而不是「地址」：同一地址可能来过多次，键要带上时间戳。 */
const visitKey = (visit: VisitListItem) => visit.visitMs + ":" + visit.url;
/** 一个展开的分组一次最多画这么多条，其余点「显示更多」再画；记录最多上万条，全部画出来会卡住设置页。 */
const HISTORY_PAGE_SIZE = 200;

function EmptyGroup({ title, description }: { title: string; description?: string }) {
  return (
    <SettingsGroup variant="plain">
      <EmptyState title={title} description={description} className="min-h-48" />
    </SettingsGroup>
  );
}

interface HistoryRowActions {
  open(url: string): void;
  remove(url: string): void;
  toggle(key: string): void;
}

/** 浏览历史的一行；memo，勾选、展开别的分组时其余行不重画。 */
const HistoryRow = memo(function HistoryRow({ visit, checked, time, actions }: { visit: VisitListItem; checked: boolean; time: Intl.DateTimeFormat; actions: HistoryRowActions }) {
  const { t } = useCoreMessages();
  return (
    <li
      className="group flex items-center gap-3 px-4 py-2 text-sm hover:bg-accent/50"
      onClick={() => actions.open(visit.url)}
    >
      {/* 勾选与菜单都挡住冒泡，否则点它们会连带打开页面；菜单在门户里也会冒泡到行。 */}
      <span className="flex shrink-0" onClick={(event) => event.stopPropagation()}>
        <Checkbox
          aria-label={visit.title || visit.url}
          checked={checked}
          onCheckedChange={() => actions.toggle(visitKey(visit))}
        />
      </span>
      {visit.faviconUrl ? (
        <img
          src={visit.faviconUrl}
          alt=""
          className="size-4 shrink-0 rounded-sm"
        />
      ) : (
        <IconWorldMap className="size-4 shrink-0 text-muted-foreground" />
      )}
      <span className="max-w-[45%] shrink-0 truncate group-hover:underline">
        {visit.title || visit.url}
      </span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground group-hover:underline">
        {compactBrowserAddress(visit.url) || visit.url}
      </span>
      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
        {time.format(visit.visitMs)}
      </span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            className="shrink-0 opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100"
            aria-label={t("settings.browserData.history.more")}
            onClick={(event) => event.stopPropagation()}
          >
            <IconDots />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          onClick={(event) => event.stopPropagation()}
        >
          <DropdownMenuItem onSelect={() => actions.open(visit.url)}>
            <IconExternalLink />
            {t("settings.browserData.history.open")}
          </DropdownMenuItem>
          <DropdownMenuItem variant="destructive" onSelect={() => actions.remove(visit.url)}>
            <IconTrash />
            {t("settings.browserData.history.remove")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
});
/**
 * 页面结果走主界面提示；读取器的 error / notice 是文案键。
 * 变更类操作开始时读取器会清空两者，所以这里读到的总是本次操作的结果。
 */
function reportResult(notices: Notices, model: DataModel, ok: boolean) {
  const { error, notice } = model.store.getState();
  if (ok && notice)
    notices.showNotice("success", "", { ...PAGE, messageKey: notice });
  else if (!ok && error)
    notices.showNotice("error", "", { ...PAGE, messageKey: error });
}
/** 默认存储读取失败时提示一次，按钮随之变为「重试」。 */
async function loadStorage(notices: Notices, model: DataModel) {
  await model.load("storage");
  if (model.store.getState().failed)
    notices.showNotice("error", "", {
      ...PAGE,
      messageKey: "settings.browserData.errors.unavailable",
    });
}
/** 读取器在每次 effect setup 中新建；StrictMode 探测、切子页和应用退出都释放各自代际。 */
export function BrowserSettings() {
  const { browserSettings, foundation } = useApplication(),
    shell = useShell(),
    detail = useStore(shell.store, settingsDetailOf),
    // 有电脑操控页时 Chrome 扩展放在那一页最下面，浏览器页不再有 Chrome 部分，也不建读取器（不订阅、不探测应用商店）
    chromeHere = useChromeOnBrowserPage(),
    chrome = useChromeSettings(chromeHere),
    // Chrome 扩展开不开放跟随能力键的远程可用性：运行中关掉时详情页当场退回浏览器页
    chromeEnabled = useFeatureAvailability().available(BROWSER_EXTENSION_PACKAGE) && chromeHere,
    chromeDetail = detail === "chrome" && chromeEnabled,
    [model, setModel] = useState<DataModel | null>(null);
  useEffect(() => {
    const value = createBrowserData(browserSettings!.services);
    setModel(value);
    // 历史与始终允许列表读取失败时只保持空列表，不打扰用户。
    if (detail === "history") void value.load("history");
    else if (detail === "permissions") void value.load("permissions");
    // Chrome 详情用不到内置浏览器的存储，读取失败不该在那里提示。
    else if (!chromeDetail) void loadStorage(foundation.notices, value);
    return () => value.dispose();
  }, [browserSettings, detail, chromeDetail]);
  if (chromeDetail) return chrome && <ChromeExtensionDetail model={chrome} />;
  if (!model) return null;
  return (
    <BrowserSettingsBody
      key={detail ?? "main"}
      settings={browserSettings!}
      model={model}
      chrome={chrome}
      chromeEnabled={chromeEnabled}
      detail={detail}
    />
  );
}
function BrowserSettingsBody({
  settings,
  model,
  chrome,
  chromeEnabled,
  detail,
}: {
  settings: ReactBrowserSettings;
  model: DataModel;
  chrome: ChromeSettings | null;
  /** Chrome 扩展是否放在这一页（没有电脑操控页且功能可用）。 */
  chromeEnabled: boolean;
  detail: string | null;
}) {
  const app = useApplication(),
    notices = app.foundation.notices,
    shell = useShell(),
    { t } = useCoreMessages(),
    state = useStore(model.store),
    prefs = useStore(settings.store),
    [clear, setClear] = useState(false),
    [selected, setSelected] = useState<BrowserStorageDataCategory[]>([
      ...BROWSER_STORAGE_DATA_CATEGORIES,
    ]);
  const back = () => shell.setSettingsDetail(null),
    report = (ok: boolean) => reportResult(notices, model, ok),
    failure = (error: unknown) => {
      if (error)
        notices.showNotice(
          "error",
          t("settings.browserData.saveFailed"),
          PAGE,
        );
    };
  async function revoke(origin: string) {
    // 读取器同一时刻只接受一项变更；只禁用正在移除的那一行。
    if (model.store.getState().busy) return;
    report(await model.revoke(origin));
  }
  if (detail === "history")
    return (
      <SettingsPage
        back
        onBack={back}
        title={t("settings.browserData.history.title")}
        description={t("settings.browserData.history.description")}
      >
        <BrowserHistory model={model} report={report} />
      </SettingsPage>
    );
  if (detail === "permissions")
    return (
      <SettingsPage
        back
        onBack={back}
        title={t("settings.browserData.sitePermissions.label")}
        description={t("settings.browserData.sitePermissions.listDescription")}
      >
        {/* 首次读取返回前不渲染列表区；之后移除重读时原地保留列表，不整块换成转圈。 */}
        {state.sites.length ? (
          <SettingsGroup>
            {state.sites.map((site) => (
              <SettingsRow
                key={site.origin}
                title={site.origin}
                truncateTitle
                description={t(
                  "settings.browserData.sitePermissions." +
                    (site.access && site.upload
                      ? "accessAndUpload"
                      : site.access
                        ? "access"
                        : "upload"),
                )}
                action={
                  <Button
                    variant="outline"
                    disabled={state.removing === site.origin}
                    aria-label={t(
                      "settings.browserData.sitePermissions.removeLabel",
                      { origin: site.origin },
                    )}
                    onClick={() => void revoke(site.origin)}
                  >
                    <IconTrash />
                    {t("settings.browserData.sitePermissions.remove")}
                  </Button>
                }
              />
            ))}
          </SettingsGroup>
        ) : (
          !state.loading && (
            <EmptyGroup
              title={t("settings.browserData.sitePermissions.empty")}
              description={t("settings.browserData.sitePermissions.emptyDescription")}
            />
          )
        )}
      </SettingsPage>
    );
  return (
    <SettingsPage
      title={t("settings.browserData.title")}
      description={t(
        chromeEnabled
          ? "settings.browserData.descriptionWithChrome"
          : "settings.browserData.description",
      )}
    >
      <SettingsGroup title={t("settings.browserData.linksAndSearch")}>
        <SettingsRow
          title={t("settings.browserData.chatLinks.label")}
          description={t("settings.browserData.chatLinks.description")}
          action={
            <Select
              className="w-44"
              aria-label={t("settings.browserData.chatLinks.label")}
              value={prefs.chatLinkBrowser}
              options={[
                { value: "builtin", label: t("webOpen.builtInBrowser") },
                { value: "system", label: t("settings.browserData.chatLinks.system") },
              ]}
              onValueChange={(value) => {
                void settings.setChatLinkBrowser(value).catch(failure);
              }}
            />
          }
        />
        <SettingsRow
          title={t("settings.browserData.search.label")}
          description={t("settings.browserData.search.description")}
          action={
            // 偏好写入在 store 内等待就绪并串行执行，控件不随加载、保存禁用。
            <Select
              className="w-44"
              aria-label={t("settings.browserData.search.label")}
              value={prefs.engine}
              options={BROWSER_SEARCH_ENGINE_IDS.map((value) => ({
                value,
                label: t("browserSearchEngines." + value),
              }))}
              onValueChange={(value) => {
                void settings.setEngine(value).catch(failure);
              }}
            />
          }
        />
        <SettingsRow
          title={t("settings.browserData.search.onlineLabel")}
          description={t("settings.browserData.search.onlineDescription")}
          action={
            <Switch
              checked={prefs.online}
              aria-label={t("settings.browserData.search.onlineLabel")}
              onCheckedChange={(value) => {
                void settings.setOnline(value).catch(failure);
              }}
            />
          }
        />
      </SettingsGroup>
      <SettingsGroup title={t("settings.browserData.history.title")}>
        <SettingsRow
          title={t("settings.browserData.history.label")}
          description={t("settings.browserData.history.description")}
          action={
            <Button
              variant="outline"
              onClick={() => shell.setSettingsDetail("history")}
            >
              {t("settings.browserData.history.manage")}
            </Button>
          }
        />
      </SettingsGroup>
      <SettingsGroup title={t("settings.browserData.sitePermissions.title")}>
        <SettingsRow
          title={t("settings.browserData.sitePermissions.label")}
          description={t("settings.browserData.sitePermissions.description")}
          action={
            <Button
              variant="outline"
              onClick={() => shell.setSettingsDetail("permissions")}
            >
              {t("settings.browserData.sitePermissions.manage")}
            </Button>
          }
        />
      </SettingsGroup>
      <SettingsGroup title={t("settings.browserData.action.title")}>
        <SettingsRow
          title={t("settings.browserData.action.label")}
          description={t("settings.browserData.action.description")}
          action={
            <Button
              variant="outline"
              disabled={
                state.loading ||
                state.busy ||
                (!state.descriptor && !state.failed)
              }
              onClick={() => {
                if (state.failed) void loadStorage(notices, model);
                else {
                  setSelected([...BROWSER_STORAGE_DATA_CATEGORIES]);
                  setClear(true);
                }
              }}
            >
              {state.loading || state.busy ? (
                <Spinner />
              ) : state.failed ? (
                <IconRefresh />
              ) : (
                <IconTrash />
              )}
              {t(
                "settings.browserData.action." +
                  (state.loading
                    ? "loading"
                    : state.busy
                      ? "clearing"
                      : state.failed
                        ? "retry"
                        : "open"),
              )}
            </Button>
          }
        />
      </SettingsGroup>
      {chrome && <ChromeExtensionGroupView model={chrome} />}
      <Dialog open={clear} onOpenChange={setClear}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("settings.browserData.dialog.title")}</DialogTitle>
            <DialogDescription>
              {t("settings.browserData.dialog.description")}
            </DialogDescription>
          </DialogHeader>
          <SurfaceCard as="div" role="group" aria-label={t("settings.browserData.dialog.categoriesLabel")}>
            {BROWSER_STORAGE_DATA_CATEGORIES.map((category) => {
              const key = category === "site_data" ? "siteData" : category,
                id = "browser-clear-" + category;
              return (
                <label key={category} htmlFor={id} className="flex items-start gap-3 px-3 py-2.5 hover:bg-accent/30">
                  <Checkbox
                    id={id}
                    className="mt-0.5"
                    checked={selected.includes(category)}
                    onCheckedChange={(on) =>
                      setSelected((old) =>
                        on ? [...old, category] : old.filter((item) => item !== category),
                      )
                    }
                  />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium">
                      {t("settings.browserData.categories." + key + ".title")}
                    </span>
                    <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">
                      {t("settings.browserData.categories." + key + ".description")}
                    </span>
                  </span>
                </label>
              );
            })}
          </SurfaceCard>
          <p className="text-xs leading-5 text-muted-foreground">
            {t("settings.browserData.dialog.consequence")}
          </p>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setClear(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={!selected.length}
              onClick={() => {
                setClear(false);
                void model.clear(selected).then(report);
              }}
            >
              {t("settings.browserData.action.clear")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsPage>
  );
}
function BrowserHistory({
  model,
  report,
}: {
  model: DataModel;
  report(ok: boolean): void;
}) {
  const { workspace } = useApplication(),
    shell = useShell(),
    messages = useCoreMessages(),
    { t } = messages,
    state = useStore(model.store),
    [query, setQuery] = useState(""),
    [selected, setSelected] = useState(new Set<string>()),
    [expanded, setExpanded] = useState(new Set<string>()),
    [limits, setLimits] = useState(new Map<string, number>()),
    [clear, setClear] = useState(false);
  // 换了搜索词，各分组重新从第一页画起。
  useEffect(() => setLimits(new Map()), [query]);
  useEffect(() => {
    const timer = setTimeout(() => void model.load("history", query), 150);
    return () => clearTimeout(timer);
  }, [model, query]);
  // 读取后只保留仍在列表里的勾选：过滤后看不见的项不能被「移除所选」带走。
  useEffect(() => {
    const alive = new Set(state.visits.map(visitKey));
    setSelected((old) => {
      const next = new Set([...old].filter((item) => alive.has(item)));
      return next.size === old.size ? old : next;
    });
  }, [state.visits]);
  const groups = groupVisitsByDay(state.visits),
    selectedUrls = [
      ...new Set(
        state.visits
          .filter((visit) => selected.has(visitKey(visit)))
          .map((visit) => visit.url),
      ),
    ],
    day = new Intl.DateTimeFormat(messages.locale(), {
      year: "numeric",
      month: "long",
      day: "numeric",
    }),
    locale = messages.locale(),
    time = useMemo(() => new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }), [locale]);
  // 行的操作经一个引用稳定的对象转给当前这次渲染的函数：行是 memo 的，勾选一条不重画其余各行。
  const latest = useRef({ open, remove, toggle: (key: string) => setSelected((old) => toggle(old, key)) });
  latest.current = { open, remove, toggle: (key: string) => setSelected((old) => toggle(old, key)) };
  const actions = useMemo<HistoryRowActions>(() => ({
    open: (url) => latest.current.open(url),
    remove: (url) => latest.current.remove([url]),
    toggle: (key) => latest.current.toggle(key),
  }), []);
  /**
   * 开一个新对话并在它的侧栏里打开这条记录（开新对话时设置随之关掉）：复用当前对话等于往无关上下文里塞网页。
   */
  function open(url: string) {
    // 内置浏览器在本机：正在远程设备上对话时，新对话开在本机
    const current = workspace.getSession(workspace.store.getState().currentSessionId);
    if (!shell.sidebar.newChat(onRemoteDevice(current) ? null : undefined)) return;
    shell.panels.openBrowser(undefined, url);
  }
  function remove(urls: string[]) {
    if (!urls.length) return;
    void model.removeVisits(urls, query).then((ok) => {
      setSelected(new Set());
      report(ok);
    });
  }
  function toggle(set: Set<string>, item: string) {
    const next = new Set(set);
    if (next.has(item)) next.delete(item);
    else next.add(item);
    return next;
  }
  return (
    <>
      <SettingsGroup variant="plain">
        <div className="flex flex-col gap-4">
          <SearchInput
            variant="surface"
            size="md"
            aria-label={t("settings.browserData.history.searchPlaceholder")}
            placeholder={t("settings.browserData.history.searchPlaceholder")}
            value={query}
            onValueChange={setQuery}
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium">
              {t("settings.browserData.history.allRecords")}
            </span>
            <div className="flex items-center gap-2">
              {selectedUrls.length > 0 && (
                <Button
                  variant="outline"
                  onClick={() => remove(selectedUrls)}
                >
                  <IconTrash />
                  {t("settings.browserData.history.removeSelected")}
                </Button>
              )}
              <Button
                variant="outline"
                disabled={!state.visits.length && !query}
                onClick={() => setClear(true)}
              >
                {t("settings.browserData.history.clearAll")}
              </Button>
            </div>
          </div>
        </div>
      </SettingsGroup>
      {/* 读取失败降级为空列表，不在页内报错。 */}
      {state.loading && !state.visits.length ? (
        <SettingsGroup variant="plain">
          <div className="flex justify-center py-10 text-muted-foreground">
            <Spinner size="md" label={t("settings.browserData.action.loading")} />
          </div>
        </SettingsGroup>
      ) : !state.visits.length ? (
        <EmptyGroup title={t("settings.browserData.history." + (query ? "noMatch" : "empty"))} />
      ) : (
        groups.map((group) => {
          // 默认全部收起，有搜索词时全部展开：结果藏在收起的分组里等于没搜。
          const show = !!query.trim() || expanded.has(group.dayKey);
          return (
            <SettingsGroup key={group.dayKey}>
              <button
                type="button"
                aria-expanded={show}
                className="flex w-full items-center justify-between px-4 py-3 text-sm font-medium focus-ring"
                onClick={() => setExpanded((old) => toggle(old, group.dayKey))}
              >
                <span>{day.format(group.dayStartMs)}</span>
                <span className="flex items-center gap-2">
                  <span className="text-xs font-normal text-muted-foreground">
                    {messages.n(group.items.length)}
                  </span>
                  {show ? (
                    <IconChevronUp className="size-4 text-muted-foreground" />
                  ) : (
                    <IconChevronDown className="size-4 text-muted-foreground" />
                  )}
                </span>
              </button>
              {show && (
                <ul>
                  {group.items.slice(0, limits.get(group.dayKey) ?? HISTORY_PAGE_SIZE).map((visit) => (
                    <HistoryRow
                      key={visitKey(visit)}
                      visit={visit}
                      checked={selected.has(visitKey(visit))}
                      time={time}
                      actions={actions}
                    />
                  ))}
                </ul>
              )}
              {show && group.items.length > (limits.get(group.dayKey) ?? HISTORY_PAGE_SIZE) && (
                <div className="px-4 pb-3">
                  <Button
                    variant="ghost"
                    size="lg"
                    onClick={() => setLimits((old) => new Map(old).set(group.dayKey, (old.get(group.dayKey) ?? HISTORY_PAGE_SIZE) + HISTORY_PAGE_SIZE))}
                  >
                    {t("settings.browserData.history.showMore", { count: messages.n(group.items.length - (limits.get(group.dayKey) ?? HISTORY_PAGE_SIZE)) })}
                  </Button>
                </div>
              )}
            </SettingsGroup>
          );
        })
      )}
      {/* 清空不可撤销，加一道确认；与按类别清理浏览数据的对话框是两件事。 */}
      <Dialog open={clear} onOpenChange={setClear}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t("settings.browserData.history.clearTitle")}
            </DialogTitle>
            <DialogDescription>
              {t("settings.browserData.history.clearDescription")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" size="lg" onClick={() => setClear(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="destructive"
              size="lg"
              onClick={() => {
                setClear(false);
                setSelected(new Set());
                void model.clearVisits().then(report);
              }}
            >
              {t("settings.browserData.history.clearConfirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
