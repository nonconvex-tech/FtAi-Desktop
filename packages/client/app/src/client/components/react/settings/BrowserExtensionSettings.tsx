import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useStore } from "zustand";
import { IconCopy, IconCheck, IconLoader2, IconRefresh } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useShell } from "@/composables/react/useShell";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useFeatureAvailability } from "@/composables/react/useFeatureAvailability";
import { BROWSER_EXTENSION_PACKAGE, createChromeSettings } from "@/stores/react/browser-settings";
import { computerUseListed } from "@/stores/react/settings-pages";
import {
  getExternalBrowserSettingsUi,
  extensionBuildCommand,
  installGuideDirectory,
  type ExternalBrowserSettingsUi,
} from "@/lib/browser/external/settings-ui";
import type { ExternalBrowserStatus } from "@shared/browser/external/protocol";
import { SettingsPage } from "./SettingsPage";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";
import { Button } from "../ui/Button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/Dialog";
import { InternalUserMark } from "./AccountSettings";

export type ChromeSettings = ReturnType<typeof createChromeSettings>;

/**
 * 页面给 Chrome 分组的读取器。主页那一行与「管理」详情共用一份：进出详情不重新订阅、不重新探测应用商店，也不闪未就绪态。
 * 电脑操控页的内容有一部分由一方插件自己画（经内部 SDK 画分组），读取器由核心的页面建好经这里交下去，插件不碰它。
 */
const ChromeSettingsContext = createContext<ChromeSettings | null>(null);
export const ChromeSettingsProvider = ChromeSettingsContext.Provider;

/**
 * 建这一页的 Chrome 读取器：页面挂上时建，撤下时随之退订扩展状态、丢弃在途的应用商店探测。
 * 管理端开关（能力键 `@ftai/browser-extension`）关着、`active` 为 false（这一页不放 Chrome）或应用没有浏览器设置时不建，
 * Chrome 部分不显示；运行中打开、关掉时当场建出或撤掉。
 */
export function useChromeSettings(active = true): ChromeSettings | null {
  const services = useApplication().browserSettings?.services,
    enabled = useFeatureAvailability().available(BROWSER_EXTENSION_PACKAGE) && active,
    [model, setModel] = useState<ChromeSettings | null>(null);
  useEffect(() => {
    if (!enabled || !services) {
      setModel(null);
      return;
    }
    const value = createChromeSettings(services);
    setModel(value);
    void value.start();
    return () => value.dispose();
  }, [services, enabled]);
  return model;
}

const NO_STORE = () => () => {};

/**
 * Chrome 分组放不放在浏览器页：有电脑操控页时放在电脑操控页最下面（与核心侧栏表同一判断，见 `computerUseListed`），
 * 没有时（macOS 14 以下、其他系统、应用没有插件管理）留在浏览器页。插件列表还没读到时两边都先不放，免得读到后从浏览器页跳走。
 */
export function useChromeOnBrowserPage(): boolean {
  const app = useApplication(),
    manager = app.pluginManagement;
  return useSyncExternalStore(
    manager?.store.subscribe ?? NO_STORE,
    () => !manager || (manager.store.getState().loaded && !computerUseListed(app)),
  );
}

function ConnectionLabel({ status }: { status: ExternalBrowserStatus }) {
  const { t } = useCoreMessages(),
    connection =
      status.state === "connected"
        ? "connected"
        : status.state === "version_mismatch"
          ? "mismatch"
          : "disconnected";
  return (
    <span
      className={
        "text-xs " +
        (status.state === "connected"
          ? "text-success"
          : "text-muted-foreground")
      }
    >
      {t("settings.browserExtension." + connection)}
    </span>
  );
}

function InstallationLabel({
  installation,
  className,
}: {
  installation: "installed" | "missing";
  className: string;
}) {
  const { t } = useCoreMessages();
  return (
    <span className={className}>
      {t(
        "settings.browserExtension." +
          (installation === "installed"
            ? "extensionInstalled"
            : "extensionMissing"),
      )}
    </span>
  );
}

