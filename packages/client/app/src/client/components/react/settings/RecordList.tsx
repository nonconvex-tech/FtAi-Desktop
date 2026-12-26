import type { ReactNode } from "react";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { cn } from "@/lib/utils";
import { SettingsGroup } from "./SettingsGroup";
import { Button } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";
import { LoadingRow } from "../ui/LoadingRow";
import { Notice } from "../ui/Notice";
import { RowFrame } from "../ui/RowFrame";
import { Spinner } from "../ui/Spinner";

/** 中间列与金额列等宽，各行才对得齐；窄窗口放不下时收起中间列，内容改写进第二行。 */
const CELL = "w-28 shrink-0 text-end max-sm:hidden";
const AMOUNT = "w-24 shrink-0 text-end";

export interface RecordListProps {
  /** 筛选栏，排在列表上方。 */
  filters: ReactNode;
  /** 列表顶部的统计，放 `Facts`；不适用时不给。 */
  stats?: ReactNode;
  /** 中间几列与金额列的列名；不给时不画表头。 */
  columns?: { cells: readonly string[]; amount: string };
  /** 每条一个 {@link RecordRow}；null 表示第一页还没读到。 */
  rows: readonly ReactNode[] | null;
  empty: string;
  /** 第一页读取失败时整块显示的内容。 */
  problem?: ReactNode;
  /** 接着往下读时的失败原因，显示在列表之后，已读到的保留。 */
  moreProblem?: string;
  hasMore: boolean;
  loading: boolean;
  onLoadMore(): void;
}

/** 记录列表：筛选栏、统计、表头、各行与「加载更多」。各处的使用记录共用这一套版式。 */
export function RecordList({ filters, stats, columns, rows, empty, problem, moreProblem, hasMore, loading, onLoadMore }: RecordListProps) {
  const { t } = useCoreMessages();
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2">{filters}</div>
      <SettingsGroup>
        {stats}
        {rows?.length
          ? columns && (
              <div className="flex items-center gap-4 px-4 py-2 text-xs text-muted-foreground max-sm:hidden" aria-hidden="true">
                <span className="flex-1" />
                {columns.cells.map((label, index) => (
                  <span key={index} className={CELL}>
                    {label}
                  </span>
                ))}
                <span className={AMOUNT}>{columns.amount}</span>
              </div>
            )
          : null}
        {rows?.length ? (
          rows
        ) : rows ? (
          <EmptyState className="min-h-48" title={empty} />
        ) : (
          (problem ?? <LoadingRow className="min-h-48" label={t("common.records.loading")} />)
        )}
      </SettingsGroup>
      {rows && hasMore && (
        <div>
          {moreProblem ? (
            <Notice
              tone="danger"
              title={moreProblem}
              action={
                <Button variant="outline" onClick={onLoadMore}>
                  {t("common.retry")}
                </Button>
              }
            />
          ) : (
            <Button variant="outline" disabled={loading} onClick={onLoadMore}>
              {loading && <Spinner />}
              {t("common.records.more")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export interface RecordCell {
  value: string;
  /** 第二行的补充。 */
  note?: string | null;
  /** 窄窗口里没有表头，写进第二行时用的完整说法。 */
  inline: string;
}

export interface RecordRowProps {
  title: string;
  /** 标题后的状态标记。 */
  badge?: ReactNode;
  /** 标题后的次要文字，放不下时先截它。 */
  subject?: string | null;
  /** 第二行的几项说明，空的不显示。 */
  facts: readonly (string | null | undefined | false)[];
  /** 与表头对应的中间几列；这一行没有时给 null，位置留空。 */
  cells?: readonly (RecordCell | null)[];
  /** `text` 是列表上的写法，`full` 悬停时显示完整数值；收入用绿色。 */
  amount?: { text: string; full: string; income: boolean } | null;
  onOpen(): void;
}

/** 一条记录，整行点开详情。 */
export function RecordRow({ title, badge, subject, facts, cells = [], amount, onOpen }: RecordRowProps) {
  const texts = facts.filter(Boolean);
  return (
    <RowFrame as="button" className="gap-4" onClick={onOpen}>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium">{title}</span>
          {badge}
          {/* 从零宽长到剩余空间：放不下时先截它，标题保持完整。 */}
          {subject && <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{subject}</span>}
        </div>
        <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
          {texts.join(" · ")}
          {cells.some(Boolean) && (
            <span className="sm:hidden">
              {texts.length > 0 && " · "}
              {cells.flatMap((cell) => (cell ? [cell.inline] : [])).join(" · ")}
            </span>
          )}
        </div>
      </div>
      {cells.map((cell, index) => (
        <div key={index} className={cn(CELL, "tabular-nums")}>
          <div className="truncate text-sm">{cell?.value}</div>
          {cell?.note && <div className="mt-0.5 truncate text-xs text-muted-foreground">{cell.note}</div>}
        </div>
      ))}
      <span
        className={cn(AMOUNT, "truncate text-sm font-medium tabular-nums", amount?.income && "text-success")}
        title={amount?.full}
      >
        {amount?.text}
      </span>
    </RowFrame>
  );
}
