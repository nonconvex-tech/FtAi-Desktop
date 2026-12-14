import { useStore } from "zustand";
import {
  IconAlertTriangle,
  IconCircleCheck,
  IconLoader2,
  IconRefresh,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useShell } from "@/composables/react/useShell";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useManagedModelExtension } from "@/lib/managed-provider-registry";
import type { ImportItemRef } from "@/stores/import-report";
import { coreSettingsAvailable } from "@/stores/react/settings-pages";
import { SettingsPage } from "./SettingsPage";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";
import { Button } from "../ui/Button";
import { WorkspaceBanner } from "../ui/WorkspaceBanner";

export function ImportSettings() {
  const app = useApplication(),
    controller = app.importSettings!,
    state = useStore(controller.store),
    managedImport = useManagedModelExtension()?.importReport,
    overview = controller.overview(),
    { t } = useCoreMessages();
  const status = state.unavailable
      ? "unavailable"
      : state.status?.state ?? "idle",
    running = status === "running",
    sessionProgress = state.status?.steps.find(
      (step) => step.kind === "session" && step.total > 0,
    );
  const kindLabel = (kind: string) => {
    const key = `settings.import.kinds.${kind.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())}`,
      value = t(key);
    return value === key ? kind : value;
  };
  function itemName(item: ImportItemRef): string {
    if (item.label) return item.label;
    const { kind, key } = item;
    const extendedName = managedImport?.itemName(kind, key);
    if (extendedName) return extendedName;
    if (kind === "session")
      return t("settings.import.names.untitledSession");
    if (kind === "credential") {
      if (key === "login-token") return t("settings.import.names.loginToken");
      if (key.startsWith("data-source:"))
        return t("settings.import.names.dataSource", { id: key.slice(12) });
    }
    if (kind === "mcp-server")
      return t("settings.import.names.mcpServer", { name: key });
    if (kind === "mcp-oauth")
      return t("settings.import.names.mcpLogin", { name: key });
    if (kind === "provider")
      return t("settings.import.names.provider", { name: key });
    if (kind === "preference" && key === "default-model")
      return t("settings.import.names.defaultModel");
    if (kind === "preference" && key === "remote-control")
      return t("settings.import.names.remoteControl");
    return key;
  }
  let description: string | undefined;
  if (["finished", "stopped", "unavailable"].includes(status))
    description = t(`settings.import.status.${status}Description`);
  else if (running && sessionProgress)
    description = t("settings.import.status.runningSessions", {
      done: sessionProgress.done,
      total: sessionProgress.total,
    });
  return (
    <SettingsPage
      title={t("settings.import.title")}
      description={t("settings.import.description")}
    >
      <SettingsGroup>
        <SettingsRow
          title={t(`settings.import.status.${status}`)}
          description={description}
          action={
            status !== "unavailable" && (
              <Button
                variant="outline"
                size="sm"
                className="h-8 shrink-0 gap-2 px-3"
                disabled={running}
                onClick={() => {
                  // 重复点击由 rerun 自己忽略；失败走主界面提示，报告读取失败不算重试失败。
                  void controller.rerun().then(() => {
                    if (controller.store.getState().error)
                      app.foundation.notices.showNotice(
                        "error",
                        t("settings.import.status.retryFailed"),
                      );
                  });
                }}
              >
                {running ? (
                  <IconLoader2 className="size-4 animate-spin" />
                ) : (
                  <IconRefresh className="size-4" />
                )}
                {t(
                  status === "finished"
                    ? "settings.import.status.recheck"
                    : "settings.import.status.retry",
                )}
              </Button>
            )
          }
        />
        <SettingsRow
          title={t("settings.import.location.title")}
          description={t("settings.import.location.description")}
        />
        <SettingsRow
          title={t("settings.import.sunset.title")}
          description={t("settings.import.sunset.description")}
        />
      </SettingsGroup>
      {!!overview?.attention.length && (
        <SettingsGroup
          title={t("settings.import.attentionGroup")}
          description={t("settings.import.attentionDescription")}
        >
          {overview.attention.map((entry, index) => (
            <SettingsRow
              key={index}
              className="settings-row-attention"
              title={entry.item ? itemName(entry.item) : kindLabel(entry.kind)}
              description={
                entry.text.scope === "literal"
                  ? entry.text.value
                  : t(`settings.import.${entry.text.scope}.${entry.text.key}`)
              }
            >
              {entry.detail && (
                <p className="settings-row-description break-all font-mono text-2xs text-muted-foreground">
                  {entry.detail}
                </p>
              )}
            </SettingsRow>
          ))}
        </SettingsGroup>
      )}
      {!!overview?.imported.length && (
        <SettingsGroup title={t("settings.import.importedGroup")}>
          {overview.imported.map((step) => (
            <SettingsRow
              key={step.kind}
              title={kindLabel(step.kind)}
              action={
                <span className="text-sm tabular-nums text-muted-foreground">
                  {t(
                    "settings.import.importedCount",
                    { count: step.done },
                    step.done,
                  )}
                </span>
              }
            />
          ))}
        </SettingsGroup>
      )}
      {overview &&
        (!!overview.unsupported.length ||
          overview.existing > 0 ||
          overview.legacy > 0) && (
          <SettingsGroup
            title={t("settings.import.unsupportedGroup")}
            description={t("settings.import.unsupportedDescription")}
          >
            {overview.unsupported.map((group) => {
              const names = group.items
                  .slice(0, 3)
                  .map(itemName)
                  .join(t("settings.import.names.separator")),
                rest = group.items.length - 3;
              return (
                <SettingsRow
                  key={group.literal ?? group.text}
                  title={group.literal ?? t(`settings.import.reasons.${group.text}`)}
                  description={
                    ["authJson", "secrets", "tauriSnapshot", "hooks"].includes(
                      group.text,
                    )
                      ? undefined
                      : rest > 0
                        ? t("settings.import.names.more", {
                            names,
                            count: rest,
                          })
                        : names
                  }
                />
              );
            })}
            {overview.existing > 0 && (
              <SettingsRow
                title={t("settings.import.existing.title")}
                description={t(
                  "settings.import.existing.description",
                  { count: overview.existing },
                  overview.existing,
                )}
              />
            )}{" "}
            {overview.legacy > 0 && (
              <SettingsRow
                title={t("settings.import.legacy.title")}
                description={t(
                  "settings.import.legacy.description",
                  { count: overview.legacy },
                  overview.legacy,
                )}
              />
            )}
          </SettingsGroup>
        )}
    </SettingsPage>
  );
}

