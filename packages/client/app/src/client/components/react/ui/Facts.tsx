import type { ReactNode } from "react";

/** 卡片里并排的几格基本信息，标签在上、值在下；窄窗口改为逐行。放 {@link Fact}。 */
export function Facts({ children }: { children: ReactNode }) {
  return (
    <dl className="grid *:border-(--settings-card-divider) max-sm:*:not-first:border-t sm:grid-cols-3 sm:*:not-first:border-l">
      {children}
    </dl>
  );
}

export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 px-4 py-3">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      {/* 截断会裁掉溢出内容：内边距配等量负边距，给里面按钮的聚焦环留位置，文字位置不变。 */}
      <dd className="-mx-1 -mb-1 truncate p-1 text-sm font-medium tabular-nums text-foreground">
        {children}
      </dd>
    </div>
  );
}
