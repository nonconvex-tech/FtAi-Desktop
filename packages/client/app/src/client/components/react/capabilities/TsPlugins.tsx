import { useEffect, useId, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import {
  IconAlertCircle,
  IconBox,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCircleArrowUp,
  IconCopy,
  IconExternalLink,
  IconPackage,
  IconRefresh,
  IconRosetteDiscountCheckFilled,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { pluginManagerErrorDetail, pluginManagerErrorText } from "@/composables/react/plugin-manager-errors";
import { useShell } from "@/composables/react/useShell";
import { declaredCapabilities } from "@/lib/plugin-capabilities";
import { isNewerVersion, pluginPackageName, pluginSpecVersion } from "@/lib/plugin-spec";
import { formatLocalStorageSize } from "@/lib/storage-usage";
import { cn } from "@/lib/utils";
import {
  PluginManagerError,
  type ManagedPlugin,
  type MarketLocalized,
  type MarketOrigin,
  type MarketPlugin,
  type PluginStorage,
  type PublishedPlugin,
} from "@/services/plugin-manager.service";
import { readmeVersion, updatablePlugins } from "@/stores/react/plugin-management";
import { localizedText, managedDescription } from "../settings/FeatureDetail";
import { InternalUserMark } from "../settings/AccountSettings";
import { ContentDialog } from "../chat/ContentDialog";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Checkbox } from "../ui/Checkbox";
import { Input } from "../ui/Input";
import { Notice } from "../ui/Notice";
import { PageHeading } from "../ui/PageHeading";
import { Spinner } from "../ui/Spinner";
import { Switch } from "../ui/Switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/Dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/DropdownMenu";
import {
  CapabilityDetailHeader,
  CapabilityHoverCard,
  CapabilitySearch,
  Glyph,
  SectionTitle,
  TooltipButton,
  useCapabilities,
} from "./common";
import { EnabledSwitch, Placeholder, RemoveButton, Stop, linkProps } from "./Details";
import { CapabilityList, InstallPluginDialog } from "./PluginCapabilities";
import { ReadmeView } from "./ReadmeView";

/**
 * 能力中心的「插件」Tab：上方是装着的第三方插件，下方是插件市场；详情页管启停、
 * 更新与卸载，「设置」打开插件在设置「功能与插件」里的那一页。数据都在插件管理（stores/react/plugin-management.ts），这里只画。
 */

function usePluginManagement() {
  const manager = useApplication().pluginManagement;
  if (!manager) throw new Error("Plugin management required");
  return manager;
}

/** 按当前语言取中英两份文案中的一份。 */
function useLocalized() {
  const { locale } = useCoreMessages();
  return (text: MarketLocalized | null | undefined) =>
    text ? (locale().toLowerCase().startsWith("zh") ? text["zh-CN"] : text["en-US"]) : "";
}

/** 插件的显示名：装着的用包里的名称，市场上的用市场的名称，都没有时用包名。 */
function usePluginTitle() {
  const { locale } = useCoreMessages(),
    localized = useLocalized();
  return (name: string, plugin: ManagedPlugin | undefined, listing: MarketPlugin | undefined) =>
    (plugin && localizedText(plugin.title, locale())) ||
    (listing ? localized(listing.name) : "") ||
    name;
}

/** 一个插件的设置页与功能页入口：插件停用时没有注册，按钮随之消失。有设置页的列设置页，否则列带「更多」页的功能页。 */
function PluginPages({ name, title }: { name: string; title: string }) {
  const shell = useShell(),
    { t } = useCoreMessages(),
    registry = useStore(shell.features.registry.store, (s) => s.registrations);
  const owned = registry.filter((registration) => registration.owner === name);
  const pages = owned.filter((registration) => shell.features.canOpenSettings(registration));
  const entries = pages.length
    ? pages.map(({ feature }) => {
        const label = feature.settings!.label();
        return {
          id: feature.id,
          ariaLabel: t("settings.features.openSettingsLabel", {
            name: pages.length > 1 ? label : title,
          }),
          text: pages.length > 1 ? label : t("settings.features.openSettings"),
          open: () => shell.openSettings(feature.id),
        };
      })
    : owned
        .filter(
          (registration) =>
            registration.feature.view?.more && shell.features.canOpen(registration),
        )
        .map(({ feature }) => ({
          id: feature.id,
          ariaLabel: t("settings.features.openPageLabel", { name: title }),
          text: t("settings.features.openPage"),
          open: () => shell.openView(feature.id),
        }));
  return entries.map((entry) => (
    <Button key={entry.id} variant="outline" aria-label={entry.ariaLabel} onClick={entry.open}>
      {entry.text}
    </Button>
  ));
}

/** 异步取数的结果：取数中（或没在取）为 undefined。 */
type Fetched<T> = { value: T } | { error: unknown } | undefined;

/**
 * 按 `deps` 重新取数：`fetcher` 为 null 时不取；依赖变了丢弃上一次还没回来的结果。
 * 取不到的错误交给调用方按场景处理。
 */
function useFetched<T>(fetcher: (() => Promise<T>) | null, deps: readonly unknown[]): Fetched<T> {
  const [result, setResult] = useState<Fetched<T>>(undefined);
  useEffect(() => {
    setResult(undefined);
    if (!fetcher) return;
    let live = true;
    fetcher().then(
      (value) => {
        if (live) setResult({ value });
      },
      (error: unknown) => {
        if (live) setResult({ error });
      },
    );
    return () => {
      live = false;
    };
    // fetcher 每次渲染都是新函数，重取只由调用方给的 deps 决定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return result;
}

/**
 * 一个插件的缓存与数据占用：进页或打开确认框时在宿主那边当场统计一次（目录大时要几秒），不缓存。统计中为 undefined，失败为
 * null；`revision` 变了（如插件换了版本）重新统计。
 */
function usePluginStorage(name: string, enabled: boolean, revision?: string | null) {
  const manager = usePluginManagement(),
    result = useFetched(enabled ? () => manager.storage(name) : null, [manager, name, enabled, revision]);
  if (!result) return undefined;
  return "value" in result ? (result.value ?? null) : null;
}

/** 详情页的版本列表最多先列几个，其余折叠。 */
const VERSION_LIMIT = 5;

/**
 * package.json 里的仓库地址换成能在浏览器打开的网页地址：去掉 `git+` 前缀与 `.git` 后缀，`git@host:path` 换成 https。
 * 换不成 http(s) 的不显示。
 */
export function repositoryWebUrl(raw: string): string | null {
  let url = raw.trim().replace(/^git\+/, "");
  const ssh = /^git@([^:/]+):(.+)$/.exec(url);
  if (ssh) url = `https://${ssh[1]}/${ssh[2]}`;
  url = url.replace(/\.git$/, "");
  return /^https?:\/\//i.test(url) ? url : null;
}

/**
 * 卸载确认：插件的缓存（能重新下载的内容）随卸载删掉，只说会释放多少空间，不解释缓存是什么；插件有数据时多一个勾选项，默认
 * 不勾，勾了连数据一起删，释放的数字随之变化（docs/plugins/index.md 的 `ctx.localInstall`）。大小算出来之前不挡
 * 卸载：这时卸载就是保留数据。
 */
function RemovePluginDialog({
  name,
  title,
  dataLabel,
  onClose,
  onConfirm,
}: {
  name: string;
  title: string;
  dataLabel: ManagedPlugin["dataLabel"];
  onClose(): void;
  onConfirm(removeData: boolean): void;
}) {
  const { t, locale } = useCoreMessages(),
    storage = usePluginStorage(name, true),
    [removeData, setRemoveData] = useState(false);
  const size = (bytes: number) => formatLocalStorageSize(bytes, locale()),
    data =
      localizedText(dataLabel, locale()) ||
      t("settings.pluginManager.confirmRemove.dataDefault"),
    freed = (storage?.cacheBytes ?? 0) + (removeData ? (storage?.dataBytes ?? 0) : 0);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t("settings.pluginManager.confirmRemove.title", { name: title })}
          </DialogTitle>
          <DialogDescription>
            {freed > 0
              ? t("settings.pluginManager.confirmRemove.freeing", { size: size(freed) })
              : t("settings.pluginManager.confirmRemove.description")}
          </DialogDescription>
        </DialogHeader>
        {storage === undefined ? (
          <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
            <Spinner />
            {t("settings.pluginManager.confirmRemove.measuring")}
          </p>
        ) : (
          !!storage?.dataBytes && (
            <label className="flex items-start gap-2.5 text-sm">
              <Checkbox
                className="mt-0.5"
                checked={removeData}
                onCheckedChange={setRemoveData}
              />
              <span className="min-w-0">
                <span className="block">
                  {t("settings.pluginManager.confirmRemove.removeData", {
                    data,
                    size: size(storage.dataBytes),
                  })}
                </span>
                <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">
                  {t(
                    removeData
                      ? "settings.pluginManager.confirmRemove.removeHint"
                      : "settings.pluginManager.confirmRemove.keepHint",
                  )}
                </span>
              </span>
            </label>
          )
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="destructive" onClick={() => onConfirm(removeData)}>
            {t("settings.pluginManager.confirmRemove.action")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 可折叠的技术详情与一键复制：默认收起，避免把底层诊断铺满界面。 */
function TechnicalDetails({ detail }: { detail: string }) {
  const { t } = useCoreMessages(),
    [open, setOpen] = useState(false),
    [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(detail);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // 剪贴板不可用时静默忽略
    }
  }
  return (
    <div className="mt-2 border-t border-border/50 pt-2">
      <div className="flex items-center justify-between gap-2">
        <Button variant="ghost" size="xs" onClick={() => setOpen((value) => !value)}>
          {open ? <IconChevronDown /> : <IconChevronRight />}
          <span>{t("capabilityCenter.tsPlugins.errorDialog.technicalDetails")}</span>
        </Button>
        {open && (
          <Button variant="ghost" size="xs" onClick={() => void copy()}>
            {copied ? <IconCheck /> : <IconCopy />}
            <span>
              {t(
                copied
                  ? "capabilityCenter.tsPlugins.errorDialog.copied"
                  : "capabilityCenter.tsPlugins.errorDialog.copyDetails",
              )}
            </span>
          </Button>
        )}
      </div>
      {open && (
        <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-2.5 font-mono text-xs leading-5 text-muted-foreground">
          {detail}
        </pre>
      )}
    </div>
  );
}

/** 安装、更新或卸载失败时的清晰错误弹窗：替代易消失且遮挡顶部的长 Toast。 */
interface PluginErrorReport {
  title: string;
  summary?: string;
  items: { name?: string; reason: string; detail?: string }[];
}

function PluginErrorDialog({
  report,
  onClose,
}: {
  report: PluginErrorReport;
  onClose(): void;
}) {
  const { t } = useCoreMessages();
  const combinedDetail = report.items
    .map((item) => (item.detail ? (item.name ? `[${item.name}] ${item.detail}` : item.detail) : null))
    .filter((entry): entry is string => Boolean(entry))
    .join("\n\n");
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <IconAlertCircle className="size-4 shrink-0 text-destructive" />
            <span>{report.title}</span>
          </DialogTitle>
          {report.summary && <DialogDescription>{report.summary}</DialogDescription>}
        </DialogHeader>
        <div className="grid gap-2.5">
          {report.items.length === 1 ? (
            <div className="grid gap-1 text-sm leading-6 text-foreground">
              {report.items[0]!.name && (
                <p className="font-medium">{report.items[0]!.name}</p>
              )}
              <p className="text-muted-foreground">{report.items[0]!.reason}</p>
            </div>
          ) : (
            <ul className="max-h-60 divide-y divide-border/60 overflow-auto rounded-surface-inner border border-border/70 bg-card">
              {report.items.map((item, index) => (
                <li key={`${item.name ?? "item"}:${index}`} className="grid gap-0.5 px-3 py-2.5">
                  {item.name && <p className="text-sm font-medium">{item.name}</p>}
                  <p className="text-xs leading-5 text-muted-foreground">{item.reason}</p>
                </li>
              ))}
            </ul>
          )}
          {combinedDetail && <TechnicalDetails detail={combinedDetail} />}
        </div>
        <DialogFooter>
          <Button onClick={onClose}>{t("common.close")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * 要装的「包名@版本」的来源：是否已装着，以及市场上有没有这个上架着、能装的版本（有则按市场确认，没有就是商店外的插件）。
 * 按包名安装的提交与安装两处共用，判断不会分叉。
 */
function installSource(
  manager: ReturnType<typeof usePluginManagement>,
  name: string,
  exact: string | undefined,
) {
  const { plugins, market } = manager.store.getState();
  return {
    alreadyInstalled: plugins.some((plugin) => plugin.name === name),
    listed: market?.plugins
      .find((plugin) => plugin.package === name)
      ?.versions.find((version) => version.version === exact && version.compatible && !version.withdrawn),
  };
}

/**
 * 插件页的操作：跑一个操作并给出结果提示（失败按错误码翻译）；第一次装某个包前请用户确认信任（插件与应用同权限），已装的
 * 换版本时不再问。安装、更新与卸载失败用清晰对话框承载，避免长诊断铺满顶部提示条。
 */
function usePluginActions() {
  const cap = useCapabilities(),
    manager = usePluginManagement(),
    app = useApplication(),
    { t, n } = useCoreMessages(),
    pluginTitle = usePluginTitle(),
    [confirm, setConfirm] = useState<
      | InstallConfirm
      | { kind: "remove"; plugin: ManagedPlugin; title: string }
      | null
    >(null),
    [errorReport, setErrorReport] = useState<PluginErrorReport | null>(null);
  const notices = app.foundation.notices;
  function showOperationError(title: string, error: unknown, name?: string) {
    setErrorReport({
      title,
      items: [
        {
          name,
          reason: pluginManagerErrorText(error, t),
          detail: pluginManagerErrorDetail(error),
        },
      ],
    });
  }
  async function run(
    done: string,
    action: () => Promise<boolean>,
    failure?: { title: string; name?: string },
  ) {
    if (await action()) {
      notices.showNotice("success", done);
      return true;
    }
    const error = manager.store.getState().error;
    if (error) {
      if (failure) showOperationError(failure.title, error, failure.name);
      else notices.showNotice("error", pluginManagerErrorText(error, t));
    }
    return false;
  }
  /** 安装前确认信任；已装着的直接换版本（产品约束 17）。 */
  function guard(confirm: Omit<InstallConfirm, "kind">) {
    if (installSource(manager, confirm.name, undefined).alreadyInstalled) confirm.run();
    else setConfirm({ kind: "install", ...confirm });
  }
  const actions = {
    installFromMarket(plugin: MarketPlugin, label: string) {
      const version = plugin.versions.find((item) => item.version === plugin.targetVersion);
      const updating = plugin.status === "updateAvailable";
      guard({
        name: plugin.package,
        offMarket: false,
        capabilities: version ? declaredCapabilities(version.contract, version.capabilities) : undefined,
        run: () =>
        void run(
          t(
            updating
              ? "capabilityCenter.tsPlugins.updatedNotice"
              : "settings.pluginManager.done.install",
            { name: label },
          ),
          () => manager.installFromMarket(plugin),
          {
            title: t(
              updating
                ? "capabilityCenter.tsPlugins.errorDialog.updateTitle"
                : "capabilityCenter.tsPlugins.errorDialog.installTitle",
            ),
            name: label,
          },
        ),
      });
    },
    /** 未上架的已安装插件直接更新到源上最新版本（已装插件不重复问信任）。 */
    updateUnlisted(name: string, label: string, version: string) {
      void run(
        t("capabilityCenter.tsPlugins.updatedNotice", { name: label }),
        () => manager.install(`${name}@${version}`),
        {
          title: t("capabilityCenter.tsPlugins.errorDialog.updateTitle"),
          name: label,
        },
      );
    },
    /**
     * 按包名安装（由 {@link InstallSpecDialog} 预检通过后触发首次安装确认，或直接安装）：
     * 要装的「包名@版本」在市场上（这个版本上架着、能装）时照市场的确认；否则是商店外的插件，换成强提示，并复用预检到的发布信息。
     */
    installSpec(spec: string, prechecked?: PublishedPlugin | null, done?: () => void) {
      const name = pluginPackageName(spec);
      if (!name) return;
      const exact = pluginSpecVersion(spec);
      const { listed, alreadyInstalled } = installSource(manager, name, exact);
      const install = () =>
        void run(
          t(
            alreadyInstalled
              ? "capabilityCenter.tsPlugins.updatedNotice"
              : "settings.pluginManager.done.install",
            { name },
          ),
          () => manager.install(spec),
          {
            title: t(
              alreadyInstalled
                ? "capabilityCenter.tsPlugins.errorDialog.updateTitle"
                : "capabilityCenter.tsPlugins.errorDialog.installTitle",
            ),
            name,
          },
        ).then((ok) => {
          if (ok) done?.();
        });
      if (listed || alreadyInstalled) {
        guard({
          name,
          offMarket: false,
          capabilities: listed ? declaredCapabilities(listed.contract, listed.capabilities) : undefined,
          run: install,
        });
        return;
      }
      if (prechecked !== undefined) {
        setConfirm({
          kind: "install",
          name,
          offMarket: true,
          capabilities: prechecked?.version
            ? declaredCapabilities(prechecked.contract, prechecked.capabilities)
            : undefined,
          published: prechecked,
          run: install,
        });
        return;
      }
      setConfirm({ kind: "install", name, offMarket: true, capabilities: undefined, published: undefined, run: install });
      // 确认框先出来，发布信息到了再补上；用户这期间换了别的确认时不写进去
      void manager.inspect(name, exact).then((published) => {
        setConfirm((current) =>
          current?.kind === "install" && current.name === name && current.offMarket
            ? {
                ...current,
                published,
                capabilities: published?.version
                  ? declaredCapabilities(published.contract, published.capabilities)
                  : undefined,
              }
            : current,
        );
      });
    },
    setEnabled(name: string, label: string, enabled: boolean) {
      void run(
        t(
          enabled
            ? "settings.pluginManager.done.enable"
            : "settings.pluginManager.done.disable",
          { name: label },
        ),
        () => manager.setEnabled(name, enabled),
      );
    },
    remove(plugin: ManagedPlugin, title: string) {
      setConfirm({ kind: "remove", plugin, title });
    },
    /**
     * 全部更新：装着的插件换版本，不问信任（同单个更新）。全成功用轻提示报数量；有失败项时用错误弹窗逐条列清原因与技术详情。
     */
    async updateAll() {
      const outcome = await manager.updateAllFromMarket();
      if (!outcome) {
        const error = manager.store.getState().error;
        if (error) {
          showOperationError(
            t("capabilityCenter.tsPlugins.errorDialog.updateAllFailedTitle"),
            error,
          );
        }
        return;
      }
      const { succeeded, failed } = outcome;
      if (!failed.length) {
        notices.showNotice(
          "success",
          t("capabilityCenter.tsPlugins.updatedAllNotice", { count: n(succeeded.length) }, succeeded.length),
        );
        return;
      }
      const { plugins: installedPlugins, market } = manager.store.getState();
      const items = failed.map(({ name, error }) => ({
        name: pluginTitle(
          name,
          installedPlugins.find((plugin) => plugin.name === name),
          market?.plugins.find((plugin) => plugin.package === name),
        ),
        reason: pluginManagerErrorText(error, t),
        detail: pluginManagerErrorDetail(error),
      }));
      setErrorReport({
        title: t(
          succeeded.length
            ? "capabilityCenter.tsPlugins.errorDialog.updateAllTitle"
            : "capabilityCenter.tsPlugins.errorDialog.updateAllFailedTitle",
        ),
        summary: succeeded.length
          ? t("capabilityCenter.tsPlugins.errorDialog.updateAllSummary", {
              succeeded: n(succeeded.length),
              failed: n(failed.length),
            })
          : undefined,
        items,
      });
    },
  };
  /**
   * 卸载完了按结果提示：有目录正被占用、没能删掉时说明可以稍后在「存储空间」里删。在这个插件的详情页卸载的回到插件列表（同能力包、
   * 技能与 MCP），卸载期间已离开详情页的不动。
   */
  async function remove(plugin: ManagedPlugin, title: string, removeData: boolean) {
    const location = cap.store.getState().location;
    const removed = await manager.remove(plugin.name, removeData);
    if (removed) {
      if (location.tab === "plugins" && location.id === plugin.name && cap.store.getState().location === location)
        cap.navigate({ tab: "plugins" });
      // 卸载本身成功了，没删掉的目录只在文案里说明
      notices.showNotice(
        "success",
        t(
          removed.leftBehind
            ? "settings.pluginManager.done.removeLeftBehind"
            : "settings.pluginManager.done.remove",
          { name: title },
        ),
      );
    } else {
      const error = manager.store.getState().error;
      if (error) {
        showOperationError(
          t("capabilityCenter.tsPlugins.errorDialog.removeTitle"),
          error,
          title,
        );
      }
    }
  }
  const dialog = (
    <>
      {confirm?.kind === "remove" ? (
        <RemovePluginDialog
          name={confirm.plugin.name}
          title={confirm.title}
          dataLabel={confirm.plugin.dataLabel}
          onClose={() => setConfirm(null)}
          onConfirm={(removeData) => {
            setConfirm(null);
            void remove(confirm.plugin, confirm.title, removeData);
          }}
        />
      ) : (
        confirm && (
          <InstallPluginDialog
            name={confirm.name}
            offMarket={confirm.offMarket}
            capabilities={confirm.capabilities}
            published={confirm.published}
            onClose={() => setConfirm(null)}
            onConfirm={() => {
              setConfirm(null);
              confirm.run();
            }}
          />
        )
      )}
      {errorReport && (
        <PluginErrorDialog report={errorReport} onClose={() => setErrorReport(null)} />
      )}
    </>
  );
  return { actions, dialog };
}

/** 第一次装某个包之前的确认（{@link InstallPluginDialog}）。 */
interface InstallConfirm {
  kind: "install";
  name: string;
  /** 要装的「包名@版本」不在市场上：换成强提示。 */
  offMarket: boolean;
  /** 要装的版本声明的能力；不知道时为 undefined，确认框不列。 */
  capabilities: readonly string[] | null | undefined;
  /** 商店外的插件在源上的发布信息：还在取时为 undefined，取不到时为 null。 */
  published?: PublishedPlugin | null;
  run(): void;
}

/** 页头的操作：刷新（重取市场目录与插件列表）与「添加 → 按包名安装」。 */
function TsPluginActions({ onInstallSpec }: { onInstallSpec(): void }) {
  const manager = usePluginManagement(),
    { t } = useCoreMessages(),
    state = useStore(manager.store),
    busy = state.marketLoading || state.operation !== null;
  return (
    <div className="flex shrink-0 items-center gap-2">
      <TooltipButton
        label={t("capabilityCenter.tsPlugins.refresh")}
        size="icon"
        disabled={busy}
        onClick={() => {
          void manager.refresh();
          void manager.loadMarket(true);
        }}
      >
        <IconRefresh className={cn(state.marketLoading && "animate-spin")} />
      </TooltipButton>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button disabled={state.operation !== null}>
            {state.operation?.startsWith("install:") && <Spinner />}
            <span>{t("common.add")}</span>
            <IconChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={onInstallSpec}>
            <IconPackage />
            {t("capabilityCenter.tsPlugins.installByName")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * 按包名安装：包名或「包名@版本」，与插件源上的写法一致。
 *
 * 提交前先向源预检包与精确版本是否存在，失败时留在弹窗内就地展示原因与快捷修正，避免直接关窗导致用户输入丢失；
 * 已安装的插件无需二次信任确认，直接在弹窗内完成安装并就地反馈失败。
 */
function InstallSpecDialog({
  onClose,
  onConfirmInstall,
}: {
  onClose(): void;
  onConfirmInstall(spec: string, published: PublishedPlugin | null): void;
}) {
  const manager = usePluginManagement(),
    app = useApplication(),
    { t } = useCoreMessages(),
    [spec, setSpec] = useState(""),
    [phase, setPhase] = useState<"idle" | "checking" | "installing">("idle"),
    [error, setError] = useState<unknown>(null),
    id = useId();
  const trimmed = spec.trim(),
    name = pluginPackageName(trimmed),
    invalid = trimmed !== "" && !name,
    busy = phase !== "idle";
  const suggestedSpec =
    error instanceof PluginManagerError &&
    error.code === "versionNotFound" &&
    error.latest &&
    name
      ? `${name}@${error.latest}`
      : null;
  const technicalDetail = error ? pluginManagerErrorDetail(error) : undefined;

  async function submit() {
    if (!name || busy) return;
    setError(null);
    const exact = pluginSpecVersion(trimmed);
    const { listed, alreadyInstalled } = installSource(manager, name, exact);

    // 未命中已上架兼容版本时先向源预检：包 404 或精确版本不存在直接就地拦截，不必跑一遍 pnpm
    let published: PublishedPlugin | null = null;
    if (!listed) {
      setPhase("checking");
      try {
        published = await manager.inspectStrict(name, exact);
        if (exact && !published.version) {
          setError(
            new PluginManagerError("versionNotFound", `${name}@${exact}`, [], {
              latest: published.latestVersion ?? undefined,
            }),
          );
          setPhase("idle");
          return;
        }
      } catch (inspectError) {
        if (
          inspectError instanceof PluginManagerError &&
          (inspectError.code === "packageNotFound" ||
            inspectError.code === "registryAuthRequired" ||
            inspectError.code === "registryUnreachable")
        ) {
          setError(inspectError);
          setPhase("idle");
          return;
        }
        // 非致命预检错误（如元数据过大）不阻断安装，published 保持 null，交由 pnpm 正式路径处理
      }
    }

    // 已装插件直接在此换版本：失败留在弹窗里就地改版本号重试，成功弹提示并关窗
    if (alreadyInstalled) {
      setPhase("installing");
      const ok = await manager.install(trimmed);
      if (ok) {
        app.foundation.notices.showNotice(
          "success",
          t("capabilityCenter.tsPlugins.updatedNotice", { name }),
        );
        onClose();
        return;
      }
      setError(manager.store.getState().error ?? new Error("install failed"));
      setPhase("idle");
      return;
    }

    // 首次安装进入信任确认弹窗，并复用刚刚预检到的发布信息
    setPhase("idle");
    onClose();
    onConfirmInstall(trimmed, published);
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("settings.pluginManager.install.title")}</DialogTitle>
          <DialogDescription>
            {t("settings.pluginManager.install.description")}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-2.5"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Input
            id={id}
            value={spec}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            aria-label={t("settings.pluginManager.install.title")}
            aria-invalid={invalid || !!error}
            placeholder={t("settings.pluginManager.install.placeholder")}
            onChange={(event) => {
              setSpec(event.target.value);
              if (error) setError(null);
            }}
          />
          {invalid && (
            <p role="alert" className="text-xs text-destructive">
              {t("settings.pluginManager.install.invalidSpec")}
            </p>
          )}
          {error !== null && (
            <Notice tone="danger" title={pluginManagerErrorText(error, t)}>
              {suggestedSpec && (
                <Button
                  variant="outline"
                  className="mt-2"
                  onClick={() => {
                    setSpec(suggestedSpec);
                    setError(null);
                  }}
                >
                  {t("settings.pluginManager.install.useLatestAction", {
                    spec: suggestedSpec,
                  })}
                </Button>
              )}
              {technicalDetail && <TechnicalDetails detail={technicalDetail} />}
            </Notice>
          )}
          <DialogFooter className="mt-1">
            <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" disabled={!name || busy}>
              {busy && <Spinner />}
              {phase === "checking"
                ? t("settings.pluginManager.install.checking")
                : phase === "installing"
                  ? t("settings.pluginManager.install.installing")
                  : t("settings.pluginManager.install.action")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** 安装、更新进行中的按钮：不可点，转圈；与 {@link UpdateButton} 同尺寸，状态切换时不跳。 */
function PendingButton({ children }: { children: ReactNode }) {
  return (
    <Button variant="secondary" size="sm" disabled>
      <Spinner />
      {children}
    </Button>
  );
}

/** 「更新」按钮：列表、详情、全部更新共用。 */
function UpdateButton({
  disabled,
  onClick,
  children,
}: {
  disabled: boolean;
  onClick(): void;
  children: ReactNode;
}) {
  return (
    <Button variant="secondary" size="sm" disabled={disabled} onClick={onClick}>
      <IconCircleArrowUp />
      <span>{children}</span>
    </Button>
  );
}

/**
 * 市场条目的状态按钮：安装、已安装、更新、需更新应用；有操作进行时安装与更新不可点。`updating` 是它在「全部更新」的
 * 这一批里：整批结束前一直显示更新中。
 */
function MarketButton({
  plugin,
  busy,
  installing,
  updating,
  onInstall,
}: {
  plugin: MarketPlugin;
  busy: boolean;
  installing: boolean;
  updating: boolean;
  onInstall(): void;
}) {
  const { t } = useCoreMessages();
  if (updating) return <PendingButton>{t("capabilityCenter.tsPlugins.updating")}</PendingButton>;
  if (installing) return <PendingButton>{t("capabilityCenter.tsPlugins.installing")}</PendingButton>;
  if (plugin.status === "updateAvailable")
    return (
      <UpdateButton disabled={busy} onClick={onInstall}>
        {t("capabilityCenter.tsPlugins.update")}
      </UpdateButton>
    );
  if (plugin.status === "installed")
    return (
      <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground">
        <IconCheck className="size-3.5 text-success" />
        {t("capabilityCenter.tsPlugins.installed")}
      </span>
    );
  if (plugin.status === "incompatible")
    return (
      <Badge>{t("capabilityCenter.tsPlugins.incompatible")}</Badge>
    );
  return (
    <Button variant="outline" size="sm" disabled={busy} onClick={onInstall}>
      {t("capabilityCenter.tsPlugins.install")}
    </Button>
  );
}

/** 「插件」Tab 的列表：装着的插件在上，市场在下；搜索同时过滤两者。 */
export function TsPluginCenter({
  query,
  onQuery,
}: {
  query: string;
  onQuery(value: string): void;
}) {
  const cap = useCapabilities(),
    manager = usePluginManagement(),
    state = useStore(manager.store),
    { t, n, locale } = useCoreMessages(),
    localized = useLocalized(),
    pluginTitle = usePluginTitle(),
    { actions, dialog } = usePluginActions(),
    [installing, setInstalling] = useState(false);
  useEffect(() => {
    void manager.refresh();
    void manager.loadMarket();
  }, [manager]);
  const keyword = query.trim().toLowerCase(),
    market = state.market,
    busy = state.operation !== null,
    updatingAll = state.operation === "updateAll",
    // 不看搜索词：数字与按下后实际更新的是同一批
    updatable = updatablePlugins(state.plugins, market),
    entry = (name: string) => market?.plugins.find((plugin) => plugin.package === name);
  const matches = (values: (string | null | undefined)[]) =>
    !keyword || values.join(" ").toLowerCase().includes(keyword);
  const installed = state.plugins.filter((plugin) => {
    const listing = entry(plugin.name);
    return matches([
      plugin.name,
      localizedText(plugin.title, locale()),
      localizedText(plugin.description, locale()),
      listing && localized(listing.name),
      listing && localized(listing.summary),
    ]);
  });
  const listings = (market?.plugins ?? []).filter((plugin) =>
    matches([
      plugin.package,
      localized(plugin.name),
      localized(plugin.summary),
      plugin.author,
      ...plugin.tags,
    ]),
  );
  // 精选在前（排序小的在前），其余按服务端声明的分类顺序分组，没有分类或分类不认识的归入「其他」；每个插件只出现一次，
  // 精选过的不再进分类组
  const groups: { id: string; name: string; items: MarketPlugin[] }[] = [];
  const featured = listings
    .filter((plugin) => plugin.featured !== null)
    .sort((left, right) => (left.featured ?? 0) - (right.featured ?? 0));
  if (featured.length && !keyword)
    groups.push({
      id: "featured",
      name: t("capabilityCenter.tsPlugins.featured"),
      items: featured,
    });
  if (keyword)
    groups.push({
      id: "results",
      name: t("capabilityCenter.tsPlugins.searchResults"),
      items: listings,
    });
  else {
    const known = new Set(market?.categories.map((category) => category.id));
    const rest = listings.filter((plugin) => plugin.featured === null);
    for (const category of market?.categories ?? []) {
      const items = rest.filter((plugin) => plugin.category === category.id);
      if (items.length)
        groups.push({ id: category.id, name: localized(category.name), items });
    }
    const other = rest.filter(
      (plugin) => !plugin.category || !known.has(plugin.category),
    );
    if (other.length)
      groups.push({
        id: "other",
        name: t("capabilityCenter.tsPlugins.otherCategory"),
        items: other,
      });
  }
  const open = (name: string) => cap.navigate({ tab: "plugins", id: name });
  return (
    <>
      <PageHeading
        title={t("capabilityCenter.tsPlugins.title")}
        description={t("capabilityCenter.tsPlugins.description")}
        actions={<TsPluginActions onInstallSpec={() => setInstalling(true)} />}
      />
      <CapabilitySearch
        className="mt-6"
        value={query}
        placeholder={t("capabilityCenter.tsPlugins.search")}
        onChange={onQuery}
      />
      <section className="mt-6">
        {/* 留出按钮的高度：按钮出现、消失时列表不跳 */}
        <SectionTitle
          className="min-h-7"
          title={t("capabilityCenter.tsPlugins.installedSection")}
          count={installed.length}
          action={
            updatingAll ? (
              <PendingButton>{t("capabilityCenter.tsPlugins.updatingAll")}</PendingButton>
            ) : (
              !!updatable.length && (
                <UpdateButton disabled={busy} onClick={() => void actions.updateAll()}>
                  {t("capabilityCenter.tsPlugins.updateAll", { count: n(updatable.length) })}
                </UpdateButton>
              )
            )
          }
        />
        {!state.loaded ? (
          <p role="status" className="mt-3 text-xs text-muted-foreground">
            {t("settings.pluginManager.loading")}
          </p>
        ) : state.listError && !state.plugins.length ? (
          <div className="mt-3 flex items-center gap-3">
            <p role="alert" className="text-xs text-destructive">
              {t("settings.pluginManager.listFailed")}
            </p>
            <Button variant="outline" size="sm" onClick={() => void manager.refresh()}>
              {t("settings.pluginManager.retry")}
            </Button>
          </div>
        ) : installed.length ? (
          <div className="settings-card mt-2.5">
            {installed.map((plugin) => {
              const listing = entry(plugin.name),
                title = pluginTitle(plugin.name, plugin, listing),
                description = managedDescription(plugin, t, locale()),
                attention = !!(plugin.problem || plugin.contractIssue);
              return (
                <CapabilityHoverCard
                  key={plugin.name}
                  title={title}
                  badge={plugin.version ? <VersionLabel version={plugin.version} /> : undefined}
                  description={description}
                  descriptionTone={attention ? "destructive" : "muted"}
                  meta={[
                    plugin.name,
                    listing?.author,
                    listing?.origin
                      ? t(`capabilityCenter.tsPlugins.origin.${listing.origin}`)
                      : undefined,
                  ]}
                >
                  <div
                    {...linkProps(
                      t("capabilityCenter.tsPlugins.viewDetails", { name: title }),
                      () => open(plugin.name),
                    )}
                    className="cap-row focus-ring"
                  >
                    <Glyph
                      plugin={{ name: plugin.name, icon: listing?.icon ?? undefined }}
                      className={cn("size-9 rounded-lg", !plugin.enabled && "opacity-50")}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 flex-wrap items-baseline gap-2">
                        <span className="cap-row-title truncate">{title}</span>
                        {plugin.version && <VersionLabel version={plugin.version} />}
                        {listing?.installedWithdrawn && (
                          <Badge tone="warning">{t("capabilityCenter.tsPlugins.withdrawn")}</Badge>
                        )}
                        {plugin.dev && <Badge tone="info">{t("capabilityCenter.tsPlugins.developing")}</Badge>}
                        {!listing && market && !plugin.dev && (
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {t("capabilityCenter.tsPlugins.notListed")}
                          </span>
                        )}
                      </div>
                      {description && (
                        <div
                          className={cn(
                            "mt-0.5 line-clamp-2 text-xs leading-5",
                            attention ? "text-destructive" : "text-muted-foreground",
                          )}
                        >
                          {description}
                        </div>
                      )}
                    </div>
                    <Stop>
                      <div className="flex shrink-0 items-center gap-2.5">
                        {listing?.status === "updateAvailable" && (
                          <MarketButton
                            plugin={listing}
                            busy={busy}
                            installing={state.operation === `install:${plugin.name}`}
                            updating={state.updatingPackages.has(plugin.name)}
                            onInstall={() => actions.installFromMarket(listing, title)}
                          />
                        )}
                        {/* 开发中的插件没有开关，不要了就卸载 */}
                        {!plugin.dev && (
                          <Switch
                            checked={plugin.enabled}
                            disabled={busy}
                            aria-label={t("settings.pluginManager.toggleLabel", { name: title })}
                            onCheckedChange={(enabled) =>
                              actions.setEnabled(plugin.name, title, enabled)
                            }
                          />
                        )}
                      </div>
                    </Stop>
                  </div>
                </CapabilityHoverCard>
              );
            })}
          </div>
        ) : (
          <div className="cap-empty-box mt-2.5 p-6 text-center text-xs text-muted-foreground">
            {keyword
              ? t("capabilityCenter.tsPlugins.noInstalledMatches")
              : t("settings.pluginManager.empty")}
          </div>
        )}
      </section>
      <section className="mt-7 space-y-6">
        {!!state.marketError && (
          <Notice
            tone="danger"
            title={t("capabilityCenter.tsPlugins.marketError")}
            action={
              <Button variant="outline" size="sm" onClick={() => void manager.loadMarket(true)}>
                {t("common.retry")}
              </Button>
            }
          >
            {pluginManagerErrorText(state.marketError, t)}
          </Notice>
        )}
        {!market && state.marketLoading ? (
          <p role="status" className="text-xs text-muted-foreground">
            {t("capabilityCenter.tsPlugins.marketLoading")}
          </p>
        ) : market && !market.plugins.length ? (
          <div className="cap-empty-box p-10 text-center text-xs text-muted-foreground">
            <IconBox className="mx-auto size-7 text-muted-foreground" />
            <div className="mt-2 font-medium">{t("capabilityCenter.tsPlugins.marketEmpty")}</div>
          </div>
        ) : keyword && market && !listings.length ? (
          <div className="cap-empty-box p-10 text-center text-xs text-muted-foreground">
            <div className="font-medium">{t("capabilityCenter.tsPlugins.noMatches")}</div>
          </div>
        ) : (
          groups.map((group) => (
            <div key={group.id}>
              <SectionTitle className="mb-2.5" title={group.name} count={group.items.length} />
              <div className="cap-grid">
                {group.items.map((plugin) => {
                  const name = localized(plugin.name);
                  return (
                    <CapabilityHoverCard
                      key={`${group.id}:${plugin.package}`}
                      title={name}
                      badge={
                        plugin.origin ? (
                          <OriginMark origin={plugin.origin} inlineCommunity />
                        ) : undefined
                      }
                      description={localized(plugin.summary)}
                      meta={[
                        plugin.author,
                        plugin.package,
                        plugin.targetVersion
                          ? t("settings.pluginManager.version", { version: plugin.targetVersion })
                          : undefined,
                      ]}
                    >
                      <div
                        {...linkProps(
                          t("capabilityCenter.tsPlugins.viewDetails", { name }),
                          () => open(plugin.package),
                        )}
                        className="cap-grid-cell focus-ring group"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-3">
                          <Glyph
                            plugin={{ name: plugin.package, icon: plugin.icon ?? undefined }}
                            className="size-10 shrink-0 rounded-xl"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="cap-row-title truncate">{name}</span>
                              {plugin.internalOnly && <InternalUserMark />}
                              {plugin.origin && (
                                <OriginMark origin={plugin.origin} inlineCommunity />
                              )}
                            </div>
                            <p className="mt-0.5 truncate text-xs text-muted-foreground">
                              {localized(plugin.summary)}
                            </p>
                          </div>
                        </div>
                        <Stop>
                          <MarketButton
                            plugin={plugin}
                            busy={busy}
                            installing={state.operation === `install:${plugin.package}`}
                            updating={state.updatingPackages.has(plugin.package)}
                            onInstall={() => actions.installFromMarket(plugin, name)}
                          />
                        </Stop>
                      </div>
                    </CapabilityHoverCard>
                  );
                })}
              </div>
            </div>
          ))
        )}
      </section>
      {installing && (
        <InstallSpecDialog
          onClose={() => setInstalling(false)}
          onConfirmInstall={(spec, published) => {
            actions.installSpec(spec, published);
          }}
        />
      )}
      {dialog}
    </>
  );
}

/** 详情页「占用空间」：总数，有用户数据时补一句其中的数据有多少（照插件的 `meta.data` 说它是什么）。 */
function StorageSummary({
  storage,
  dataLabel,
}: {
  storage: PluginStorage | undefined;
  dataLabel: ManagedPlugin["dataLabel"];
}) {
  const { t, locale } = useCoreMessages();
  if (storage === undefined)
    return (
      <span className="text-muted-foreground">
        {t("capabilityCenter.tsPlugins.storageMeasuring")}
      </span>
    );
  const size = (bytes: number) => formatLocalStorageSize(bytes, locale());
  const data =
    localizedText(dataLabel, locale()) ||
    t("settings.pluginManager.confirmRemove.dataDefault");
  return (
    <span className="tabular-nums">
      {size(storage.cacheBytes + storage.dataBytes)}
      {storage.dataBytes > 0 && (
        <span className="text-muted-foreground">
          {" · "}
          {t("capabilityCenter.tsPlugins.storageIncludes", { data, size: size(storage.dataBytes) })}
        </span>
      )}
    </span>
  );
}

/** 版本号的统一写法：列表、悬浮卡与详情页标题共用。 */
function VersionLabel({ version }: { version: string }) {
  const { t } = useCoreMessages();
  return (
    <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
      {t("settings.pluginManager.version", { version })}
    </span>
  );
}

/**
 * 市场管理员标注的来源：卡片上名称旁与详情页头部各一处，和管理员写的普通标签分开。
 * 「官方」用带认证图标的信息色徽标醒目标识；卡片上的「社区」保持克制灰字，避免喧宾夺主。
 */
function OriginMark({
  origin,
  inlineCommunity = false,
}: {
  origin: MarketOrigin;
  inlineCommunity?: boolean;
}) {
  const { t } = useCoreMessages();
  const label = t(`capabilityCenter.tsPlugins.origin.${origin}`);
  if (origin === "official")
    return (
      <Badge tone="info">
        <IconRosetteDiscountCheckFilled aria-hidden="true" />
        <span>{label}</span>
      </Badge>
    );
  if (inlineCommunity)
    return <span className="shrink-0 text-xs text-muted-foreground">{label}</span>;
  return <Badge>{label}</Badge>;
}

/** 详情页里能点开的地址：系统浏览器打开，同主页与仓库。 */
function ExternalAddress({ url }: { url: string }) {
  const cap = useCapabilities();
  return (
    <button
      type="button"
      className="cap-inline-link inline-flex max-w-full items-center gap-1 text-primary hover:underline"
      title={url}
      onClick={() => void cap.services.openExternal(url)}
    >
      <span className="truncate">{url}</span>
      <IconExternalLink className="size-3.5 shrink-0" />
    </button>
  );
}

/** 详情页里的一项信息：纳入统一 2 列纯白发丝线网格卡，标签在左、值在右。 */
function Info({
  label,
  mono = false,
  title,
  children,
}: {
  label: string;
  mono?: boolean;
  title?: string;
  children: ReactNode;
}) {
  return (
    <div className="cap-meta-cell">
      <dt className="cap-meta-label">{label}</dt>
      <dd className={cn("cap-meta-value", mono && "font-mono text-xs")} title={title}>
        {children}
      </dd>
    </div>
  );
}

/** 一个插件的详情：装着的、市场上的，或两者都是。 */
export function TsPluginDetail({ name }: { name: string }) {
  const cap = useCapabilities(),
    shell = useShell(),
    manager = usePluginManagement(),
    state = useStore(manager.store),
    { t, locale } = useCoreMessages(),
    localized = useLocalized(),
    pluginTitle = usePluginTitle(),
    { actions, dialog } = usePluginActions();
  useEffect(() => {
    // 列表随进页重读（同「插件」Tab）；直接进详情（如从别处跳过来）时市场还没读过，读一次
    void manager.refresh();
    if (!manager.store.getState().market) void manager.loadMarket();
  }, [manager]);
  const plugin = state.plugins.find((item) => item.name === name),
    listing = state.market?.plugins.find((item) => item.package === name),
    busy = state.operation !== null,
    removing = state.operation === `remove:${name}`,
    storage = usePluginStorage(name, !!plugin, plugin?.version),
    // 未上架的已安装插件：静默向当前源查一次最新版本，供详情页展示与一键更新；取不到时为 null
    checkLatest = Boolean(plugin && !plugin.dev && !listing && state.market),
    latest = useFetched(checkLatest ? () => manager.inspect(name) : null, [
      manager,
      name,
      checkLatest,
      plugin?.version,
    ]),
    unlistedLatest = latest && "value" in latest ? (latest.value?.latestVersion ?? null) : null,
    [readmeAttempt, setReadmeAttempt] = useState(0),
    // README：市场第一次读取期间先不读，否则会先显示本机的再换成市场的；之后装着的版本、要显示的市场版本、市场读到与否变了重读
    readme = useFetched(
      !state.market && state.marketLoading ? null : () => manager.readme(name),
      [
        manager,
        name,
        plugin?.version,
        readmeVersion(listing, plugin?.version),
        !!state.market,
        state.marketLoading,
        readmeAttempt,
      ],
    ),
    // 展开了全部版本的插件：换到别的插件的详情时不沿用
    [expandedVersions, setExpandedVersions] = useState<string | null>(null),
    versionsId = useId(),
    application = useApplication();
  if (!plugin && !listing)
    return state.loaded && !state.marketLoading ? (
      <div className="pt-12">
        <Placeholder icon={IconBox}>
          <span>{t("capabilityCenter.tsPlugins.notFound")}</span>
          <Button variant="ghost" size="sm" onClick={() => cap.navigate({ tab: "plugins" })}>
            {t("capabilityCenter.tsPlugins.backToList")}
          </Button>
        </Placeholder>
      </div>
    ) : (
      <div className="pt-12 text-sm text-muted-foreground">
        <Spinner size="md" className="mr-2 inline" />
        {t("settings.pluginManager.loading")}
      </div>
    );
  const title = pluginTitle(name, plugin, listing);
  const description = plugin
    ? managedDescription(plugin, t, locale())
    : "";
  const summary = listing ? localized(listing.summary) : "";
  const current =
    listing?.versions.find((version) => version.version === listing.targetVersion) ??
    listing?.versions[0];
  // 社区插件列出管理员填的原版仓库与 Fork 仓库，不再列 package.json 里的仓库（一般就是其中之一，三行并列容易看混）
  const community = listing?.origin === "community";
  const repository = !community && listing?.repository ? repositoryWebUrl(listing.repository) : null;
  const allVersions = expandedVersions === name;
  const versions = listing ? (allVersions ? listing.versions : listing.versions.slice(0, VERSION_LIMIT)) : [];
  // README 里的链接：mailto 交给系统的邮件程序，网页走应用的外链确认（同对话里的链接，VS Code 也先确认再打开外部网站）。
  const openReadmeLink = (href: string) => {
    if (/^mailto:/i.test(href)) void cap.services.openExternal(href);
    else void application.content.requestLink(href);
  };
  const halves = current
    ? [
        current.client && t("capabilityCenter.tsPlugins.hasClient"),
        current.host && t("capabilityCenter.tsPlugins.hasHost"),
      ].filter(Boolean)
    : [];
  const unlistedHasUpdate = Boolean(
    plugin && !listing && plugin.version && unlistedLatest && isNewerVersion(unlistedLatest, plugin.version),
  );
  return (
    <>
      <CapabilityDetailHeader
        backLabel={t("capabilityCenter.backToPlugins")}
        onBack={() => shell.backFromCapabilityDetail({ tab: "plugins" })}
        title={title}
        description={summary || description || t("capabilityCenter.tsPlugins.noDescription")}
        leading={
          <Glyph
            plugin={{ name, icon: listing?.icon ?? undefined }}
            className="size-12 rounded-2xl"
          />
        }
        titleSuffix={
          (plugin?.version || listing?.targetVersion || listing?.origin || listing?.internalOnly) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {(plugin?.version || listing?.targetVersion) && (
                <VersionLabel version={(plugin?.version ?? listing?.targetVersion)!} />
              )}
              {listing?.origin && <OriginMark origin={listing.origin} />}
              {listing?.internalOnly && <InternalUserMark />}
            </div>
          )
        }
        metadata={
          (!!halves.length || !!listing?.tags.length) && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              {halves.length > 0 && <span>{halves.join(" · ")}</span>}
              {halves.length > 0 && !!listing?.tags.length && (
                <span aria-hidden="true">·</span>
              )}
              {listing?.tags.map((tag) => (
                <span key={tag}>#{tag}</span>
              ))}
            </div>
          )
        }
        actions={
          <div className="flex max-w-full flex-wrap items-center gap-2.5">
            {plugin && <PluginPages name={name} title={title} />}
            {listing && (!plugin || listing.status === "updateAvailable") && (
              <MarketButton
                plugin={listing}
                busy={busy}
                installing={state.operation === `install:${name}`}
                updating={state.updatingPackages.has(name)}
                onInstall={() => actions.installFromMarket(listing, title)}
              />
            )}
            {unlistedHasUpdate && unlistedLatest && (
              state.operation === `install:${name}` ? (
                <PendingButton>{t("capabilityCenter.tsPlugins.updating")}</PendingButton>
              ) : (
                <UpdateButton
                  disabled={busy}
                  onClick={() => actions.updateUnlisted(name, title, unlistedLatest)}
                >
                  {t("capabilityCenter.tsPlugins.updateToVersion", { version: unlistedLatest })}
                </UpdateButton>
              )
            )}
            {plugin && (
              <>
                {!plugin.dev && <EnabledSwitch
                  label={t(
                    plugin.enabled
                      ? "capabilityCenter.enabled"
                      : "capabilityCenter.disabled",
                  )}
                  checked={plugin.enabled}
                  disabled={busy}
                  aria-label={t("settings.pluginManager.toggleLabel", { name: title })}
                  onCheckedChange={(enabled) => actions.setEnabled(name, title, enabled)}
                />}
                <RemoveButton
                  label={t("settings.pluginManager.remove")}
                  busy={removing}
                  onClick={() => actions.remove(plugin, title)}
                />
              </>
            )}
          </div>
        }
      />
      {plugin && (plugin.problem || plugin.contractIssue) && description && (
        <Notice tone="danger" title={description} className="mt-5" />
      )}
      {community && (
        <Notice tone="warning" title={t("capabilityCenter.tsPlugins.origin.disclaimer")} className="mt-5" />
      )}
      {listing?.installedWithdrawn && (
        <Notice
          tone="warning"
          title={t("capabilityCenter.tsPlugins.installedWithdrawn", {
            version: listing.installedVersion ?? "",
          })}
          className="mt-5"
        />
      )}
      <section className="mt-7">
        <dl className="cap-meta-grid">
          <Info label={t("capabilityCenter.tsPlugins.package")} mono title={name}>
            {name}
          </Info>
          {plugin?.version && (
            <Info label={t("capabilityCenter.tsPlugins.installedVersion")} mono>
              {plugin.version}
            </Info>
          )}
          {listing && (
            <Info label={t("capabilityCenter.tsPlugins.latestVersion")} mono>
              {listing.targetVersion ?? t("capabilityCenter.tsPlugins.incompatible")}
              {!!listing.versions.length && (
                <button
                  type="button"
                  className="cap-inline-link ml-2.5 font-sans text-primary hover:underline"
                  onClick={() => document.getElementById(versionsId)?.scrollIntoView({ block: "start" })}
                >
                  {t("capabilityCenter.tsPlugins.versionHistory")}
                </button>
              )}
            </Info>
          )}
          {listing?.author && (
            <Info label={t("capabilityCenter.tsPlugins.developer")} title={listing.author}>
              {listing.author}
            </Info>
          )}
          {listing?.homepage && (
            <Info label={t("capabilityCenter.tsPlugins.homepage")}>
              <ExternalAddress url={listing.homepage} />
            </Info>
          )}
          {repository && (
            <Info label={t("capabilityCenter.tsPlugins.repository")}>
              <ExternalAddress url={repository} />
            </Info>
          )}
          {community && listing.upstreamRepository && (
            <Info label={t("capabilityCenter.tsPlugins.origin.upstreamRepository")}>
              <ExternalAddress url={listing.upstreamRepository} />
            </Info>
          )}
          {community && listing.forkRepository && (
            <Info label={t("capabilityCenter.tsPlugins.origin.forkRepository")}>
              <ExternalAddress url={listing.forkRepository} />
            </Info>
          )}
          {plugin && !listing && state.market && (
            <Info label={t("capabilityCenter.tsPlugins.market")}>
              {t("capabilityCenter.tsPlugins.notListed")}
            </Info>
          )}
          {plugin && !listing && unlistedLatest && (
            <Info label={t("capabilityCenter.tsPlugins.registryLatestVersion")} mono>
              <span className="tabular-nums">{unlistedLatest}</span>
            </Info>
          )}
          {plugin && storage !== null && (
            <Info label={t("capabilityCenter.tsPlugins.storage")}>
              <StorageSummary storage={storage} dataLabel={plugin.dataLabel} />
            </Info>
          )}
        </dl>
      </section>
      {(plugin || current) && (
        <section className="mt-7">
          <SectionTitle title={t("capabilityCenter.tsPlugins.capabilities.title")} />
          <div className="mt-3">
            {/* 装着的看装着的版本（宿主给出），没装的看要装的版本（市场的快照） */}
            <CapabilityList
              capabilities={
                plugin ? plugin.capabilities : declaredCapabilities(current!.contract, current!.capabilities)
              }
              plugin={plugin?.name}
            />
          </div>
        </section>
      )}
      <section className="mt-7">
        <SectionTitle title={t("capabilityCenter.tsPlugins.details")} />
        <div className="mt-3">
          {readme === undefined ? (
            <p role="status" className="text-xs text-muted-foreground">
              {t("capabilityCenter.tsPlugins.readmeLoading")}
            </p>
          ) : "error" in readme ? (
            <Notice
              tone="danger"
              title={t("capabilityCenter.tsPlugins.readmeError")}
              action={
                <Button variant="outline" size="sm" onClick={() => setReadmeAttempt((count) => count + 1)}>
                  {t("common.retry")}
                </Button>
              }
            >
              {pluginManagerErrorText(readme.error, t)}
            </Notice>
          ) : readme.value === null ? (
            <p className="text-xs text-muted-foreground">
              {t("capabilityCenter.tsPlugins.noReadme")}
            </p>
          ) : (
            <div className="cap-doc-card">
              <ReadmeView source={readme.value} onOpenLink={openReadmeLink} />
            </div>
          )}
        </div>
      </section>
      {listing && (
        <section id={versionsId} className="mt-7 scroll-mt-24">
          <SectionTitle
            title={t("capabilityCenter.tsPlugins.versions")}
            count={listing.versions.length}
          />
          <div className="settings-card mt-3">
            {versions.map((version) => {
              const notes = version.releaseNotes ? localized(version.releaseNotes) : "";
              return (
                <div key={version.version} className="px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="cap-row-title tabular-nums">{version.version}</span>
                    {version.publishedAt && (
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {new Date(version.publishedAt).toLocaleDateString(locale())}
                      </span>
                    )}
                    {version.version === listing.installedVersion && (
                      <Badge tone="success">{t("capabilityCenter.tsPlugins.current")}</Badge>
                    )}
                    {version.withdrawn ? (
                      <Badge tone="warning">{t("capabilityCenter.tsPlugins.withdrawn")}</Badge>
                    ) : (
                      !version.compatible && <Badge>{t("capabilityCenter.tsPlugins.incompatible")}</Badge>
                    )}
                  </div>
                  {notes && (
                    <p className="mt-1 whitespace-pre-line text-xs leading-5 text-muted-foreground">
                      {notes}
                    </p>
                  )}
                </div>
              );
            })}
            {listing.versions.length > VERSION_LIMIT && !allVersions && (
              <button
                type="button"
                className="cap-version-more focus-ring"
                onClick={() => setExpandedVersions(name)}
              >
                {t("capabilityCenter.tsPlugins.showAllVersions", { count: listing.versions.length })}
              </button>
            )}
          </div>
        </section>
      )}
      {dialog}
      <ContentDialog />
    </>
  );
}

/** 顶栏路径里的插件名：装着的用包里的名称，市场上的用市场的名称，都没有时用包名。 */
export function TsPluginTitle({ name }: { name: string }) {
  const manager = usePluginManagement(),
    pluginTitle = usePluginTitle(),
    state = useStore(manager.store);
  const plugin = state.plugins.find((item) => item.name === name),
    listing = state.market?.plugins.find((item) => item.package === name);
  return <span className="truncate text-foreground">{pluginTitle(name, plugin, listing)}</span>;
}
