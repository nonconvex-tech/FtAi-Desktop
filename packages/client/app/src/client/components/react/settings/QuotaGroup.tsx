import { useEffect } from "react";
import { useStore } from "zustand";
import { IconAlertCircle, IconListDetails, IconRefresh } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { cn } from "@/lib/utils";
import { SettingsGroup } from "./SettingsGroup";
import { Button } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";
import { Fact, Facts } from "../ui/Facts";
import { Progress } from "../ui/Progress";
import { Spinner } from "../ui/Spinner";

/** 账户页的本周期额度分组；只在登录后渲染，未登录的引导由账户行负责。 */
export function QuotaGroup({ onOpenRecords }: { onOpenRecords(): void }) {
  const app = useApplication(),
    personal = app.personalSettings!,
    state = useStore(personal.store),
    account = useStore(app.identity, (state) => state.account),
    messages = useCoreMessages(),
    { t } = messages;
  const userId = account?.user?.id,
    companyId = account?.user?.activeCompanyId;
  // 用户或公司变了就重取额度
  useEffect(() => {
    void personal.loadQuota();
    return () => personal.cancelQuota();
  }, [personal, userId, companyId]);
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
  const refreshButton = (label: string) => (
    <Button
      variant="outline"
      disabled={state.quotaLoading}
      onClick={() => {
        void personal.loadQuota();
      }}
    >
      {state.quotaLoading ? <Spinner /> : <IconRefresh />}
      {label}
    </Button>
  );
  const recordsButton = (
    <Button variant="outline" onClick={onOpenRecords}>
      <IconListDetails />
      {t("settings.usageRecords.title")}
    </Button>
  );
  return (
    <SettingsGroup
      title={t("settings.quota.current.title")}
      // 有额度数据时把操作收入卡片右上角与主指标同行，加载或错误态保留在分组头部。
      action={!usage && <>{recordsButton}{refreshButton(t("settings.quota.refresh"))}</>}
    >
      {/* 分支顺序：没有数据时的加载态优先，其次错误，最后数据；刷新时有数据就原地保留。 */}
      {state.quotaLoading && !usage ? (
        <div
          role="status"
          className="flex min-h-24 items-center justify-center gap-2 text-sm text-muted-foreground"
        >
          <Spinner size="md" />
          {t("settings.quota.loading")}
        </div>
      ) : state.quotaError ? (
        <EmptyState
          icon={<IconAlertCircle />}
          title={<span role="alert">{t(`settings.quota.errors.${state.quotaError}`)}</span>}
          action={refreshButton(t("settings.quota.retry"))}
        />
      ) : !usage ? null : (
        <>
          <div
            className={cn(
              "flex flex-col gap-3 p-4",
              usage.exhausted && "bg-warning/10",
            )}
          >
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <div className="text-xs text-muted-foreground">
                  {t("settings.quota.balance.title")}
                </div>
                <div className="mt-1 flex flex-wrap items-baseline gap-1.5 tabular-nums">
                  <span className="text-[1.625rem] leading-8 font-semibold tracking-tight text-foreground">
                    {credits.format(usage.availableCredits.toNumber())}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {t("settings.quota.balance.ofGranted", {
                      credits: credits.format(usage.grantedCredits.toNumber()),
                    })}
                  </span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {recordsButton}
                {refreshButton(t("settings.quota.refresh"))}
              </div>
            </div>
            <Progress
              role="meter"
              value={ratio}
              tone={usage.exhausted ? "danger" : ratio <= 0.15 ? "warning" : "primary"}
              label={t("settings.quota.balance.title")}
            />
            {balance && <p className="text-xs text-muted-foreground">{balance}</p>}
          </div>
          <Facts>
            <Fact label={t("settings.quota.requests.title")}>
              {t(
                "settings.quota.requests.value",
                {
                  count: new Intl.NumberFormat(messages.locale()).format(
                    usage.requestCount,
                  ),
                },
                usage.requestCount,
              )}
            </Fact>
            <Fact label={t("settings.quota.period.title")}>{period}</Fact>
            <Fact label={t("settings.quota.source.title")}>
              {t(`settings.quota.source.${source}.label`)}
            </Fact>
          </Facts>
        </>
      )}
    </SettingsGroup>
  );
}
