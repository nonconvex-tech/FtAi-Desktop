import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type KeyboardEvent,
} from "react";
import * as Primitive from "@radix-ui/react-popover";
import { IconCheck, IconChevronDown } from "@tabler/icons-react";
import { cn } from "../lib/cn";
import { useComponentText } from "../lib/component-text";
import { EscapeLayer } from "../lib/escape-layer";
import { usePortalContainer } from "../lib/portal-container";
import { fieldTrigger } from "../lib/field-trigger";

/** 与 Button、Input 同名同高：24 / 28 / 32 / 36 / 40px。同一行的控件取同一档。 */
export type SelectSize = "xs" | "sm" | "md" | "lg" | "xl";

export interface SelectOption {
  value: string;
  label: string;
}
export interface SelectProps
  extends Omit<
    ComponentPropsWithoutRef<"button">,
    "value" | "defaultValue" | "onChange" | "children"
  > {
  options: SelectOption[];
  value?: string;
  defaultValue?: string;
  /** 选中与当前值不同的选项时回调新值。 */
  onValueChange?(value: string): void;
  /** 当前值不在选项里时显示，默认取 ComponentTextProvider 的 select。 */
  placeholder?: string;
  /** 触发器高度，默认 md（32px）。 */
  size?: SelectSize;
  /** 无边框：嵌进设置行、工具栏这类外层已给出边界的地方，与 Input 的 borderless 同用法 */
  borderless?: boolean;
  /** 个别长标识菜单可独立于触发器展开，其他选择器保留默认几何。 */
  contentClassName?: string;
}

/** 触发器上打开列表的按键，与 reka Select 的 OPEN_KEYS 相同。 */
const OPEN_KEYS = [" ", "Enter", "ArrowUp", "ArrowDown"];
/** 首字母跳转的输入在停顿 1 秒后清空，与 reka useTypeahead 相同。 */
const TYPEAHEAD_RESET_MS = 1000;

/**
 * 首字母跳转的下一项，算法同 reka getNextMatch：从当前项起环绕查找前缀匹配；
 * 连续按同一字母等同于按一次，在同首字母的项之间轮转；单字符查找跳过当前项。
 */
export function nextTypeaheadMatch(labels: string[], search: string, current: number) {
  const repeated = search.length > 1 && [...search].every((char) => char === search[0]);
  const query = (repeated ? search[0] : search).toLowerCase();
  const start = Math.max(current, 0);
  const order = labels.map((_, index) => (start + index) % labels.length);
  const candidates = query.length === 1 ? order.filter((index) => labels[index] !== labels[current]) : order;
  const found = candidates.find((index) => labels[index].trim().toLowerCase().startsWith(query));
  return found === undefined || found === current ? -1 : found;
}

/**
 * 列表视口只在自身内滚动，不带动页面；首次定位前浮层还在视口外，不能用 scrollIntoView。
 * 规则照浏览器聚焦时的滚动（reka 聚焦选项不带 preventScroll，交给浏览器滚）：完全可见不动，
 * 部分可见贴到最近的边，完全看不见就滚到居中——打开时选中项、方向键移出视口时都按这条。
 */
function reveal(item: HTMLElement) {
  const box = item.parentElement;
  if (!box) return;
  const top = item.offsetTop,
    bottom = top + item.offsetHeight,
    viewTop = box.scrollTop,
    viewBottom = viewTop + box.clientHeight;
  if (top >= viewTop && bottom <= viewBottom) return;
  if (bottom <= viewTop || top >= viewBottom) box.scrollTop = top - (box.clientHeight - item.offsetHeight) / 2;
  else box.scrollTop = top < viewTop ? top : bottom - box.clientHeight;
}

/**
 * 自绘下拉：触发器、浮层与选项的几何、材质和键盘交互参照 reka SelectRoot（popper 定位），不新增依赖，定位与外部点击、Esc 关闭复用 Radix Popover。
 * 高亮即 DOM 焦点（与 reka 相同），读屏随焦点朗读选项；当前值不在选项里时显示占位文字。
 */
