import type { ReactNode } from "react";

/** 卡片里并排的几格基本信息，标签在上、值在下，各格等宽；窄窗口改为逐行。放 {@link Fact}。 */
export function Facts({ children }: { children: ReactNode }) {
  return (
    <dl className="grid *:border-(--settings-card-divider) max-sm:*:not-first:border-t sm:auto-cols-fr sm:grid-flow-col sm:*:not-first:border-l">
      {children}
    </dl>
  );
}

/** `hint` 是标签后的补充说明，如统计的时间口径。 */
export function Fact({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="min-w-0 px-4 py-3">
      <dt className="truncate text-xs text-muted-foreground">
        {label}
        {hint && <span className="ms-1.5">{hint}</span>}
      </dt>
      {/* 截断会裁掉溢出内容：内边距配等量负边距，给里面按钮的聚焦环留位置，文字位置不变。 */}
      <dd className="-mx-1 -mb-1 truncate p-1 text-sm font-medium tabular-nums text-foreground">
        {children}
      </dd>
    </div>
  );
}