/** 行右侧的状态文字（与按钮并排，参考 ChatGPT「Computer use」页）；已连接用成功色，其余弱化。 */
function StatusText({ children, success = false }: { children: ReactNode; success?: boolean }) {
  return (
    <span className={"text-sm " + (success ? "text-success" : "text-muted-foreground")}>
      {children}
    </span>
  );
}

/** 设置行右侧的带文案按钮：`primary` 是这一行唯一且明确的主操作；`busy` 时保留位置、禁用并转圈。 */
function RowButton({
  label,
  onClick,
  primary = false,
  busy = false,
  disabled = false,
  icon,
}: {
  label: string;
  onClick?: () => void;
  primary?: boolean;
  busy?: boolean;
  disabled?: boolean;
  icon?: ReactNode;
}) {
  return (
    <Button
      variant={primary ? "default" : "outline"}
      size="sm"
      className="h-8 shrink-0 gap-2 px-3"
      disabled={busy || disabled}
      onClick={onClick}
    >
      {busy ? <IconLoader2 className="size-4 animate-spin" /> : icon}
      {label}
    </Button>
  );
}

function OpenButton({
  model,
  kind,
  label,
  primary = false,
}: {
  model: ChromeSettings;
  kind: "extensions" | "detail" | "store" | "download";
  label: string;
  /** 这一行唯一且明确的主操作（如移除过后改去应用商店）。 */
  primary?: boolean;
}) {
  const { t } = useCoreMessages(),
    opening = useStore(model.store, (state) => state.opening);
  return (
    <RowButton
      label={t("settings.browserExtension." + label)}
      primary={primary}
      busy={opening}
      onClick={() => void model.open(kind)}
    />
  );
}

/** 「重新检查」能否访问应用商店：探测进行中禁用并转圈。 */
function RecheckButton({ model }: { model: ChromeSettings }) {
  const { t } = useCoreMessages(),
    checking = useStore(model.store, (state) => state.webStore === "checking");
  return (
    <RowButton
      label={t("settings.browserExtension.path.recheck")}
      busy={checking}
      icon={<IconRefresh className="size-4" />}
      onClick={() => void model.recheckWebStore()}
    />
  );
}

function ChromeError({ error }: { error: string | null }) {
  const { t } = useCoreMessages();
  return (
    error && (
      <SettingsGroup variant="plain">
        <p role="alert" className="text-sm text-destructive">
          {t("settings.browserExtension.errors." + error)}
        </p>
      </SettingsGroup>
    )
  );
}

/**
 * 「安装到 Chrome」的两个按钮与两个弹框（主页那一行与详情页的安装步骤共用同一套流程）：
 * 点「安装到 Chrome」先弹确认框，确认后主进程才检查移除过、有没有 Chrome 并写清单，写好再问要不要现在重启；
 * 「重启 Chrome」点了同样先问一次（重启会关掉所有 Chrome 窗口）。弹框要和按钮画在同一页里，由调用方摆放 `dialogs`。
 */
