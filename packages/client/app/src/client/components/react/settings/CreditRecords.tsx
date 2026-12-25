import { useEffect, useState } from "react";
import { useStore } from "zustand";
import { IconAlertCircle, IconRefresh } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { formatCredits, formatSignedCredits } from "@/lib/credits";
import type { CreditRecord } from "@/services/credit-records";
import {
  createCreditRecords,
  CREDIT_RECORDS_DAYS,
  type CreditDirectionFilter,
  type CreditRecordsReader,
  type CreditSourceFilter,
} from "@/stores/react/credit-records";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";
import { Button } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";
import { LoadingRow } from "../ui/LoadingRow";
import { Notice } from "../ui/Notice";
import { SegmentedControl } from "../ui/SegmentedControl";
import { Select } from "../ui/Select";
import { Spinner } from "../ui/Spinner";

const DIRECTIONS: CreditDirectionFilter[] = ["expense", "income", "all"];
const SOURCES: CreditSourceFilter[] = ["all", "desktop", "platform", "api_key"];

function CreditRecordRow({ record }: { record: CreditRecord }) {
  const messages = useCoreMessages(),
    { t } = messages,
    locale = messages.locale();
  // 列表只有最近一个月，发生时间不写年份；有效期可能跨年，写全。
  const facts: (string | null | false)[] = [
    messages.d(record.occurredAt, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }),
  ];
  if (record.direction === "expense") {
    facts.unshift(
      record.source && t(`settings.usageRecords.source.${record.source}`),
      record.apiKeyName,
    );
    if (record.inputTokens !== null)
      facts.push(t("settings.usageRecords.inputTokens", { count: messages.n(record.inputTokens) }));
    if (record.cachedInputTokens)
      facts.push(t("settings.usageRecords.cachedInputTokens", { count: messages.n(record.cachedInputTokens) }));
    if (record.outputTokens !== null)
      facts.push(t("settings.usageRecords.outputTokens", { count: messages.n(record.outputTokens) }));
  } else {
    facts.unshift(record.group && t(`settings.usageRecords.group.${record.group}`));
    facts.push(
      record.available && t("settings.usageRecords.available", { credits: formatCredits(record.available, locale) }),
      record.expiresAt &&
        t("settings.usageRecords.expires", {
          date: messages.d(record.expiresAt, { year: "numeric", month: "numeric", day: "numeric" }),
        }),
    );
  }
  return (
    <SettingsRow
      title={
        record.direction === "expense"
          ? (record.model ?? t("settings.usageRecords.unknownModel"))
          : t(`settings.usageRecords.incomeType.${record.type ?? "other"}`)
      }
      titleSuffix={
        record.direction === "expense" &&
        record.subject && (
          // 从零宽长到剩余空间：放不下时先截对话标题，模型名保持完整。
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{record.subject}</span>
        )
      }
      description={facts.filter(Boolean).join(" · ")}
      action={
        // 界面上最多两位小数，悬停看完整数值。
        <span className="text-sm font-medium tabular-nums" title={record.credits.toString()}>
          {formatSignedCredits(record.credits, locale)}
        </span>
      }
    />
  );
}

/**
 * 「使用记录」二级页的内容，只在登录后渲染；页面外壳与「刷新」由账户页给出。换登录主体时由调用方换 key 重建，
 * `revision` 变了就按当前筛选从第一页重读。
 */
export function CreditRecords({ revision }: { revision: number }) {
  const load = useApplication().personalSettings!.services.creditRecords,
    [reader, setReader] = useState<CreditRecordsReader | null>(null);
  useEffect(() => {
    const value = createCreditRecords(load);
    setReader(value);
    return () => value.dispose();
  }, [load]);
  return reader && <CreditRecordsBody reader={reader} revision={revision} />;
}

function CreditRecordsBody({ reader, revision }: { reader: CreditRecordsReader; revision: number }) {
  const { t } = useCoreMessages(),
    { direction, source, records, hasMore, loading, error } = useStore(reader.store);
  useEffect(() => {
    void reader.reload();
  }, [reader, revision]);
  return (
    <>
      <SettingsGroup
        title={t("settings.usageRecords.range", { days: CREDIT_RECORDS_DAYS })}
        action={
          <>
            {direction === "expense" && (
              <Select
                className="w-32"
                aria-label={t("settings.usageRecords.source.label")}
                value={source}
                options={SOURCES.map((value) => ({ value, label: t(`settings.usageRecords.source.${value}`) }))}
                onValueChange={(value) => void reader.setSource(value as CreditSourceFilter)}
              />
            )}
            <SegmentedControl
              label={t("settings.usageRecords.direction.label")}
              value={direction}
              options={DIRECTIONS.map((value) => ({ value, label: t(`settings.usageRecords.direction.${value}`) }))}
              onValueChange={(value) => void reader.setDirection(value)}
            />
          </>
        }
      >
        {records?.length ? (
          records.map((record) => <CreditRecordRow key={record.id} record={record} />)
        ) : records ? (
          <EmptyState
            className="min-h-48"
            title={t(`settings.usageRecords.empty.${direction}`, { days: CREDIT_RECORDS_DAYS })}
          />
        ) : error ? (
          <EmptyState
            className="min-h-48"
            tone="destructive"
            icon={<IconAlertCircle />}
            title={t(`settings.usageRecords.errors.${error}`)}
            action={
              <Button variant="outline" onClick={() => void reader.reload()}>
                <IconRefresh />
                {t("settings.usageRecords.retry")}
              </Button>
            }
          />
        ) : (
          <LoadingRow className="min-h-48" label={t("settings.usageRecords.loading")} />
        )}
      </SettingsGroup>
      {records && hasMore && (
        <SettingsGroup variant="plain">
          {error ? (
            <Notice
              tone="danger"
              title={t(`settings.usageRecords.errors.${error}`)}
              action={
                <Button variant="outline" onClick={() => void reader.loadMore()}>
                  {t("settings.usageRecords.retry")}
                </Button>
              }
            />
          ) : (
            <Button variant="outline" disabled={loading} onClick={() => void reader.loadMore()}>
              {loading && <Spinner />}
              {t("settings.usageRecords.more")}
            </Button>
          )}
        </SettingsGroup>
      )}
    </>
  );
}
