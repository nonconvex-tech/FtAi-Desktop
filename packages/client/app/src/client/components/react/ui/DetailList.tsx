import { useEffect, useRef, useState, type ReactNode } from "react";
import { IconCheck, IconCopy } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { cn } from "@/lib/utils";
import { IconButton } from "./IconButton";

/** 详情里的一组键值，两列排布，窄窗口改为一列。只放 {@link DetailItem}；没有内容可显示的组由调用方不画。 */
export function DetailList({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
      <dl className="grid gap-x-8 sm:grid-cols-2">{children}</dl>
    </section>
  );
}

/** 一项键值。没有值（空、null、false）时整项不显示；`copy` 给出时行尾带复制按钮，复制的是它而不是显示的文字。 */
export function DetailItem({
  label,
  wide,
  copy,
  children,
}: {
  label: string;
  /** 占满一行，用于长标识与说明原文。 */
  wide?: boolean;
  copy?: string;
  children: ReactNode;
}) {
  if (children === null || children === undefined || children === false || children === "") return null;
  return (
    <div
      className={cn(
        "flex min-h-8 min-w-0 items-center justify-between gap-4 border-b border-border/60 py-1 text-sm",
        wide && "sm:col-span-2",
      )}
    >
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 items-center gap-1 text-end tabular-nums">
        <span className="min-w-0 break-words">{children}</span>
        {copy && <CopyButton text={copy} />}
      </dd>
    </div>
  );
}

/** 复制按钮，成功后图标短暂变成对勾。 */
export function CopyButton({ text }: { text: string }) {
  const app = useApplication(),
    { t } = useCoreMessages(),
    [copied, setCopied] = useState(false),
    timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copy() {
    try {
      await app.content.copy(text);
    } catch {
      app.foundation.notices.showNotice("error", t("common.copyFailed"));
      return;
    }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  }
  return (
    <IconButton size="sm" aria-label={t(copied ? "common.copied" : "common.copy")} onClick={() => void copy()}>
      {copied ? <IconCheck /> : <IconCopy />}
    </IconButton>
  );
}