function useExternalInstallFlow(model: ChromeSettings) {
  const { t } = useCoreMessages(),
    { installing, restarting } = useStore(model.store),
    [confirming, setConfirming] = useState(false),
    [askRestart, setAskRestart] = useState(false),
    key = (name: string) => "settings.browserExtension.externalInstall." + name;
  async function install() {
    setConfirming(false);
    // 只有写好清单才问重启；移除过、找不到 Chrome 由这一行的说明接手，失败由页尾的错误提示接手
    if ((await model.install()) === "written") setAskRestart(true);
  }
  function restart() {
    setAskRestart(false);
    void model.restartChrome();
  }
  const installButton = (
    <RowButton label={t(key("install"))} primary busy={installing} onClick={() => setConfirming(true)} />
  );
  // 重启要等 Chrome 退出（最长 20 秒），等待期间按钮保留位置并禁用
  const restartButton = (
    <RowButton
      label={t(key(restarting ? "restarting" : "restart"))}
      primary
      busy={restarting}
      onClick={() => setAskRestart(true)}
    />
  );
  const dialogs = (
    <>
      {/* 外部安装绕过了应用商店页面上的说明，安装前在这里讲清扩展能做什么、数据怎么用 */}
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t(key("confirmTitle"))}</DialogTitle>
            <DialogDescription>
              {t(key("confirmDescription"), {
                name: t("settings.browserExtension.manifestName"),
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>
              {t("common.cancel")}
            </Button>
            <Button variant="default" size="sm" onClick={() => void install()}>
              {t(key("confirm"))}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* Chrome 只在启动时读清单：现在重启才会马上提示启用；选「以后」时这一行留着「重启 Chrome」，再点仍先问这一次 */}
      <Dialog open={askRestart} onOpenChange={setAskRestart}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t(key("restartTitle"))}</DialogTitle>
            <DialogDescription>{t(key("restartDescription"))}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setAskRestart(false)}>
              {t(key("restartLater"))}
            </Button>
            <Button variant="default" size="sm" onClick={restart}>
              {t(key("restartNow"))}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
  return { installButton, restartButton, dialogs };
}

/** 这一页的读取器状态与推导结果；推导是纯函数，组件只按结果显示。 */
function useChromeUi(model: ChromeSettings) {
  const state = useStore(model.store);
  return {
    ...state,
    ui: getExternalBrowserSettingsUi(state.status, state.error, state.lastInstall, state.webStore),
  };
}

/** 主页那一行在各状态下的说明、右侧状态文字与按钮。 */
interface MainRow {
  description: string;
  status?: ReactNode;
  actions?: ReactNode;
  /** 装不上、没能自动重启这类要用户留意的情况：整行警示，不把文字改成红色。 */
  attention?: boolean;
}

/**
 * Chrome 分组：只一行「Google Chrome」，右侧是状态和当前这一刻唯一的那个按钮（参考 ChatGPT「Computer use」页）。
 * - 正式档、扩展没装：按 `installPath` 只给一条途径的按钮（安装到 Chrome / 前往应用商店 / 用离线包安装 / 重新检查），
 *   写了清单在等 Chrome 时换成「重启 Chrome」，应用商店确定用不了时改给离线包或无可用途径；离线包要好几步，按钮进详情页看步骤；
 * - 扩展已装：「管理」进详情页；装了没连上（确认 Chrome 已打开、扩展已启用）时前面再给「打开扩展页」，主页就能看到要去启用；
 * - 开发档照旧：「管理」，没装时下面跟从源码构建、加载已解压的四步。
 * 电脑操控页（经内部 SDK）与 macOS 14 以下的浏览器页画的都是它。
 * 内部 SDK 导出给一方插件的无参组件叫 `ChromeExtensionGroup`（实现是下面的 `ChromeExtensionSection`），
 * 这个带参数的核心组件另取名字，免得同名不同参。
 */
