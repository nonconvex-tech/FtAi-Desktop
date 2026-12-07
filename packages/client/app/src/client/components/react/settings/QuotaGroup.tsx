import { useEffect, type CSSProperties } from "react";
import { useStore } from "zustand";
import { IconAlertCircle, IconLoader2, IconRefresh } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { SettingsGroup } from "./SettingsGroup";
import { Button } from "../ui/Button";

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
    // 周期沿用服务账本的北京时间，不能随设备时区移动重置日；统一按 YYYY/MM/DD 紧凑呈现以适配三等分统计栏。
    const dateParts = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const formatQuotaDate = (value: Date) => {
      const parts = Object.fromEntries(
        dateParts.formatToParts(value).map((part) => [part.type, part.value]),
      );
      return `${parts.year}/${parts.month}/${parts.day}`;
    };
    period = t("settings.quota.period.range", {
      start: formatQuotaDate(usage.periodStart),
      end: formatQuotaDate(usage.periodEnd),
    });
  }
  const source =
    usage?.accountKind === "team_seat"
      ? "teamSeat"
      : usage?.accountKind === "team_free"
        ? "teamFree"
        : "individual";
  const refreshButton = (
    <Button
      variant="outline"
      size="sm"
      className="h-8 shrink-0 gap-1.5 px-3"
      disabled={state.quotaLoading}
      onClick={() => {
        void personal.loadQuota();
      }}
    >
      <IconRefresh
        className={`size-3.5 ${state.quotaLoading ? "animate-spin" : ""}`}
      />
      {t("settings.quota.refresh")}
    </Button>
  );
  return (
    <SettingsGroup
      title={t("settings.quota.current.title")}
      // 有额度数据时把「刷新」收入卡片右上角与主指标同行，加载或错误态保留在分组头部。
      action={!usage ? refreshButton : undefined}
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
            size="sm"
            className="h-8 gap-2 px-3"
            onClick={() => {
              void personal.loadQuota();
            }}
          >
            <IconRefresh className="size-3.5" />
            {t("settings.quota.retry")}
          </Button>
        </div>
      ) : !usage ? null : (
        <>
          <div
            className={`settings-quota-hero${usage.exhausted ? " settings-row-attention" : ""}`}
          >
            <div className="settings-quota-top">
              <div className="min-w-0">
                <div className="settings-quota-label">
                  {t("settings.quota.balance.title")}
                </div>
                <div className="settings-quota-figures">
                  <span className="settings-quota-number">
                    {credits.format(usage.availableCredits.toNumber())}
                  </span>
                  <span className="settings-quota-total">
                    {t("settings.quota.balance.ofGranted", {
                      credits: credits.format(usage.grantedCredits.toNumber()),
                    })}
                  </span>
                </div>
              </div>
              {refreshButton}
            </div>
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
            {balance && <p className="settings-quota-caption">{balance}</p>}
          </div>
          <div className="settings-quota-stats">
            <div className="settings-quota-stat">
              <span className="settings-quota-stat-label">
                {t("settings.quota.requests.title")}
              </span>
              <span className="settings-quota-stat-value">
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
            </div>
            <div className="settings-quota-stat">
              <span className="settings-quota-stat-label">
                {t("settings.quota.period.title")}
              </span>
              <span className="settings-quota-stat-value">{period}</span>
            </div>
            <div className="settings-quota-stat">
              <span className="settings-quota-stat-label">
                {t("settings.quota.source.title")}
              </span>
              <span className="settings-quota-stat-value">
                {t(`settings.quota.source.${source}.label`)}
              </span>
            </div>
          </div>
        </>
      )}
    </SettingsGroup>
  );
}
