import { Button, Tooltip, TooltipContent, TooltipTrigger } from "@ftai/plugin-sdk/app";
import { IconChevronDown, IconChevronUp } from "@tabler/icons-react";
import { reportScale, yoy } from "../components/watchlist-financials.ts";
import { useState } from "react";
import type { FinancialReport } from "@ftai/market-data";
import { parseWatchlistNumber } from "../lib/watchlist-format.ts";
import { useMessages } from "./context.tsx";

const periods = [
  ["03-31", "q1"], ["06-30", "halfYear"], ["09-30", "q3"], ["12-31", "annual"],
] as const;

export function ReportMatrix({ reports, metric }: {
  reports: readonly FinancialReport[];
  metric: "net_profit" | "revenue";
}) {
  const messages = useMessages();
  const { t } = messages;
  const [end, setEnd] = useState<number>();
  const [expanded, setExpanded] = useState<number | null>(null);
  const byDate = new Map(reports.map(report => [report.reporting_period, report]));
  const years = [...new Set(reports.map(report => Number(report.reporting_period.slice(0, 4))))].sort((a, b) => b - a);
  const latest = [...byDate.keys()].sort().at(-1);
  if (!latest || !years.length) return null;
  const selected = end !== undefined && years.includes(end) ? end : years[0]!;
  const rows = Array.from({ length: Math.min(5, selected - years[years.length - 1]! + 1) }, (_, i) => {
    const year = selected - i;
    return { year, cells: periods.map(([suffix]) => {
      const date = year + "-" + suffix;
      const value = parseWatchlistNumber(byDate.get(date)?.[metric]);
      // 同比取完整数据中的上年同期，不能用可见范围内相邻的非空行代替。
      const growth = yoy(value, byDate.get((year - 1) + "-" + suffix)?.[metric]);
      return { date, value, growth };
    }) };
  });
  const scales = periods.map((_, i) => reportScale(rows.map(row => row.cells[i]!.value)));
  const largest = Math.max(...scales.map(scale => scale.maximum));
  const divisor = largest >= 1e12 ? 1e12 : largest >= 1e8 ? 1e8 : 1e4;
  const unit = divisor === 1e12 ? "trillions" : divisor === 1e8 ? "hundredMillions" : "tenThousands";
  const number = new Intl.NumberFormat(messages.locale(), { useGrouping: false, maximumFractionDigits: 2 });
  const percent = new Intl.NumberFormat(messages.locale(), {
    style: "percent", signDisplay: "exceptZero", minimumFractionDigits: 2, maximumFractionDigits: 2,
  });
  const unitLabel = t(`detail.aside.report.${unit}`);
  const formatCell = ({ date, value }: typeof rows[number]["cells"][number]) =>
    value === null ? t(date > latest ? "detail.aside.report.undisclosed" : "detail.placeholder") : number.format(value / divisor);
  const points = expanded === null ? [] : rows.map(row => ({ year: row.year, ...row.cells[expanded]! })).reverse();
  const lastReported = points.findLast(point => point.value !== null);
  const scale = expanded === null ? null : scales[expanded];
  return <div className="min-w-0 text-xs tabular-nums">
    <div className="mb-1 flex items-center justify-between text-muted-foreground">
      <span>{t("detail.aside.report.unit", { unit: unitLabel })}</span>
      <label className="flex items-center gap-1">
        {t("detail.aside.report.until")}
        <select value={selected} onChange={event => setEnd(Number(event.target.value))}
          className="rounded border border-border-subtle bg-background text-foreground">
          {years.map(year => <option key={year}>{year}</option>)}
        </select>
      </label>
    </div>
    <div className="overflow-x-auto">
      <table className="w-full border-collapse whitespace-nowrap text-right">
        <thead className="text-muted-foreground"><tr>
          <th scope="col" className="text-left font-normal">{t("detail.aside.report.year")}</th>
          {periods.map(([, type], i) => <th scope="col" key={type}
            className={expanded === i ? "bg-primary/10 text-market-report-accent" : ""}>
            <Button variant="ghost" size="xs" aria-expanded={expanded === i}
              className="w-full justify-end gap-0 px-0.5 font-normal"
              onClick={() => setExpanded(expanded === i ? null : i)}>
              {t(`detail.aside.reportType.${type}`)}
              {expanded === i ? <IconChevronUp /> : <IconChevronDown />}
            </Button>
          </th>)}
        </tr></thead>
        <tbody>{rows.map(({year,cells}) => <tr key={year} className="border-t border-border-subtle">
          <th scope="row" className="text-left font-normal text-muted-foreground">{year}</th>
          {cells.map((cell,i) => {
            const {date,value,growth} = cell;
            const content = <span tabIndex={growth === null ? undefined : 0} className="block px-0.5 py-1">
              {formatCell(cell)}
              {value !== null && <span aria-hidden="true" className="mt-0.5 block h-[3px] rounded-full bg-foreground/10">
                <span className="block h-full rounded-full bg-market-report-accent"
                  style={{ width: scales[i]!.length(value) * 100 + "%" }} />
              </span>}
            </span>;
            return <td key={date} className={expanded === i ? "bg-primary/10 text-market-report-accent" : ""}>
              {growth === null ? content : <Tooltip>
                <TooltipTrigger asChild>{content}</TooltipTrigger>
                <TooltipContent side="top">{t("detail.aside.report.yoy", { percent: percent.format(growth) })}</TooltipContent>
              </Tooltip>}
            </td>;
          })}
        </tr>)}</tbody>
      </table>
    </div>
    {expanded !== null && scale && <figure className="mt-1 border-t border-border-subtle pt-2">
      <figcaption className="flex items-center gap-2">
        <strong>{t(`detail.aside.reportType.${periods[expanded]![1]}`)} · {t(metric === "net_profit" ? "detail.aside.report.netProfit" : "detail.aside.report.revenue")}</strong>
        <span className="text-muted-foreground">{unitLabel}</span>
        <Button variant="ghost" size="xs" className="ml-auto" onClick={() => setExpanded(null)}>
          {t("detail.aside.report.collapse")}<IconChevronUp />
        </Button>
      </figcaption>
      <div className="overflow-x-auto">
        <div className="relative mt-6 grid auto-cols-fr grid-flow-col text-center" style={{minWidth: "max-content"}}>
          <div aria-hidden="true" className="absolute inset-x-0 top-0 h-24">
            {[0, 1/3, 2/3, 1].map(level => <div key={level} className="absolute inset-x-0 border-t border-border-subtle"
              style={{top: level * 100 + "%"}} />)}
            <div className="absolute inset-x-0 border-t border-foreground/25" style={{bottom: scale.baseline * 100 + "%"}} />
          </div>
          {points.map(point => {
            const value = point.value ?? 0;
            const height = scale.height(value);
            const bottom = scale.baseline - (value < 0 ? height : 0);
            return <div key={point.year} className="px-px">
              <div className="relative flex h-24 justify-center whitespace-nowrap">
                <span className="absolute w-2/5 max-w-10 bg-market-report-accent"
                  style={{height: height * 100 + "%", bottom: bottom * 100 + "%", opacity: point === lastReported ? 1 : 0.6,
                    borderRadius: value < 0 ? "0 0 4px 4px" : "4px 4px 0 0"}} />
                <span className="relative self-start" style={{top: (1 - bottom - (value < 0 ? 0 : height)) * 100 + "%", transform: value < 0 ? undefined : "translateY(-100%)"}}>
                  {formatCell(point)}
                </span>
              </div>
              <div className={scale.baseline ? "mt-5 text-muted-foreground" : "mt-1 text-muted-foreground"}>{point.year}</div>
            </div>;
          })}
        </div>
      </div>
    </figure>}
  </div>;
}
