import { Button, IconButton, Tooltip } from "@ftai/plugin-sdk/app";
import { IconCheck, IconPlus, IconX } from "@tabler/icons-react";
import { useMessages, useRuntimeSelector } from "./context.tsx";
import { shallowEqual } from "./store-selector.ts";
import { cn } from "./status.tsx";

/**
 * 加/删自选的按钮，搜索结果、详情右栏标题、相关股票、市场列表共用，与 WatchGroupMenu 一起放进 ButtonGroup 拼成分裂按钮。
 * 未加入：「＋ 加自选」，那一处唯一的主要动作传 `primary` 用主色，列表里每行一个的用 secondary；
 * 已加入：subtle「✓ 已自选」，悬停或键盘聚焦时换成「✕ 移除」，点了就删。文案随状态变，所以不再叠 aria-pressed。
 * 不用红色：A 股里红色是涨，「已自选」标红会被读成涨跌。最小宽度兜住三种文案，切换时不跳。
 * iconOnly 给窄处（相关股票、市场列表）：只留图标，同样的外观与悬停换图标，文案放进 tooltip。
 */
export function WatchButton(props: {
  symbol: string;
  /** 读屏用的标的名称，可见文字里不带名称。 */
  name: string;
  onToggle(): void;
  iconOnly?: boolean;
  /** 未加入时用主色：只给那一处唯一的主要动作 */
  primary?: boolean;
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
  const icon = watched ? (
    <>
      <IconCheck className="group-hover/watch:hidden group-focus-visible/watch:hidden" />
      <IconX className="hidden group-hover/watch:block group-focus-visible/watch:block" />
    </>
  ) : (
    <IconPlus />
  );
  // 图标版与文字版同一套外观，旁边的分组下拉取同一个（见 watchVariant）
  const variant = watchVariant(watched, props.primary);
  // 增删进行中用 loading：拦截点击、保留焦点与 tooltip，宽度不变；还没读到自选列表时才禁用
  const common = {
    disabled: !state.loaded,
    loading: pending,
    onClick: props.onToggle,
  };
  const button = props.iconOnly ? (
    // 相关股票的行很密，用 inline 档（20px）
    <IconButton
      {...common}
      variant={variant}
      size="inline"
      label={label}
      icon={icon}
      className={cn("group/watch", props.className)}
    />
  ) : (
    <Button
      {...common}
      variant={variant}
      size="xs"
      aria-label={label}
      icon={icon}
      className={cn("group/watch min-w-[4.5rem]", props.className)}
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
  // tooltip 直接套在按钮上：它要做 ButtonGroup 的直接子元素，接缝处才去得掉圆角
  return (
    <Tooltip content={label} side="top">
      {button}
    </Tooltip>
  );
}

/** 自选分裂按钮两段共用的外观：已加入 subtle，未加入按是否唯一的主要动作取 primary 或 secondary */
export function watchVariant(watched: boolean, primary?: boolean) {
  return watched ? ("subtle" as const) : primary ? ("primary" as const) : ("secondary" as const);
}