export function ImportBanner() {
  return useApplication().importSettings ? <Banner /> : null;
}
function Banner() {
  const app = useApplication(),
    controller = app.importSettings!,
    shell = useShell(),
    { t } = useCoreMessages();
  useStore(controller.store);
  const banner = controller.banner();
  if (!banner) return null;
  // 设置页隐藏时不展示「查看」入口，避免点击后因设置页不可用而无响应。
  const canViewReport = coreSettingsAvailable(app, "import");
  const attention =
    banner.mode === "stopped" ||
    banner.mode === "unavailable" ||
    (banner.mode === "finished" && banner.attention > 0);
  const text =
    banner.mode === "running"
      ? banner.session
        ? t("settings.import.banner.runningSessions", {
            done: banner.session.done,
            total: banner.session.total,
          })
        : t("settings.import.banner.running")
      : banner.mode === "finished"
        ? banner.attention > 0
          ? t(
              "settings.import.banner.finishedAttention",
              { count: banner.attention },
              banner.attention,
            )
          : t("settings.import.banner.finished")
        : t(`settings.import.banner.${banner.mode}`);
  const running = banner.mode === "running";
  return (
    <WorkspaceBanner
      label={t("settings.import.banner.label")}
      muted={running}
      icon={
        running ? (
          <IconLoader2 className="animate-spin text-muted-foreground" />
        ) : attention ? (
          <IconAlertTriangle className="text-warning" />
        ) : (
          <IconCircleCheck className="text-success" />
        )
      }
      action={
        running || !canViewReport
          ? undefined
          : {
              label: t("settings.import.banner.view"),
              onClick: () => shell.openSettings("import"),
            }
      }
      dismiss={
        running
          ? undefined
          : {
              label: t("settings.import.banner.dismiss"),
              onClick: () => {
                void controller.dismiss();
              },
            }
      }
    >
      {text}
    </WorkspaceBanner>
  );
}
