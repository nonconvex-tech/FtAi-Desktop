import { useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { IconCopy, IconCheck, IconLoader2 } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useShell } from "@/composables/react/useShell";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { createChromeSettings } from "@/stores/react/browser-settings";
import {
  getExternalBrowserSettingsUi,
  extensionBuildCommand,
  installGuideDirectory,
} from "@/lib/browser/external/settings-ui";
import type { ExternalBrowserStatus } from "@shared/browser/external/protocol";
import { SettingsPage } from "./SettingsPage";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";
import { Button } from "../ui/Button";

export type ChromeSettings = ReturnType<typeof createChromeSettings>;

/**
 * 浏览器页的主页分组与 Chrome 详情共用一份读取器：进出详情不重新订阅，也不闪未就绪态。
 * 构建开关关闭时不创建，Chrome 部分不显示，内置浏览器的设置不受影响。
 */
export function useChromeSettings(): ChromeSettings | null {
  const services = useApplication().browserSettings!.services,
    enabled = services.chromeEnabled,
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
}: {
  model: ChromeSettings;
  kind: "extensions" | "detail" | "store";
  label: string;
}) {
  const { t } = useCoreMessages(),
    opening = useStore(model.store, (state) => state.opening);
  return (
    <Button
      variant="outline"
      size="sm"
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

/** 浏览器页里的 Chrome 扩展分组：连接状态与未安装时的引导。 */
export function ChromeExtensionGroups({ model }: { model: ChromeSettings }) {
  const app = useApplication(),
    shell = useShell(),
    { t } = useCoreMessages(),
    { status, ready, error } = useStore(model.store),
    [copied, setCopied] = useState(""),
    timer = useRef<ReturnType<typeof setTimeout>>(),
    ui = getExternalBrowserSettingsUi(status, error);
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
                : undefined
          }
          action={
            ready && ui.primary ? (
              <Button
                variant="outline"
                size="sm"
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
        <SettingsGroup title={t("settings.browserExtension.guide.title")}>
          <SettingsRow
            title={t("settings.browserExtension.guide.storeOpen")}
            description={t("settings.browserExtension.guide.storeOpenHint")}
            action={<OpenButton model={model} kind="store" label="openStore" />}
          />
          <SettingsRow
            title={t("settings.browserExtension.guide.storeInstall")}
            description={t("settings.browserExtension.guide.storeInstallHint")}
          />
        </SettingsGroup>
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
                size="sm"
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
                size="sm"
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
    { status, ready, error } = useStore(model.store),
    ui = getExternalBrowserSettingsUi(status, error);
  useEffect(() => {
    if (ready && ui.primary !== "manage") shell.setSettingsDetail(null);
  }, [ready, ui.primary, shell]);
  const description =
    status.state === "version_mismatch"
      ? t(
          "settings.browserExtension." +
            (status.upgrade === "app"
              ? "upgradeApp"
              : status.channel === "production"
                ? "upgradeExtensionStore"
                : "upgradeExtensionDev"),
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
      {ready && ui.extensionAction && (
        <SettingsGroup>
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
              <OpenButton
                model={model}
                kind={ui.extensionAction === "remove" ? "detail" : "extensions"}
                label={
                  ui.extensionAction === "remove"
                    ? "removeExtension"
                    : "openExtensions"
                }
              />
            }
          />
        </SettingsGroup>
      )}
      <ChromeError error={error} />
    </SettingsPage>
  );
}
