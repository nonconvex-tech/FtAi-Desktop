import { useEffect, type CSSProperties } from "react";
import { useStore } from "zustand";
import { IconAlertCircle, IconLoader2, IconRefresh } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";
import { Button } from "@ftai/design-system";

/** 账户页的本周期额度分组；只在登录后渲染，未登录的引导由账户行负责。 */
export function QuotaGroup() {
  const app = useApplication(),
    personal = app.personalSettings!,
    state = useStore(personal.store),
    account = useStore(app.identity, (state) => state.account),
    messages = useCoreMessages(),
    { t } = messages;
  const identity = JSON.stringify([
    account?.user?.id,
    account?.user?.activeCompanyId,
  ]);
  useEffect(() => {
    void personal.loadQuota();
    return () => personal.cancelQuota();
  }, [personal, identity]);
  const usage = state.quota,
    credits = new Intl.NumberFormat(messages.locale(), {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  const ratio =
    usage && !usage.grantedCredits.isZero()
      ? Math.max(
          0,
          Math.min(
            1,
            usage.availableCredits.div(usage.grantedCredits).toNumber(),
          ),
        )
      : 0;
  let balance = "",
    period = "";
  if (usage) {
    const remaining = usage.periodEnd.getTime() - Date.now(),
      unit =
        remaining >= 86400000
          ? "day"
          : remaining >= 3600000
            ? "hour"
            : "minute",
      divisor = unit === "day" ? 86400000 : unit === "hour" ? 3600000 : 60000;
    const countdown =
      remaining > 0
        ? new Intl.RelativeTimeFormat(messages.locale(), {
            numeric: "always",
          }).format(Math.max(1, Math.round(remaining / divisor)), unit)
        : "";
    const used = usage.grantedCredits.minus(usage.availableCredits);
    balance = usage.exhausted
      ? t(
          countdown
            ? "settings.quota.balance.exhaustedUntilReset"
            : "settings.quota.balance.exhausted",
          { countdown },
        )
      : t(
          countdown
            ? "settings.quota.balance.usedUntilReset"
            : "settings.quota.balance.used",
          {
            credits: credits.format(used.isNegative() ? 0 : used.toNumber()),
            countdown,
          },
        );
    // 周期沿用服务账本的北京时间，不能随设备时区移动重置日。
    const dates = new Intl.DateTimeFormat(messages.locale(), {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
    period = t("settings.quota.period.range", {
      start: dates.format(usage.periodStart),
      end: dates.format(usage.periodEnd),
    });
  }
  const source =
    usage?.accountKind === "team_seat"
      ? "teamSeat"
      : usage?.accountKind === "team_free"
        ? "teamFree"
        : "individual";
  return (
    <SettingsGroup
      title={t("settings.quota.current.title")}
      action={
        <Button
          variant="outline"
          size="lg"
          className="h-8 shrink-0 gap-2 px-3"
          disabled={state.quotaLoading}
          onClick={() => {
            void personal.loadQuota();
          }}
        >
          <IconRefresh
            className={`size-4 ${state.quotaLoading ? "animate-spin" : ""}`}
          />
          {t("settings.quota.refresh")}
        </Button>
      }
    >
      {/* 分支顺序：没有数据时的加载态优先，其次错误，最后数据；刷新时有数据就原地保留。 */}
      {state.quotaLoading && !usage ? (
        <div
          role="status"
          className="flex min-h-24 items-center justify-center gap-2 text-sm text-muted-foreground"
        >
          <IconLoader2 className="size-4 animate-spin" />
          {t("settings.quota.loading")}
        </div>
      ) : state.quotaError ? (
        <div className="flex min-h-24 flex-col items-center justify-center gap-3 px-4 py-6 text-center">
          <IconAlertCircle className="size-5 text-muted-foreground" />
          <p role="alert" className="text-sm text-muted-foreground">
            {t(`settings.quota.errors.${state.quotaError}`)}
          </p>
          <Button
            variant="outline"
            size="lg"
            className="h-8 gap-2 px-3"
            onClick={() => {
              void personal.loadQuota();
            }}
          >
            <IconRefresh className="size-4" />
            {t("settings.quota.retry")}
          </Button>
        </div>
      ) : !usage ? null : (
        <>
          <SettingsRow
            title={t("settings.quota.balance.title")}
            description={balance}
            className={usage.exhausted ? "settings-row-attention" : undefined}
            action={
              <div className="text-right">
                <div className="text-sm font-semibold tabular-nums">
                  {credits.format(usage.availableCredits.toNumber())}
                </div>
                <div className="text-xs tabular-nums text-muted-foreground">
                  {t("settings.quota.balance.ofGranted", {
                    credits: credits.format(usage.grantedCredits.toNumber()),
                  })}
                </div>
              </div>
            }
            content={
              <div
                className="settings-meter"
                style={
                  {
                    "--settings-meter-value": `${ratio * 100}%`,
                    "--settings-meter-color": usage.exhausted
                      ? "var(--destructive)"
                      : ratio <= 0.15
                        ? "var(--warning)"
                        : "var(--primary)",
                  } as CSSProperties
                }
                role="meter"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(ratio * 100)}
                aria-label={t("settings.quota.balance.title")}
              >
                <span className="settings-meter-fill" />
              </div>
            }
          />
          <SettingsRow
            title={t("settings.quota.requests.title")}
            description={t("settings.quota.requests.description")}
            action={
              <span className="text-sm font-medium tabular-nums">
                {t(
                  "settings.quota.requests.value",
                  {
                    count: new Intl.NumberFormat(messages.locale()).format(
                      usage.requestCount,
                    ),
                  },
                  usage.requestCount,
                )}
              </span>
            }
          />
          <SettingsRow
            title={t("settings.quota.period.title")}
            description={t("settings.quota.period.description")}
            action={
              <span className="text-right text-sm tabular-nums">{period}</span>
            }
          />
          <SettingsRow
            title={t("settings.quota.source.title")}
            description={t(`settings.quota.source.${source}.description`)}
            action={
              <span className="text-sm font-medium">
                {t(`settings.quota.source.${source}.label`)}
              </span>
            }
          />
        </>
      )}
    </SettingsGroup>
  );
}