export function ChromeExtensionGroupView({ model }: { model: ChromeSettings }) {
  const shell = useShell(),
    { t } = useCoreMessages(),
    // 受众为内部时，内部用户在 Chrome 行标题旁看到「内部」标记（与其他受管控功能一致）
    internalMark = useFeatureAvailability().internalMark(BROWSER_EXTENSION_PACKAGE),
    { status, ready, error, lastRestart, ui } = useChromeUi(model),
    flow = useExternalInstallFlow(model),
    key = (name: string) => "settings.browserExtension." + name,
    manage = (
      <RowButton label={t(key("manage"))} onClick={() => shell.setSettingsDetail("chrome")} />
    ),
    missing = <StatusText>{t(key("extensionMissing"))}</StatusText>;
  function mainRow(): MainRow {
    const description = t(key("rowDescription"));
    if (!ready) return { description };
    if (status.state === "unsupported") return { description: t(key("unsupported")) };
    // 字段缺省（主进程还没开始检查）与正在装一样按「正在准备」显示
    if (ui.primary === "preparing")
      return { description, actions: <RowButton label={t(key("hostPreparing"))} busy /> };
    if (ui.primary === "retry")
      return {
        description:
          ui.hostFailure === "host_binary_missing"
            ? t(key("errors.host_binary_missing"))
            : t(key("hostFailed"), { reason: t(key("errors." + ui.hostFailure)) }),
        actions: <RowButton label={t("common.retry")} onClick={() => void model.retry()} />,
      };
    if (ui.installation === "installed") {
      // 列表行只在扩展连上过（已连接、协议不符）时报连接状态；协议不符、要更新扩展时主页只给文字，怎么更新在详情页
      const connection =
        status.state === "connected" ? (
          <StatusText success>{t(key("connected"))}</StatusText>
        ) : status.state === "version_mismatch" ? (
          <StatusText>{t(key("mismatch"))}</StatusText>
        ) : undefined;
      // 只有没连上才提示去确认 Chrome 与扩展的开关：协议不符时扩展是开着的（握手过了），不该这样提示
      if (status.state === "disconnected")
        return {
          description: t(key("notConnected")),
          // 打开的是扩展详情页：启用开关与移除都在那里；「管理」照样在，详情页有安装方式与是否建议换商店版
          actions: (
            <>
              <OpenButton model={model} kind="detail" label="externalInstall.openExtensionPage" />
              {manage}
            </>
          ),
        };
      return {
        description: ui.updateRequired ? t(key("updateRequired")) : description,
        status: connection,
        actions: manage,
      };
    }
    // 开发档照旧：「管理」进详情，安装步骤在分组下面
    if (status.channel !== "production") return { description, status: missing, actions: manage };
    switch (ui.installPath) {
      case "checking":
        return { description, actions: <RowButton label={t(key("checking"))} busy /> };
      case "external": {
        if (ui.externalInstall === "pending") {
          const quitTimeout = lastRestart === "quit_timeout";
          return {
            description: t(key(quitTimeout ? "externalInstall.quitTimeout" : "externalInstall.pendingHint")),
            status: <StatusText>{t(key("externalInstall.pendingTitle"))}</StatusText>,
            actions: flow.restartButton,
            attention: quitTimeout,
          };
        }
        const chromeMissing = ui.externalInstallBlocked === "chrome_missing";
        return {
          description: chromeMissing ? t(key("externalInstall.chromeMissing")) : description,
          status: missing,
          actions: flow.installButton,
          attention: chromeMissing,
        };
      }
      // 移除过的 Chrome 不会再按清单安装，唯一的途径是去应用商店页
      case "store":
        return {
          description: t(key("externalInstall.removed")),
          status: missing,
          actions: <OpenButton model={model} kind="store" label="openWebStore" primary />,
          attention: true,
        };
      case "offline":
        return {
          description: t(key("path.offline")),
          status: missing,
          actions: (
            <RowButton label={t(key("path.offlineInstall"))} onClick={() => shell.setSettingsDetail("chrome")} />
          ),
        };
      case "unavailable":
        return {
          description: t(key("path.unavailable")),
          status: missing,
          actions: <RecheckButton model={model} />,
          attention: true,
        };
      default:
        return { description, actions: manage };
    }
  }
  const row = mainRow();
  return (
    <>
      <SettingsGroup title={t(key("extension"))}>
        <SettingsRow
          title={t(key("chrome"))}
          titleSuffix={internalMark ? <InternalUserMark /> : undefined}
          description={row.description}
          className={row.attention ? "settings-row-attention" : undefined}
          action={
            row.status || row.actions ? (
              <div className="flex items-center gap-3">
                {row.status}
                {row.actions && <div className="flex items-center gap-2">{row.actions}</div>}
              </div>
            ) : undefined
          }
        />
      </SettingsGroup>
      {ready && ui.installGuide && <DeveloperGuide model={model} status={status} />}
      <ChromeError error={error} />
      {flow.dialogs}
    </>
  );
}

