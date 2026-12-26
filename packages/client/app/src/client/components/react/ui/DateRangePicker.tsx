import { useId, useState } from "react";
import { IconCalendar } from "@tabler/icons-react";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import {
  checkDateRange,
  DATE_RANGE_MAX_DAYS,
  DATE_RANGE_TIME_ZONE,
  dateRangeInstant,
  toCustomDateRange,
  type DateRange,
  type DateRangePreset,
} from "@/lib/date-range";
import { cn } from "@/lib/utils";
import { Button } from "./Button";
import { Field } from "./Field";
import { Input } from "./Input";
import { Popover, PopoverContent, PopoverTrigger } from "./Popover";

export interface DateRangePickerProps {
  value: DateRange;
  onValueChange(value: DateRange): void;
  /** 快捷档位，按给出的顺序排。 */
  presets: readonly DateRangePreset[];
  /** 自定义范围精确到哪一级，默认到天。 */
  precision?: "day" | "second";
  className?: string;
}

/** 时间范围选择：快捷档位点了就用，自定义起止填好后点「应用」。日期都按北京时间。 */
export function DateRangePicker({ className, ...props }: DateRangePickerProps) {
  const messages = useCoreMessages(),
    { t } = messages,
    [open, setOpen] = useState(false),
    { value, precision = "day" } = props;
  // 起止都在今年时不写年份，免得把同一行的其他筛选挤下去
  const thisYear = typeof value !== "string" && [value.start, value.end].every((text) => text.startsWith(`${new Date().getFullYear()}-`));
  const format = (text: string) =>
    messages.d(dateRangeInstant(text), {
      timeZone: DATE_RANGE_TIME_ZONE,
      ...(!thisYear && { year: "numeric" }),
      month: "numeric",
      day: "numeric",
      ...(precision === "second" && { hour: "2-digit", minute: "2-digit" }),
    });
  const label =
    typeof value === "string" ? t(`common.dateRange.${value}`) : `${format(value.start)} – ${format(value.end)}`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" className={cn("min-w-0 tabular-nums", className)} aria-label={`${t("common.dateRange.label")} ${label}`}>
          <IconCalendar />
          <span className="truncate">{label}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72" aria-label={t("common.dateRange.label")}>
        <DateRangeForm
          {...props}
          precision={precision}
          onValueChange={(next) => {
            setOpen(false);
            props.onValueChange(next);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

/** 弹层内容。随弹层打开重建，没应用的改动不留到下一次。 */
function DateRangeForm({ value, onValueChange, presets, precision }: Required<Omit<DateRangePickerProps, "className">>) {
  const { t } = useCoreMessages(),
    [draft, setDraft] = useState(() => toCustomDateRange(value, precision, Date.now())),
    problem = checkDateRange(draft),
    problemId = useId();
  const field = (name: "start" | "end") => (
    <Field compact label={t(`common.dateRange.${name}`)}>
      {(id) => (
        <Input
          id={id}
          // 输入框默认的 flex 让内部排布只占内容宽，日历图标靠不到右边
          className="block"
          type={precision === "day" ? "date" : "datetime-local"}
          step={precision === "day" ? undefined : 1}
          value={draft[name]}
          aria-invalid={problem !== null || undefined}
          aria-describedby={problem ? problemId : undefined}
          onChange={(event) => setDraft({ ...draft, [name]: event.target.value })}
        />
      )}
    </Field>
  );
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        // 弹层在 React 树里仍属于调用方：外面若也是表单，不拦住就会连它一起提交，用的还是旧范围
        event.stopPropagation();
        if (!problem) onValueChange(draft);
      }}
    >
      <div className="grid grid-cols-3 gap-1.5">
        {presets.map((preset) => (
          <Button
            key={preset}
            size="sm"
            variant={preset === value ? "secondary" : "ghost"}
            aria-pressed={preset === value}
            onClick={() => onValueChange(preset)}
          >
            {t(`common.dateRange.${preset}`)}
          </Button>
        ))}
      </div>
      <div className="flex flex-col gap-3 border-t border-border/60 pt-3">
        {field("start")}
        {field("end")}
        <div className="flex items-center justify-between gap-3">
          <p id={problemId} className={cn("text-xs", problem ? "text-destructive" : "text-muted-foreground")}>
            {problem
              ? t(`common.dateRange.problems.${problem}`, { days: DATE_RANGE_MAX_DAYS })
              : // 本机就在东八区时说了多余
                new Date().getTimezoneOffset() !== -480 && t("common.dateRange.timeZone")}
          </p>
          <Button type="submit" size="sm" className="shrink-0" disabled={problem !== null}>
            {t("common.dateRange.apply")}
          </Button>
        </div>
      </div>
    </form>
  );
}
