import { cn, Skeleton as BaseSkeleton, Spinner as BaseSpinner } from "@ftai/plugin-sdk/app";
import { useMessages } from "./context.tsx";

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
          <BaseSkeleton
            className={cn(
              "h-3 motion-reduce:animate-none",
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
      <BaseSpinner size={label ? "sm" : "md"} />
      <span className={label ? undefined : "sr-only"}>
        {label ?? t("detail.loading")}
      </span>
    </div>
  );
}