export const Select = forwardRef<HTMLButtonElement, SelectProps>(function Select(
  {
    options,
    value,
    defaultValue,
    onValueChange,
    placeholder,
    size = "md",
    borderless = false,
    contentClassName,
    className,
    disabled,
    onClick,
    onKeyDown,
    onMouseDown,
    onPointerDown,
    onPointerUp,
    ...props
  },
  ref,
) {
  const container = usePortalContainer();
  const text = useComponentText();
  const [uncontrolled, setUncontrolled] = useState(defaultValue);
  const current = value ?? uncontrolled;
  const selected = options.find((option) => option.value === current);
  const [open, setOpen] = useState(false);
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const listId = useId();
  const trigger = useRef<HTMLButtonElement | null>(null),
    list = useRef<HTMLDivElement | null>(null);
  // 鼠标在 pointerdown 时已打开，随后的 click 不再把焦点交给触发器（reka onTriggerClick）。
  const pointerOpened = useRef(false);
  // 键盘关闭把焦点还给触发器；指针关闭不还，避免点选或点空白后聚焦高亮残留。
  const restoreFocus = useRef(false);
  const search = useRef(""),
    searchTimer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(searchTimer.current), []);

  const setTrigger = useCallback(
    (node: HTMLButtonElement | null) => {
      trigger.current = node;
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    },
    [ref],
  );
  const items = () => [...(list.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
  const focusItem = (item: HTMLElement | undefined) => {
    if (!item) return;
    item.focus({ preventScroll: true });
    reveal(item);
  };
  const show = () => {
    if (disabled) return;
    search.current = "";
    setOpen(true);
  };
  const close = (keyboard: boolean) => {
    restoreFocus.current = keyboard;
    pointerOpened.current = false;
    setOpen(false);
  };
  const choose = (next: string, keyboard: boolean) => {
    close(keyboard);
    if (next === current) return;
    setUncontrolled(next);
    onValueChange?.(next);
  };

  const listKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") event.preventDefault();
    const all = items(),
      index = all.indexOf(document.activeElement as HTMLElement);
    if (!event.ctrlKey && !event.altKey && !event.metaKey && event.key.length === 1) {
      search.current += event.key;
      clearTimeout(searchTimer.current);
      searchTimer.current = setTimeout(() => (search.current = ""), TYPEAHEAD_RESET_MS);
      const match = nextTypeaheadMatch(options.map((option) => option.label), search.current, index);
      if (match >= 0) focusItem(all[match]);
      return;
    }
    // 上下键逐项移动、到头不循环；焦点在列表本身（指针移出选项后）时，下键到第一项、上键到最后一项。
    const target =
      event.key === "ArrowDown" ? all[index + 1]
        : event.key === "ArrowUp" ? all[index < 0 ? all.length - 1 : index - 1]
          : event.key === "Home" ? all[0]
            : event.key === "End" ? all[all.length - 1]
              : null;
    if (target === null) return;
    event.preventDefault();
    focusItem(target);
  };

  return (
    <Primitive.Root open={open} onOpenChange={(next) => !next && setOpen(false)} modal>
      <Primitive.Anchor asChild>
        <button
          {...props}
          ref={setTrigger}
          type="button"
          role="combobox"
          aria-controls={open ? listId : undefined}
          aria-expanded={open}
          aria-autocomplete="none"
          disabled={disabled}
          data-state={open ? "open" : "closed"}
          data-placeholder={selected ? undefined : ""}
          className={cn(
            // 外观与 Input 一致，与 FieldButton 共用一份（见 lib/field-trigger）
            fieldTrigger(size, borderless),
            "w-full [&>span]:line-clamp-1",
            className,
          )}
          onPointerDown={(event) => {
            onPointerDown?.(event);
            if (event.defaultPrevented) return;
            // 触摸在抬起时打开，避免滑动页面时误开；鼠标左键按下即打开。
            if (event.pointerType === "touch") return event.preventDefault();
            if (event.button === 0 && !event.ctrlKey) {
              show();
              pointerOpened.current = true;
            }
          }}
          onMouseDown={(event) => {
            onMouseDown?.(event);
            // 按下即打开时不让触发器先拿到焦点，焦点直接进列表。
            if (event.button === 0 && !event.ctrlKey) event.preventDefault();
          }}
          onPointerUp={(event) => {
            onPointerUp?.(event);
            if (event.pointerType === "touch") {
              event.preventDefault();
              show();
            }
          }}
          onClick={(event) => {
            onClick?.(event);
            // 点外层 label 转来的 click 只聚焦触发器，不打开（reka onTriggerClick）。
            if (!pointerOpened.current) event.currentTarget.focus();
            pointerOpened.current = false;
          }}
          onKeyDown={(event) => {
            onKeyDown?.(event);
            if (event.defaultPrevented || !OPEN_KEYS.includes(event.key)) return;
            event.preventDefault();
            show();
          }}
        >
          <span className="pointer-events-none">{selected?.label ?? placeholder ?? text.select}</span>
          <IconChevronDown aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        </button>
      </Primitive.Anchor>
      <EscapeLayer>
        {(layer) => (
          <Primitive.Portal container={container}>
            <Primitive.Content
              ref={list}
              id={listId}
              role="listbox"
              side="bottom"
              align="start"
              sideOffset={4}
              collisionPadding={10}
              {...layer}
              // 外观与动效同下拉菜单。首次定位前可用高度变量还没写入，回落到 288px，打开时就能把选中项滚进视口。
              className={cn(
                "window-no-drag-clip relative z-(--z-overlay) flex max-h-[min(288px,var(--radix-popover-content-available-height,288px))] min-w-32 w-(--radix-popover-trigger-width) flex-col overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-overlay outline-none",
                "origin-(--radix-popover-content-transform-origin) pop-from-side data-[state=open]:animate-pop-in data-[state=closed]:animate-pop-out",
                contentClassName,
              )}
              onOpenAutoFocus={(event) => {
                // 打开时聚焦当前选中项，没有则第一项（reka focusSelectedItem）。
                event.preventDefault();
                const all = items();
                const target = all[options.findIndex((option) => option.value === current)] ?? all[0];
                if (target) focusItem(target);
                else list.current?.focus();
              }}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                if (restoreFocus.current) trigger.current?.focus({ preventScroll: true });
                restoreFocus.current = false;
              }}
              onEscapeKeyDown={() => close(true)}
              onPointerDownOutside={() => close(false)}
              onContextMenu={(event) => event.preventDefault()}
              onKeyDown={listKeyDown}
            >
              <div data-select-viewport="" role="presentation" className="relative flex-1 overflow-y-auto overflow-x-hidden overscroll-contain p-1">
                {options.map((option) => {
                  const checked = option.value === current;
                  return (
                    <div
                      key={option.value}
                      role="option"
                      tabIndex={-1}
                      aria-selected={checked}
                      data-state={checked ? "checked" : "unchecked"}
                      data-highlighted={highlighted === option.value ? "" : undefined}
                      // 选项的几何与高亮同菜单项：单行 28px、高亮底色瞬时切换，对勾占左侧图标位
                      className="relative flex min-h-control-sm w-full cursor-default select-none items-center rounded-md py-1 pl-8 pr-2 text-control outline-none data-[highlighted]:bg-hover"
                      onFocus={() => setHighlighted(option.value)}
                      onBlur={() => setHighlighted((value) => (value === option.value ? null : value))}
                      onPointerMove={(event) => {
                        if (document.activeElement !== event.currentTarget) event.currentTarget.focus({ preventScroll: true });
                      }}
                      onPointerLeave={(event) => {
                        if (document.activeElement === event.currentTarget) list.current?.focus({ preventScroll: true });
                      }}
                      onClick={() => choose(option.value, false)}
                      onKeyDown={(event) => {
                        // 首字母跳转进行中的空格属于查找串，交给列表处理（reka SelectItem）。
                        if (event.key === "Enter" || (event.key === " " && !search.current)) {
                          event.preventDefault();
                          event.stopPropagation();
                          choose(option.value, true);
                        }
                      }}
                    >
                      <span aria-hidden="true" className="absolute left-2 flex size-4 items-center justify-center [&>svg]:size-4">
                        {checked && <IconCheck className="size-4" />}
                      </span>
                      <span>{option.label}</span>
                    </div>
                  );
                })}
              </div>
            </Primitive.Content>
          </Primitive.Portal>
        )}
      </EscapeLayer>
    </Primitive.Root>
  );
});
