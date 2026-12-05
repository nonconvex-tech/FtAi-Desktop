import { useState } from "react";
import {
  Button,
  IconButton,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip,
} from "@ftai/plugin-sdk/app";
import { IconChevronDown, IconFolderPlus, IconPlus } from "@tabler/icons-react";
import { GroupNameDialog } from "./GroupBar.tsx";
import { useEnvironment, useMessages, useRuntimeSelector } from "./context.tsx";
import { shallowEqual } from "./store-selector.ts";
import { cn } from "./status.tsx";
import { watchVariant } from "./WatchButton.tsx";

/** 菜单里的分组勾选项与「新建分组…」。勾选时阻止默认关闭，可以连着勾几个分组。 */
function GroupItems(props: {
  checked(groupId: string): boolean;
  onToggle(groupId: string, checked: boolean): void;
  onCreate(): void;
}) {
  const state = useRuntimeSelector((value) => ({ groups: value.groups }), shallowEqual),
    { t } = useMessages();
  return (
    <>
      {state.groups.map((group) => {
        return (
          <DropdownMenuCheckboxItem
            key={group.id}
            checked={props.checked(group.id)}
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={(checked) => props.onToggle(group.id, checked)}
          >
            {group.name}
          </DropdownMenuCheckboxItem>
        );
      })}
      {state.groups.length > 0 && <DropdownMenuSeparator />}
      <DropdownMenuItem icon={<IconPlus />} onSelect={props.onCreate}>
        {t("groups.createWith")}
      </DropdownMenuItem>
    </>
  );
}

/**
 * 加自选按钮旁的分组下拉（搜索结果、详情右栏标题），与 WatchButton 拼成分裂按钮。
 * - 未自选：点分组即自动加入自选并放进该分组；分组成员只在加成功后写（见 runtime.mutate）。
 *   「新建分组…」建好后也自动加入自选并放进新组。
 * - 已自选：勾选即改分组成员（只是本机偏好），「新建分组…」建好就把这只放进去。
 */
export function WatchGroupMenu(props: {
  symbol: string;
  /** 读屏与命名弹窗说明用的标的名称。 */
  name: string;
  onAdd(groupIds: string[]): void;
  /** 与旁边 WatchButton 取同一个：只留图标的 20px 小档（相关股票、市场列表） */
  iconOnly?: boolean;
  /** 与旁边 WatchButton 取同一个：未加入时用主色 */
  primary?: boolean;
  /** 布局用，如抵掉行高的负外边距 */
  className?: string | undefined;
}) {
  const state = useRuntimeSelector(
      (value) => ({
        loaded: value.loaded,
        activeGroupId: value.activeGroupId,
        watched: value.watched.has(props.symbol),
        pending: value.pending.has(props.symbol),
      }),
      shallowEqual,
    ),
    { runtime } = useEnvironment(),
    { t } = useMessages();
  const { watched, pending } = state;
  const [createOpen, setCreateOpen] = useState(false);
  const label = t("groups.pickFor", { name: props.name });
  return (
    <DropdownMenu>
      <Tooltip content={t("groups.pick")} side="top">
        <DropdownMenuTrigger asChild>
          {/* 分裂按钮的箭头段：与 WatchButton 同 variant、同档，接缝的圆角与分隔线由外层 ButtonGroup 处理 */}
          {props.iconOnly ? (
            <IconButton
              variant={watchVariant(watched, props.primary)}
              size="inline"
              disabled={!state.loaded || pending}
              label={label}
              icon={<IconChevronDown />}
              className={props.className}
            />
          ) : (
            <Button
              variant={watchVariant(watched, props.primary)}
              size="xs"
              disabled={!state.loaded || pending}
              aria-label={label}
              className={cn("w-5 shrink-0 px-0", props.className)}
            >
              <IconChevronDown />
            </Button>
          )}
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          // 焦点交给命名框，不让退场菜单把焦点抢回箭头。
          if (createOpen) event.preventDefault();
        }}
      >
        <GroupItems
          checked={(id) => watched && runtime.isGroupMember(id, props.symbol)}
          onToggle={(id, checked) => {
            if (watched) runtime.setGroupMember(id, props.symbol, checked);
            else if (checked) props.onAdd([id]);
          }}
          onCreate={() => setCreateOpen(true)}
        />
      </DropdownMenuContent>
      <GroupNameDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        title={t("groups.createTitle")}
        hint={t(watched ? "groups.createWithHint" : "groups.createAndAddHint", { name: props.name })}
        onSubmit={(name) => {
          // 已自选的直接放进新组；未自选的连同新组一起自动加入自选。
          const current = runtime.getSnapshot();
          if (current.watched.has(props.symbol)) runtime.createGroup(name, { symbol: props.symbol, select: false });
          else props.onAdd([runtime.createGroup(name, { select: false })]);
        }}
      />
    </DropdownMenu>
  );
}

/** 批量管理条的「加入分组」：勾上表示已选的都在这个分组里，点一下全部加入，已全部在组里时全部移出。 */
export function BatchGroupMenu(props: { symbols: readonly string[]; disabled?: boolean }) {
  const { runtime } = useEnvironment(),
    { t, n } = useMessages();
  const [createOpen, setCreateOpen] = useState(false);
  const all = (id: string) =>
    props.symbols.length > 0 && props.symbols.every((symbol) => runtime.isGroupMember(id, symbol));
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="ghost" disabled={props.disabled || !props.symbols.length}>
          <IconFolderPlus />
          {t("groups.addTo")}
          <IconChevronDown />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          if (createOpen) event.preventDefault();
        }}
      >
        <GroupItems
          checked={all}
          onToggle={(id, checked) => runtime.setGroupMembers(id, props.symbols, checked)}
          onCreate={() => setCreateOpen(true)}
        />
      </DropdownMenuContent>
      <GroupNameDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        title={t("groups.createTitle")}
        hint={t("groups.createWithCount", { count: n(props.symbols.length) }, props.symbols.length)}
        onSubmit={(name) => runtime.setGroupMembers(runtime.createGroup(name, { select: false }), props.symbols, true)}
      />
    </DropdownMenu>
  );
}