/** 给一方插件的 Chrome 分组（经内部 SDK）：读取器由核心的页面经上下文给，页面外画不出东西。 */
export function ChromeExtensionSection() {
  const model = useContext(ChromeSettingsContext);
  return model && <ChromeExtensionGroupView model={model} />;
}

/** 开发档的安装步骤：从源码构建、开启开发者模式、加载已解压的扩展、确认连接。 */
function DeveloperGuide({ model, status }: { model: ChromeSettings; status: ExternalBrowserStatus }) {
  const app = useApplication(),
    { t } = useCoreMessages(),
    [copied, setCopied] = useState(""),
    timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copy(target: "command" | "directory") {
    const text =
      target === "command"
        ? extensionBuildCommand(status.channel)
        : installGuideDirectory(status);
    try {
      await app.content.copy(text);
      setCopied(target);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(""), 1500);
    } catch {}
  }
  const copyButton = (target: "command" | "directory") => (
    <RowButton
      label={t(copied === target ? "common.copied" : "common.copy")}
      icon={copied === target ? <IconCheck className="size-4" /> : <IconCopy className="size-4" />}
      onClick={() => void copy(target)}
    />
  );
  return (
    <SettingsGroup
      title={t("settings.browserExtension.guide.title")}
      description={t("settings.browserExtension.guide.description")}
    >
      <SettingsRow
        title={t("settings.browserExtension.guide.build")}
        description={t("settings.browserExtension.guide.buildHint", {
          command: extensionBuildCommand(status.channel),
        })}
        action={copyButton("command")}
      />
      <SettingsRow
        title={t("settings.browserExtension.guide.developerMode")}
        description={t("settings.browserExtension.guide.developerModeHint")}
        action={<OpenButton model={model} kind="extensions" label="openExtensions" />}
      />
      <SettingsRow
        title={t("settings.browserExtension.guide.loadUnpacked")}
        description={t("settings.browserExtension.guide.loadUnpackedHint", {
          directory: installGuideDirectory(status),
        })}
        action={copyButton("directory")}
      />
      <SettingsRow
        title={t("settings.browserExtension.guide.verify")}
        description={t("settings.browserExtension.guide.verifyHint")}
      />
    </SettingsGroup>
  );
}

/**
 * 详情页里正式档、扩展没装时那一条途径的分步（同一时刻只有一条，见 `installPath`）：
 * 正在检查 / 安装到 Chrome（确认、等 Chrome 重启）/ 移除过时从应用商店安装 / 离线包四步 / 都装不了时只说明。
 * 访问不了应用商店的两种情况带「重新检查」，用户换了网络或开了代理后不必等焦点重探。
 */
