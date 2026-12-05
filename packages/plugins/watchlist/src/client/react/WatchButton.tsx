import {
  Button,
  IconButton,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@ftai/plugin-sdk/app";
import { IconCheck, IconLoader2, IconPlus, IconX } from "@tabler/icons-react";
import { useMessages, useRuntimeSelector } from "./context.tsx";
import { shallowEqual } from "./store-selector.ts";
import { cn } from "./status.tsx";

/**
 * 加/删自选的按钮，搜索结果、详情右栏标题、相关股票三处共用。
 * 未加入：主色描边「＋ 加自选」；已加入：灰色「✓ 已自选」，悬停或键盘聚焦时换成「✕ 移除」，点了就删。
 * 不用红色：A 股里红色是涨，「已自选」标红会被读成涨跌。最小宽度兜住三种文案，切换时不跳。
 * iconOnly 给窄处（相关股票）：只留图标，同样的配色与悬停换图标，文案放进 tooltip。
 */
export function WatchButton(props: {
  symbol: string;
  /** 读屏用的标的名称，可见文字里不带名称。 */
  name: string;
  onToggle(): void;
  iconOnly?: boolean;
  className?: string | undefined;
}) {
  const state = useRuntimeSelector(
      (value) => ({
        loaded: value.loaded,
        watched: value.watched.has(props.symbol),
        pending: value.pending.has(props.symbol),
      }),
      shallowEqual,
    ),
    { t } = useMessages();
  const { watched, pending } = state;
  const label = pending
    ? t("detail.aside.relatedActions.updating", { name: props.name })
    : t(watched ? "search.remove" : "search.add", { name: props.name });
  const icon = pending ? (
    <IconLoader2 className="animate-spin" />
  ) : watched ? (
    <>
      <IconCheck className="group-hover/watch:hidden group-focus-visible/watch:hidden" />
      <IconX className="hidden group-hover/watch:block group-focus-visible/watch:block" />
    </>
  ) : (
    <IconPlus />
  );
  const common = {
    variant: watched ? ("ghost" as const) : ("outline" as const),
    disabled: !state.loaded || pending,
    "aria-pressed": watched,
    "aria-busy": pending,
    onClick: props.onToggle,
  };
  const tone = watched
    ? "text-muted-foreground hover:text-foreground"
    : "border-primary text-link hover:bg-primary/10 hover:text-link";
  const button = props.iconOnly ? (
    <IconButton
      {...common}
      size="xs"
      label={label}
      icon={icon}
      // 相关股票的行很密，图标档比 xs（24px）再小一档。
      className={cn("group/watch size-5 [&_svg]:size-3", tone, props.className)}
    />
  ) : (
    <Button
      {...common}
      size="md"
      aria-label={label}
      icon={icon}
      className={cn("group/watch min-w-[4.5rem]", tone, props.className)}
    >
      {watched ? (
        <>
          <span className="group-hover/watch:hidden group-focus-visible/watch:hidden">
            {t("watchButton.added")}
          </span>
          <span className="hidden group-hover/watch:inline group-focus-visible/watch:inline">
            {t("watchButton.remove")}
          </span>
        </>
      ) : (
        <span>{t("watchButton.add")}</span>
      )}
    </Button>
  );
  if (!props.iconOnly) return button;
  // 禁用的按钮收不到悬停，外包一层 span 让 tooltip 仍能弹出。
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex">{button}</span>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}
