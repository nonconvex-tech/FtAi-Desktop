import { useState, type ReactNode } from "react";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { DATE_RANGE_TIME_ZONE } from "@/lib/date-range";
import { cn } from "@/lib/utils";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/Dialog";

export interface RecordDetail {
  title: string;
  /** 标题后的状态标记。 */
  badge?: ReactNode;
  time: Date;
  /** 完整精度的金额；不涉及金额时不给。 */
  amount?: { text: string; income: boolean } | null;
  /** 分组的键值，放 `DetailList`。 */
  children: ReactNode;
}

/** 单条记录的详情弹窗。`record` 为 null 时关闭；`detail` 把一条记录换成要显示的内容。 */
export function RecordDialog<T>({
  record,
  detail,
  onClose,
}: {
  record: T | null;
  detail(record: T): RecordDetail;
  onClose(): void;
}) {
  const messages = useCoreMessages(),
    // 关闭动画期间继续显示刚才那条，不先变成空白
    [shown, setShown] = useState(record);
  if (record !== null && record !== shown) setShown(record);
  const view = shown === null ? null : detail(shown);
  return (
    <Dialog open={record !== null} onOpenChange={(open) => !open && onClose()}>
      {view && (
        <DialogContent size="lg" className="gap-5">
          <div className="flex flex-col gap-1 pe-8">
            <div className="flex min-w-0 items-center gap-2">
              <DialogTitle className="min-w-0 break-words text-base leading-6">{view.title}</DialogTitle>
              {view.badge}
            </div>
            <DialogDescription className="text-xs tabular-nums">
              {messages.d(view.time, {
                timeZone: DATE_RANGE_TIME_ZONE,
                year: "numeric",
                month: "numeric",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
              })}
            </DialogDescription>
            {view.amount && (
              <p className={cn("mt-2 text-2xl font-semibold tracking-tight tabular-nums", view.amount.income && "text-success")}>
                {view.amount.text}
              </p>
            )}
          </div>
          {view.children}
        </DialogContent>
      )}
    </Dialog>
  );
}