function InstallPathSteps({
  model,
  ui,
  flow,
}: {
  model: ChromeSettings;
  ui: ExternalBrowserSettingsUi;
  flow: ReturnType<typeof useExternalInstallFlow>;
}) {
  const { t } = useCoreMessages(),
    lastRestart = useStore(model.store, (state) => state.lastRestart),
    key = (name: string) => "settings.browserExtension." + name,
    confirmRow = (
      <SettingsRow title={t(key("guide.storeConfirm"))} description={t(key("guide.storeConfirmHint"))} />
    );
  switch (ui.installPath) {
    case "checking":
      return (
        <SettingsGroup>
          <SettingsRow title={t(key("path.checkingTitle"))} action={<RowButton label={t(key("checking"))} busy />} />
        </SettingsGroup>
      );
    case "external": {
      const pending = ui.externalInstall === "pending",
        quitTimeout = pending && lastRestart === "quit_timeout",
        chromeMissing = ui.externalInstallBlocked === "chrome_missing";
      // 清单写好后第一行换成等 Chrome 重启，确认连接这一步随之收起
      return (
        <SettingsGroup title={t(key("guide.title"))} description={t(key("externalInstall.guideDescription"))}>
          <SettingsRow
            title={t(key(pending ? "externalInstall.pendingTitle" : "externalInstall.step"))}
            description={t(
              key(
                pending
                  ? quitTimeout ? "externalInstall.quitTimeout" : "externalInstall.pendingHint"
                  : chromeMissing ? "externalInstall.chromeMissing" : "externalInstall.hint",
              ),
            )}
            className={quitTimeout || chromeMissing ? "settings-row-attention" : undefined}
            action={pending ? flow.restartButton : flow.installButton}
          />
          {!pending && confirmRow}
        </SettingsGroup>
      );
    }
    case "store":
      return (
        <SettingsGroup title={t(key("guide.title"))} description={t(key("path.storeDescription"))}>
          <SettingsRow
            title={t(key("path.storeStep"))}
            description={t(key("path.storeHint"))}
            action={<OpenButton model={model} kind="store" label="openWebStore" primary />}
          />
          {confirmRow}
        </SettingsGroup>
      );
    case "offline":
      return (
        <SettingsGroup
          title={t(key("guide.title"))}
          description={t(key("path.offlineDescription"))}
          action={<RecheckButton model={model} />}
        >
          <SettingsRow
            title={t(key("guide.download"))}
            description={t(key("guide.downloadHint"))}
            action={<OpenButton model={model} kind="download" label="downloadExtension" />}
          />
          <SettingsRow
            title={t(key("guide.enableDeveloperMode"))}
            description={t(key("guide.enableDeveloperModeHint"))}
            action={<OpenButton model={model} kind="extensions" label="openExtensions" />}
          />
          <SettingsRow title={t(key("guide.dragInstall"))} description={t(key("guide.dragInstallHint"))} />
          <SettingsRow title={t(key("guide.confirm"))} description={t(key("guide.confirmHint"))} />
        </SettingsGroup>
      );
    case "unavailable":
      return (
        <SettingsGroup>
          <SettingsRow
            title={t(key("path.unavailableTitle"))}
            description={t(key("path.unavailable"))}
            className="settings-row-attention"
            action={<RecheckButton model={model} />}
          />
        </SettingsGroup>
      );
    default:
      return null;
  }
}

/**
 * Chrome 详情：标题旁的状态与说明都随读取器变化，所以页面外壳也在这里。
 * 已装时给安装方式、按安装方式的更新提示、离线版换商店版的步骤、启用与移除；正式档没装时给当前那条途径的分步；开发档照旧。
 */
