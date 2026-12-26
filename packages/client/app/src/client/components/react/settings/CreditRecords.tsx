import { useEffect, useState } from "react";
import { useStore } from "zustand";
import { IconAlertCircle, IconRefresh } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { formatCredits, formatExactCredits, formatFullCredits, formatSignedCredits } from "@/lib/credits";
import { DATE_RANGE_TIME_ZONE, type DateRangePreset } from "@/lib/date-range";
import type { CreditExpense, CreditIncome, CreditRecord } from "@/services/credit-records";
import {
  createCreditRecords,
  type CreditDirectionFilter,
  type CreditRecordsReader,
  type CreditSourceFilter,
} from "@/stores/react/credit-records";
import { RecordDialog, type RecordDetail } from "./RecordDialog";
import { RecordList, RecordRow } from "./RecordList";
import { Button } from "../ui/Button";
import { DateRangePicker } from "../ui/DateRangePicker";
import { DetailItem, DetailList } from "../ui/DetailList";
import { EmptyState } from "../ui/EmptyState";
import { Fact, Facts } from "../ui/Facts";
import { SegmentedControl } from "../ui/SegmentedControl";
import { Select } from "../ui/Select";
import { Skeleton } from "../ui/Skeleton";

const RANGES: DateRangePreset[] = ["today", "last7Days", "last30Days"];
const DIRECTIONS: CreditDirectionFilter[] = ["expense", "income", "all"];
const SOURCES: CreditSourceFilter[] = ["all", "desktop", "platform", "api_key"];
const TIME = { timeZone: DATE_RANGE_TIME_ZONE, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" } as const;
const DAY = { timeZone: DATE_RANGE_TIME_ZONE, year: "numeric", month: "numeric", day: "numeric" } as const;

type Messages = ReturnType<typeof useCoreMessages>;

/** 模型名或到账类型。 */
const recordTitle = (record: CreditRecord, { t }: Messages) =>
  record.direction === "expense"
    ? (record.model ?? t("settings.usageRecords.unknownModel"))
    : t(`settings.usageRecords.incomeType.${record.type ?? "other"}`);

/** `showTokens`：列表有没有用量列，没有时不留位置。 */
function CreditRecordRow({ record, showTokens, onOpen }: { record: CreditRecord; showTokens: boolean; onOpen(): void }) {
  const messages = useCoreMessages(),
    { t, n } = messages,
    locale = messages.locale();
  const time = messages.d(record.occurredAt, TIME),
    expense = record.direction === "expense" ? record : null,
    income = record.direction === "income" ? record : null;
  const input = expense && n(expense.inputTokens ?? 0),
    output = expense && n(expense.outputTokens ?? 0),
    cached = expense?.cachedInputTokens
      ? t("settings.usageRecords.cachedInputTokens", { count: n(expense.cachedInputTokens) })
      : null,
    tokens = expense && {
      value: `${input} / ${output}`,
      note: cached,
      inline: [t("settings.usageRecords.tokens", { input, output }), cached].filter(Boolean).join(" · "),
    };
  return (
    <RecordRow
      title={recordTitle(record, messages)}
      subject={expense?.subject?.name}
      facts={
        expense
          ? [time, expense.source && t(`settings.usageRecords.source.${expense.source}`), expense.apiKeyName]
          : [
              time,
              income!.group && t(`settings.usageRecords.group.${income!.group}`),
              income!.available &&
                t("settings.usageRecords.available", { credits: formatCredits(income!.available, locale) }),
              income!.expiresAt && t("settings.usageRecords.expires", { date: messages.d(income!.expiresAt, DAY) }),
            ]
      }
      cells={showTokens ? [tokens] : []}
      amount={{
        text: formatSignedCredits(record.credits, locale),
        full: formatFullCredits(record.credits, locale),
        income: record.credits.isPositive() && !record.credits.isZero(),
      }}
      onOpen={onOpen}
    />
  );
}

function ExpenseDetail({ record }: { record: CreditExpense }) {
  const messages = useCoreMessages(),
    { t, n } = messages,
    count = (value: number | null) => value !== null && n(value);
  return (
    <>
      <DetailList title={t("settings.usageRecords.detail.request")}>
        <DetailItem label={t("settings.usageRecords.source.label")}>
          {record.source && t(`settings.usageRecords.source.${record.source}`)}
        </DetailItem>
        <DetailItem label={t("settings.usageRecords.detail.apiKey")}>{record.apiKeyName}</DetailItem>
        {record.subject && (
          <DetailItem wide label={t(`settings.usageRecords.detail.${record.subject.kind}`)}>
            {record.subject.name}
          </DetailItem>
        )}
        <DetailItem wide label={t("settings.usageRecords.detail.requestId")} copy={record.requestId ?? undefined}>
          {record.requestId}
        </DetailItem>
      </DetailList>
      <DetailList title={t("settings.usageRecords.detail.usage")}>
        <DetailItem label={t("settings.usageRecords.detail.input")}>{count(record.inputTokens)}</DetailItem>
        <DetailItem label={t("settings.usageRecords.detail.cachedInput")}>{!!record.cachedInputTokens && n(record.cachedInputTokens)}</DetailItem>
        <DetailItem label={t("settings.usageRecords.detail.output")}>{count(record.outputTokens)}</DetailItem>
      </DetailList>
      {record.deductions.length > 0 && (
        <DetailList title={t("settings.usageRecords.detail.deductions")}>
          {record.deductions.map(({ group, credits }) => (
            <DetailItem key={group} label={t(`settings.usageRecords.group.${group}`)}>
              {formatExactCredits(credits, messages.locale())}
            </DetailItem>
          ))}
        </DetailList>
      )}
    </>
  );
}

function IncomeDetail({ record }: { record: CreditIncome }) {
  const messages = useCoreMessages(),
    { t } = messages;
  return (
    <DetailList title={t("settings.usageRecords.detail.credits")}>
      <DetailItem label={t("settings.usageRecords.detail.group")}>
        {record.group && t(`settings.usageRecords.group.${record.group}`)}
      </DetailItem>
      <DetailItem label={t("settings.usageRecords.detail.available")}>
        {record.available && formatExactCredits(record.available, messages.locale())}
      </DetailItem>
      <DetailItem label={t("settings.usageRecords.detail.expiresAt")}>
        {record.expiresAt && messages.d(record.expiresAt, { ...DAY, hour: "2-digit", minute: "2-digit" })}
      </DetailItem>
    </DetailList>
  );
}

/**
 * 「使用记录」二级页的内容，只在登录后渲染；页面外壳与「刷新」由账户页给出。换登录主体时由调用方换 key 重建，
 * `revision` 变了就按当前筛选从第一页重读。
 */
export function CreditRecords({ revision }: { revision: number }) {
  const services = useApplication().personalSettings!.services.creditRecords,
    [reader, setReader] = useState<CreditRecordsReader | null>(null);
  useEffect(() => {
    const value = createCreditRecords(services);
    setReader(value);
    return () => value.dispose();
  }, [services]);
  return reader && <CreditRecordsBody reader={reader} revision={revision} />;
}

function CreditRecordsBody({ reader, revision }: { reader: CreditRecordsReader; revision: number }) {
  const messages = useCoreMessages(),
    { t } = messages,
    { range, direction, source, records, hasMore, loading, error, overview } = useStore(reader.store),
    [opened, setOpened] = useState<CreditRecord | null>(null);
  useEffect(() => {
    void reader.reload();
  }, [reader, revision]);
  const stat = (value: (data: Exclude<typeof overview, string | null>) => string) =>
    overview === "loading" ? <Skeleton className="my-1 h-3 w-16" /> : typeof overview === "object" && overview ? value(overview) : "—";
  const detail = (record: CreditRecord): RecordDetail => ({
    title: recordTitle(record, messages),
    time: record.occurredAt,
    amount: { text: formatFullCredits(record.credits, messages.locale()), income: record.direction === "income" },
    children: record.direction === "expense" ? <ExpenseDetail record={record} /> : <IncomeDetail record={record} />,
  });
  return (
    <>
      <RecordList
        filters={
          <div className="flex flex-wrap items-center gap-2">
            <DateRangePicker value={range} presets={RANGES} onValueChange={(value) => void reader.setFilter({ range: value })} />
            <SegmentedControl
              label={t("settings.usageRecords.direction.label")}
              value={direction}
              options={DIRECTIONS.map((value) => ({ value, label: t(`settings.usageRecords.direction.${value}`) }))}
              onValueChange={(value) => void reader.setFilter({ direction: value })}
            />
            {direction === "expense" && (
              <Select
                className="w-32"
                aria-label={t("settings.usageRecords.source.label")}
                value={source}
                options={SOURCES.map((value) => ({ value, label: t(`settings.usageRecords.source.${value}`) }))}
                onValueChange={(value) => void reader.setFilter({ source: value as CreditSourceFilter })}
              />
            )}
          </div>
        }
        stats={
          overview && (
            <Facts>
              <Fact label={t("settings.usageRecords.stats.credits")}>
                {stat(({ credits }) => formatCredits(credits, messages.locale()))}
              </Fact>
              <Fact label={t("settings.usageRecords.stats.requests")}>
                {stat(({ requests }) => t("settings.usageRecords.stats.requestsValue", { count: messages.n(requests) }, requests))}
              </Fact>
            </Facts>
          )
        }
        columns={{
          cells: direction === "income" ? [] : [t("settings.usageRecords.columns.tokens")],
          amount: t("settings.usageRecords.columns.credits"),
        }}
        rows={records && records.map((record) => (
          <CreditRecordRow key={record.id} record={record} showTokens={direction !== "income"} onOpen={() => setOpened(record)} />
        ))}
        empty={t(`settings.usageRecords.empty.${direction}`)}
        problem={
          error && (
            <EmptyState
              className="min-h-48"
              tone="destructive"
              icon={<IconAlertCircle />}
              title={t(`settings.usageRecords.errors.${error}`)}
              action={
                <Button variant="outline" onClick={() => void reader.reload()}>
                  <IconRefresh />
                  {t("common.retry")}
                </Button>
              }
            />
          )
        }
        moreProblem={error ? t(`settings.usageRecords.errors.${error}`) : undefined}
        hasMore={hasMore}
        loading={loading}
        onLoadMore={() => void reader.loadMore()}
      />
      <RecordDialog record={opened} detail={detail} onClose={() => setOpened(null)} />
    </>
  );
}
