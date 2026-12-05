import { useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { IconCopy, IconCheck, IconChevronDown, IconChevronRight, IconLoader2 } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useShell } from "@/composables/react/useShell";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useFeatureAvailability } from "@/composables/react/useFeatureAvailability";
import { BROWSER_EXTENSION_PACKAGE, createChromeSettings } from "@/stores/react/browser-settings";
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
import { Button } from "@ftai/design-system";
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
 * 浏览器页的主页分组与 Chrome 详情共用一份读取器：进出详情不重新订阅，也不闪未就绪态。
 * 管理端开关（能力键 `@ftai/browser-extension`）关着时不创建，Chrome 部分不显示，内置浏览器的设置不受影响；运行中打开、关掉
 * 时当场建出或撤掉（撤掉时随之退订扩展状态）。
 */
export function useChromeSettings(): ChromeSettings | null {
  const services = useApplication().browserSettings!.services,
    enabled = useFeatureAvailability().available(BROWSER_EXTENSION_PACKAGE),
    [model, setModel] = useState<ChromeSettings | null>(null);
  useEffect(() => {
    if (!enabled) {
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
    <Button
      variant={primary ? "primary" : "outline"}
      size="lg"
      className="h-8 shrink-0 gap-2 px-3"
      disabled={opening}
      onClick={() => void model.open(kind)}
    >
      {opening && <IconLoader2 className="size-4 animate-spin" />}
      {t("settings.browserExtension." + label)}
    </Button>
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
 * 「安装到 Chrome」那一行（正式档，主页的安装步骤与详情页共用）：没写清单时是安装入口，写好后换成等 Chrome 重启。
 * 确认框与重启询问框跟着这一行：确认后主进程才检查移除过、有没有 Chrome 并写清单，写好再问要不要现在重启。
 * 装不上（Chrome 记着移除过 / 找不到 Chrome，见 `externalInstallBlocked`）或没能自动重启时整行警示，说明原因；显示规则都在推导里，这里不再判断。
 */
function ExternalInstallRow({
  model,
  ui,
  title,
}: {
  model: ChromeSettings;
  ui: ExternalBrowserSettingsUi;
  title: string;
}) {
  const { t } = useCoreMessages(),
    { installing, restarting, lastRestart } = useStore(model.store),
    [confirming, setConfirming] = useState(false),
    [askRestart, setAskRestart] = useState(false),
    key = (name: string) => "settings.browserExtension.externalInstall." + name,
    pending = ui.externalInstall === "pending",
    blocked = ui.externalInstallBlocked,
    quitTimeout = pending && lastRestart === "quit_timeout";
  async function install() {
    setConfirming(false);
    // 只有写好清单才问重启；移除过、找不到 Chrome 由这一行的说明接手，失败由页尾的错误提示接手
    if ((await model.install()) === "written") setAskRestart(true);
  }
  function restart() {
    setAskRestart(false);
    void model.restartChrome();
  }
  const description = pending
    ? t(key(quitTimeout ? "quitTimeout" : "pendingHint"))
    : t(key(blocked === "removed" ? "removed" : blocked === "chrome_missing" ? "chromeMissing" : "hint"));
  const action = pending ? (
    // 重启会关掉所有 Chrome 窗口，这里点了也先问一次；重启要等 Chrome 退出（最长 20 秒），等待期间按钮保留位置并禁用
    <Button
      variant="primary"
      size="lg"
      className="h-8 shrink-0 gap-2 px-3"
      disabled={restarting}
      onClick={() => setAskRestart(true)}
    >
      {restarting && <IconLoader2 className="size-4 animate-spin" />}
      {t(key(restarting ? "restarting" : "restart"))}
    </Button>
  ) : blocked === "removed" ? (
    // 移除过的 Chrome 不会再按清单安装，主操作改为去应用商店
    <OpenButton model={model} kind="store" label="openWebStore" primary />
  ) : (
    <Button
      variant="primary"
      size="lg"
      className="h-8 shrink-0 gap-2 px-3"
      disabled={installing}
      onClick={() => setConfirming(true)}
    >
      {installing && <IconLoader2 className="size-4 animate-spin" />}
      {t(key("install"))}
    </Button>
  );
  return (
    <>
      <SettingsRow
        title={pending ? t(key("pendingTitle")) : title}
        description={description}
        className={blocked || quitTimeout ? "settings-row-attention" : undefined}
        action={action}
      />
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
            <Button variant="ghost" size="lg" onClick={() => setConfirming(false)}>
              {t("common.cancel")}
            </Button>
            <Button variant="primary" size="lg" onClick={() => void install()}>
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
            <Button variant="ghost" size="lg" onClick={() => setAskRestart(false)}>
              {t(key("restartLater"))}
            </Button>
            <Button variant="primary" size="lg" onClick={restart}>
              {t(key("restartNow"))}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * 正式档安装引导里跟在「安装到 Chrome」后面的几行（主页与详情页共用）：
 * 清单已写好且构建有离线包时，提示重启后没看到启用提示可改用离线安装；应用商店作为备用一行，移除过时它已是主操作，不再重复。
 */
function ExternalInstallFallbackRows({
  model,
  ui,
  download,
}: {
  model: ChromeSettings;
  ui: ExternalBrowserSettingsUi;
  download: boolean;
}) {
  const { t } = useCoreMessages(),
    removed = ui.externalInstallBlocked === "removed";
  return (
    <>
      {ui.externalInstall === "pending" && download && (
        <SettingsRow
          title={t("settings.browserExtension.externalInstall.noPromptTitle")}
          description={t("settings.browserExtension.externalInstall.noPromptHint")}
        />
      )}
      {!removed && (
        <SettingsRow
          title={t("settings.browserExtension.externalInstall.storeBackup")}
          action={<OpenButton model={model} kind="store" label="openWebStore" />}
        />
      )}
    </>
  );
}

/** 浏览器页里的 Chrome 扩展分组：连接状态与未安装时的引导。 */
export function ChromeExtensionGroups({ model }: { model: ChromeSettings }) {
  const app = useApplication(),
    shell = useShell(),
    { t } = useCoreMessages(),
    // 受众为内部时，内部用户在 Chrome 行标题旁看到「内部」标记（与其他受管控功能一致）
    internalMark = useFeatureAvailability().internalMark(BROWSER_EXTENSION_PACKAGE),
    { status, ready, error, lastInstall } = useStore(model.store),
    [copied, setCopied] = useState(""),
    [showOffline, setShowOffline] = useState(false),
    timer = useRef<ReturnType<typeof setTimeout>>(),
    ui = getExternalBrowserSettingsUi(status, error, lastInstall);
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
  return (
    <>
      <SettingsGroup
        title={t("settings.browserExtension.extension")}
        description={t("settings.browserExtension.description")}
      >
        <SettingsRow
          title={t("settings.browserExtension.chrome")}
          titleSuffix={
            <>
              {internalMark && <InternalUserMark />}
              {ready && ui.installation && (
                <InstallationLabel
                  installation={ui.installation}
                  className="text-xs text-muted-foreground"
                />
              )}
              {/* 列表行只在扩展可连接时报连接状态。 */}
              {ready && ui.connection && <ConnectionLabel status={status} />}
            </>
          }
          description={
            status.state === "unsupported"
              ? t("settings.browserExtension.unsupported")
              : ui.hostFailure
                ? ui.hostFailure === "host_binary_missing"
                  ? t("settings.browserExtension.errors.host_binary_missing")
                  : t("settings.browserExtension.hostFailed", {
                      reason: t(
                        "settings.browserExtension.errors." + ui.hostFailure,
                      ),
                    })
                : // 协议不符、要更新扩展：主列表只给文字，下载按钮在详情页（行右侧仍只有「管理」：设置行每行只放一个右侧控件）
                  ui.updateRequired
                  ? t("settings.browserExtension.updateRequired")
                  : undefined
          }
          action={
            ready && ui.primary ? (
              <Button
                variant="outline"
                size="lg"
                className="h-8 shrink-0 gap-2 px-3"
                disabled={ui.primary === "preparing"}
                onClick={() =>
                  ui.primary === "retry"
                    ? void model.retry()
                    : shell.setSettingsDetail("chrome")
                }
              >
                {ui.primary === "preparing" && (
                  <IconLoader2 className="size-4 animate-spin" />
                )}
                {ui.primary === "preparing"
                  ? t("settings.browserExtension.hostPreparing")
                  : ui.primary === "retry"
                    ? t("common.retry")
                    : t("settings.browserExtension.manage")}
              </Button>
            ) : undefined
          }
        />
      </SettingsGroup>
      {ready && ui.storeGuide && (
        <>
          {/* 「安装到 Chrome」为主路径，应用商店降为备用一行；清单写好后第一行换成等 Chrome 重启，确认连接这一步随之收起 */}
          <SettingsGroup
            title={t("settings.browserExtension.guide.title")}
            description={t(
              "settings.browserExtension.externalInstall.guideDescription",
            )}
          >
            <ExternalInstallRow
              model={model}
              ui={ui}
              title={t("settings.browserExtension.externalInstall.step")}
            />
            {ui.externalInstall !== "pending" && (
              <SettingsRow
                title={t("settings.browserExtension.guide.storeConfirm")}
                description={t(
                  "settings.browserExtension.guide.storeConfirmHint",
                )}
              />
            )}
            <ExternalInstallFallbackRows
              model={model}
              ui={ui}
              download={ui.downloadFallback}
            />
          </SettingsGroup>
          {/* 离线直装作为折叠兜底，覆盖无法访问 Chrome 应用商店的环境；仅当构建注入了下载地址时显示 */}
          {ui.downloadFallback && (
            <SettingsGroup variant="plain">
              <button
                type="button"
                aria-expanded={showOffline}
                className="inline-flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
                onClick={() => setShowOffline((value) => !value)}
              >
                {showOffline ? (
                  <IconChevronDown aria-hidden="true" className="size-3.5 shrink-0" />
                ) : (
                  <IconChevronRight aria-hidden="true" className="size-3.5 shrink-0" />
                )}
                {t("settings.browserExtension.guide.offlineToggle")}
              </button>
              {showOffline && (
                <div className="mt-3">
                  <SettingsGroup
                    description={t(
                      "settings.browserExtension.guide.downloadDescription",
                    )}
                  >
                    <SettingsRow
                      title={t("settings.browserExtension.guide.download")}
                      description={t(
                        "settings.browserExtension.guide.downloadHint",
                      )}
                      action={
                        <OpenButton
                          model={model}
                          kind="download"
                          label="downloadExtension"
                        />
                      }
                    />
                    <SettingsRow
                      title={t(
                        "settings.browserExtension.guide.enableDeveloperMode",
                      )}
                      description={t(
                        "settings.browserExtension.guide.enableDeveloperModeHint",
                      )}
                      action={
                        <OpenButton
                          model={model}
                          kind="extensions"
                          label="openExtensions"
                        />
                      }
                    />
                    <SettingsRow
                      title={t("settings.browserExtension.guide.dragInstall")}
                      description={t(
                        "settings.browserExtension.guide.dragInstallHint",
                      )}
                    />
                    <SettingsRow
                      title={t("settings.browserExtension.guide.confirm")}
                      description={t(
                        "settings.browserExtension.guide.confirmHint",
                      )}
                    />
                  </SettingsGroup>
                </div>
              )}
            </SettingsGroup>
          )}
        </>
      )}
      {ready && ui.installGuide && (
        <SettingsGroup
          title={t("settings.browserExtension.guide.title")}
          description={t("settings.browserExtension.guide.description")}
        >
          <SettingsRow
            title={t("settings.browserExtension.guide.build")}
            description={t("settings.browserExtension.guide.buildHint", {
              command: extensionBuildCommand(status.channel),
            })}
            action={
              <Button
                variant="outline"
                size="lg"
                className="h-8 shrink-0 gap-2 px-3"
                onClick={() => void copy("command")}
              >
                {copied === "command" ? (
                  <IconCheck className="size-4" />
                ) : (
                  <IconCopy className="size-4" />
                )}
                {t(copied === "command" ? "common.copied" : "common.copy")}
              </Button>
            }
          />
          <SettingsRow
            title={t("settings.browserExtension.guide.developerMode")}
            description={t("settings.browserExtension.guide.developerModeHint")}
            action={
              <OpenButton
                model={model}
                kind="extensions"
                label="openExtensions"
              />
            }
          />
          <SettingsRow
            title={t("settings.browserExtension.guide.loadUnpacked")}
            description={t("settings.browserExtension.guide.loadUnpackedHint", {
              directory: installGuideDirectory(status),
            })}
            action={
              <Button
                variant="outline"
                size="lg"
                className="h-8 shrink-0 gap-2 px-3"
                onClick={() => void copy("directory")}
              >
                {copied === "directory" ? (
                  <IconCheck className="size-4" />
                ) : (
                  <IconCopy className="size-4" />
                )}
                {t(copied === "directory" ? "common.copied" : "common.copy")}
              </Button>
            }
          />
          <SettingsRow
            title={t("settings.browserExtension.guide.verify")}
            description={t("settings.browserExtension.guide.verifyHint")}
          />
        </SettingsGroup>
      )}
      <ChromeError error={error} />
    </>
  );
}

/** 浏览器页的 Chrome 详情：标题旁的状态与说明都随读取器变化，所以页面外壳也在这里。 */
export function ChromeExtensionDetail({ model }: { model: ChromeSettings }) {
  const shell = useShell(),
    { t } = useCoreMessages(),
    { status, ready, error, lastInstall } = useStore(model.store),
    ui = getExternalBrowserSettingsUi(status, error, lastInstall);
  useEffect(() => {
    if (ready && ui.primary !== "manage") shell.setSettingsDetail(null);
  }, [ready, ui.primary, shell]);
  // 正式档以「安装到 Chrome」为主路径（应用商店备用，带离线下载兜底）；开发档照旧从源码构建后加载已解压的扩展
  const productionInstall =
    ui.extensionAction === "install" && status.channel === "production";
  // 正式档要更新扩展时，说明与更新入口由下面的更新分组给出，页头不再重复
  const description =
    status.state === "version_mismatch"
      ? ui.updateRequired
        ? undefined
        : t(
            "settings.browserExtension." +
              (status.upgrade === "app" ? "upgradeApp" : "upgradeExtensionDev"),
          )
      : status.state === "connected"
        ? t("settings.browserExtension.versions", {
            browser: status.browser.name,
            browserVersion: status.browser.version,
            extensionVersion: status.browser.extensionVersion,
          })
        : undefined;
  return (
    <SettingsPage
      back
      onBack={() => shell.setSettingsDetail(null)}
      title={t("settings.browserExtension.chrome")}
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
      {ready && (ui.updateRequired || ui.updateAvailable) && (
        <SettingsGroup>
          <SettingsRow
            title={t(
              "settings.browserExtension." +
                (ui.updateRequired ? "updateRequired" : "updateAvailable"),
            )}
            action={
              <OpenButton
                model={model}
                kind="store"
                label="openWebStoreUpdate"
              />
            }
          />
          {/* 构建带离线下载地址时，同步提供离线更新行覆盖无法访问商店的用户 */}
          {status.download && (
            <SettingsRow
              title={t("settings.browserExtension.offlineUpdate")}
              description={t("settings.browserExtension.offlineUpdateHint")}
              action={
                <OpenButton
                  model={model}
                  kind="download"
                  label="downloadUpdate"
                />
              }
            />
          )}
        </SettingsGroup>
      )}
      {ready && ui.extensionAction && (
        <SettingsGroup>
          {productionInstall ? (
            <>
              <ExternalInstallRow
                model={model}
                ui={ui}
                title={t("settings.browserExtension.externalInstall.title")}
              />
              <ExternalInstallFallbackRows
                model={model}
                ui={ui}
                download={status.download === true}
              />
            </>
          ) : (
            <SettingsRow
              title={t("settings.browserExtension.extension")}
              description={
                ui.extensionAction === "install"
                  ? t("settings.browserExtension.developerInstallHint", {
                      directory: installGuideDirectory(status),
                    })
                  : ui.enableHint
                    ? t("settings.browserExtension.enableHint")
                    : undefined
              }
              action={
                // 装了没连上时引导去打开扩展的开关；扩展详情页里开关与移除都在，所以与「移除扩展程序」打开的是同一页
                <OpenButton
                  model={model}
                  kind={
                    ui.extensionAction === "remove" ? "detail" : "extensions"
                  }
                  label={
                    ui.extensionAction === "remove"
                      ? ui.enableHint
                        ? "externalInstall.openExtensionPage"
                        : "removeExtension"
                      : "openExtensions"
                  }
                />
              }
            />
          )}
          {productionInstall && status.download && (
            <SettingsRow
              title={t("settings.browserExtension.offlineInstall")}
              description={t("settings.browserExtension.downloadInstallHint")}
              action={
                <OpenButton
                  model={model}
                  kind="download"
                  label="downloadExtension"
                />
              }
            />
          )}
        </SettingsGroup>
      )}
      <ChromeError error={error} />
    </SettingsPage>
  );
}