export function ChromeExtensionDetail({ model }: { model: ChromeSettings }) {
  const shell = useShell(),
    { t } = useCoreMessages(),
    { status, ready, error, ui } = useChromeUi(model),
    flow = useExternalInstallFlow(model),
    key = (name: string) => "settings.browserExtension." + name;
  useEffect(() => {
    if (ready && ui.primary !== "manage") shell.setSettingsDetail(null);
  }, [ready, ui.primary, shell]);
  const production = status.channel === "production";
  // 正式档要更新扩展时，说明与更新入口由下面的更新分组给出，页头不再重复
  const description =
    status.state === "version_mismatch"
      ? ui.updateRequired
        ? undefined
        : t(key(status.upgrade === "app" ? "upgradeApp" : "upgradeExtensionDev"))
      : status.state === "connected"
        ? t(key("versions"), {
            browser: status.browser.name,
            browserVersion: status.browser.version,
            extensionVersion: status.browser.extensionVersion,
          })
        : undefined;
  // 安装方式只对正式档有意义（开发档总是从源码加载的解压版）；读不出来时不显示这一行
  const installSource = production && ui.extensionAction === "remove" ? status.installSource : undefined;
  return (
    <SettingsPage
      back
      onBack={() => shell.setSettingsDetail(null)}
      title={t(key("chrome"))}
      description={description}
      titleSuffix={
        <>
          {ready && ui.installation && (
            <InstallationLabel
              installation={ui.installation}
              className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground"
            />
          )}
          {/* 详情页只要状态就绪就显示，未安装时为「未连接」。 */}
          {ready && <ConnectionLabel status={status} />}
        </>
      }
    >
      {ready && ui.updateMethod && (
        <SettingsGroup>
          {/* 怎么更新跟着安装方式走：商店版、外部安装由 Chrome 从商店更新；离线包只能下载新版拖进扩展页，构建没有下载地址时只说明 */}
          <SettingsRow
            title={t(key(ui.updateRequired ? "updateRequired" : "updateAvailable"))}
            description={t(
              key(
                ui.updateMethod === "store"
                  ? "update.store"
                  : status.download ? "update.offline" : "update.offlineUnavailable",
              ),
            )}
            action={
              ui.updateMethod === "store" ? (
                <OpenButton model={model} kind="store" label="openWebStoreUpdate" />
              ) : status.download ? (
                <OpenButton model={model} kind="download" label="downloadUpdate" />
              ) : undefined
            }
          />
        </SettingsGroup>
      )}
      {ready && ui.suggestStoreVersion && (
        <SettingsGroup title={t(key("switchToStore.title"))} description={t(key("switchToStore.description"))}>
          {/* 同 ID 的离线版装着时商店版装不上，要先移除；扩展详情页里就有「移除」 */}
          <SettingsRow
            title={t(key("switchToStore.remove"))}
            description={t(key("switchToStore.removeHint"))}
            action={<OpenButton model={model} kind="detail" label="externalInstall.openExtensionPage" />}
          />
          {/* 移除后扩展没装了，这一组随之消失，页面换成安装途径的按钮：「安装到 Chrome」，或之前点过、清单还在时的「重启 Chrome」，
              装好后安装方式显示为「外部安装」；Chrome 记着移除过时是「前往应用商店」，装好后显示「应用商店」，装的都是商店版。所以第 2 步只说明按页面给出的按钮装、装好后安装方式怎么显示，
              不点名哪一个按钮，也不在这里放一个移除后就不见了的按钮 */}
          <SettingsRow
            title={t(key("switchToStore.install"))}
            description={t(key("switchToStore.installHint"))}
          />
        </SettingsGroup>
      )}
      {ready && ui.extensionAction === "remove" && (
        <SettingsGroup>
          {installSource && (
            <SettingsRow
              title={t(key("installSource.title"))}
              action={<span className="text-sm text-muted-foreground">{t(key("installSource." + installSource))}</span>}
            />
          )}
          <SettingsRow
            title={t(key("extension"))}
            description={ui.enableHint ? t(key("enableHint")) : undefined}
            action={
              // 装了没连上时引导去打开扩展的开关；扩展详情页里开关与移除都在，所以与「移除扩展程序」打开的是同一页
              <OpenButton
                model={model}
                kind="detail"
                label={ui.enableHint ? "externalInstall.openExtensionPage" : "removeExtension"}
              />
            }
          />
        </SettingsGroup>
      )}
      {ready && ui.extensionAction === "install" && (
        production ? (
          <InstallPathSteps model={model} ui={ui} flow={flow} />
        ) : (
          // 开发档照旧：从源码构建后加载已解压的扩展
          <SettingsGroup>
            <SettingsRow
              title={t(key("extension"))}
              description={t(key("developerInstallHint"), { directory: installGuideDirectory(status) })}
              action={<OpenButton model={model} kind="extensions" label="openExtensions" />}
            />
          </SettingsGroup>
        )
      )}
      <ChromeError error={error} />
      {flow.dialogs}
    </SettingsPage>
  );
}
