import { IconSettings } from "@tabler/icons-react";
import { useStore } from "zustand";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useFeatureAvailability } from "@/composables/react/useFeatureAvailability";
import { useFeatureSwitch } from "@/composables/react/useFeatureSwitch";
import { useShell } from "@/composables/react/useShell";
import { featureKey } from "@/lib/feature-ids";
import type { FeatureRegistration } from "@/stores/react/features";
import type { FeaturePlugin } from "@/services/plugin-manager.service";
import { InternalUserMark } from "./settings/AccountSettings";
import { localized, localizedText, useFeaturePlugin } from "./settings/FeatureDetail";
import { Button } from "./ui/Button";
import { FeatureBadge, FeaturePage } from "./ui/FeaturePage";

/**
 * 一方功能关着时的功能页。插件常驻，「更多」里的入口还在，页面由应用照包里的显示信息画：
 * 这是什么、开启后会怎样、一个「开启」。开启后同一个入口换成插件自己的页面，原地看到导入进度或要处理的事，所以插件的页面只画
 * 开着的样子。设置关着也能改，页头照常给「设置」。主列组件不接收 props，当前是哪个功能从 store 读。
 */
export function FeatureOffView() {
  const shell = useShell(),
    selected = useStore(shell.features.store, (state) => state.view),
    registration = useStore(shell.features.registry.store, (state) =>
      state.registrations.find(({ feature }) => featureKey(feature.id) === selected),
    ),
    plugin = useFeaturePlugin(registration?.owner);
  if (!registration || !plugin) return null;
  return <FeatureOff plugin={plugin} registration={registration} />;
}

function FeatureOff({ plugin, registration }: { plugin: FeaturePlugin; registration: FeatureRegistration }) {
  const shell = useShell(),
    { t, locale } = useCoreMessages(),
    availability = useFeatureAvailability(),
    { busy, setEnabled } = useFeatureSwitch({ kind: "feature", plugin });
  const title = localizedText(plugin.title, locale()),
    notice = localized(plugin.enableNotice ?? null, locale()) ?? [],
    view = registration.feature.view,
    Icon = view?.more?.icon ?? view?.rail?.icon,
    internal = view?.internal || availability.internalMark(plugin.name);
  return (
    <FeaturePage
      title={title}
      titleSuffix={internal ? <InternalUserMark /> : undefined}
      actions={
        shell.features.canOpenSettings(registration) ? (
          <Button variant="outline" size="sm" onClick={() => shell.openSettings(registration.feature.id)}>
            <IconSettings />
            {t("settings.features.openSettings")}
          </Button>
        ) : undefined
      }
    >
      <section className="settings-card">
        <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4.5">
          <div className="flex min-w-0 flex-1 basis-60 items-center gap-3.5">
            {Icon ? <FeatureBadge icon={Icon} /> : null}
            <p className="settings-row-title min-w-0 flex-1 font-medium text-foreground">
              {localizedText(plugin.description, locale())}
            </p>
          </div>
          <Button
            size="sm"
            className="h-8 shrink-0 px-4"
            disabled={busy}
            aria-label={t("settings.features.offPage.actionLabel", { name: title })}
            onClick={() => void setEnabled(true)}
          >
            {t("settings.features.offPage.action")}
          </Button>
        </div>
        {notice.length ? (
          <div className="px-5 py-4">
            <ul className="list-disc space-y-2 pl-4.5 text-xs leading-5.5 text-muted-foreground">
              {notice.map((point) => (
                <li key={point}>{point}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>
    </FeaturePage>
  );
}
