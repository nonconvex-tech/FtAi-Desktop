import { IconLoader2 } from "@tabler/icons-react";
import { useMessages } from "./context.tsx";

/** 原模板的类合并语义：基础 class、条件 class 与状态数组按序组合。 */
export function cn(...values: unknown[]): string {
  return values
    .flatMap((value) =>
      Array.isArray(value)
        ? cn(...value)
        : typeof value === "string"
          ? value
          : value && typeof value === "object"
            ? Object.entries(value)
                .filter(([, on]) => on)
                .map(([key]) => key)
            : [],
    )
    .join(" ");
}
/**
 * 数据块加载中的骨架条：条数取数据到达后的大致行数，原地替换时版面不跳；每行 20px，与资料区 leading-4 + 上下 2px 的行节奏一致。
 * 只有末行缩短（多于一行时），「正在加载…」只给读屏；系统开启「减少动态效果」时骨架条不闪动。
 */
export function Skeleton({
  rows = 3,
  className = "",
}: {
  rows?: number;
  className?: string;
}) {
  const { t } = useMessages();
  return (
    <div role="status" className={className}>
      <span className="sr-only">{t("detail.loading")}</span>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex h-5 items-center" aria-hidden="true">
          <div
            className={cn(
              "h-3 animate-pulse rounded-sm bg-muted motion-reduce:animate-none",
              i === rows - 1 && rows > 1 ? "w-2/3" : "w-full",
            )}
          />
        </div>
      ))}
    </div>
  );
}
/**
 * 加载中的转圈图标，用于画不出内容形状的地方：图表区，以及只有一行提示的整页列表、证券搜索与资讯续载。
 * 不传 label 时只有图标、「正在加载…」只给读屏；传 label 时图标后跟这行文案。对齐与字号由调用方给出。
 */
export function Spinner({
  label,
  className = "",
}: {
  label?: string;
  className?: string;
}) {
  const { t } = useMessages();
  return (
    <div
      role="status"
      className={cn("flex items-center gap-1.5 text-muted-foreground", className)}
    >
      <IconLoader2
        className={cn(
          "shrink-0 animate-spin motion-reduce:animate-none",
          label ? "size-3.5" : "size-5",
        )}
        aria-hidden="true"
      />
      <span className={cn({ "sr-only": !label })}>
        {label ?? t("detail.loading")}
      </span>
    </div>
  );
}
