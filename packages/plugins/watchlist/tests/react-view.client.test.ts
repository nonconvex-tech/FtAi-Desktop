// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { createMiniWindowState } from "../src/client/react/MiniWindow.tsx";
import { track } from "@ftai/plugin-sdk-internal/app";

const account = vi.hoisted(() => ({
  user: { id: "A", activeCompanyId: "company-1" },
}));
vi.mock("@ftai/plugin-sdk-internal/app", () => ({
  useAccount: () => account,
  focusAuxWindow: () => false,
  track: vi.fn(),
}));
vi.mock("@ftai/plugin-sdk/app", async () => {
  const { createElement, forwardRef } = await import("react");
  const pass = ({ children }: { children?: unknown }) => children;
  const div = forwardRef<HTMLDivElement>((props, ref) =>
    createElement(
      "div",
      { ref },
      (props as { children?: unknown }).children as never,
    ),
  );
  return {
      stockChartOptions: {
        maIndicators: [],
        emaIndicators: [],
        candlePanes: [],
        intradayPanes: [],
        volumeRatioBaseDays: 5,
      },
      useOpenInApp: () => async () => {},
      useMessages: (scope: unknown) => scope,
      useShellNotice: () => ({ showNotice: vi.fn() }),
      Button: forwardRef<HTMLButtonElement>((props, ref) =>
        createElement("button", { ...props, ref }),
      ),
      Input: forwardRef<HTMLInputElement>((props, ref) =>
        createElement("input", { ...props, ref }),
      ),
      SearchInput: forwardRef<HTMLInputElement>((props, ref) => {
        const {
          variant: _v,
          size: _s,
          onValueChange,
          clearLabel: _cl,
          onClear: _oc,
          containerClassName: _cc,
          onChange,
          ...rest
        } = props as Record<string, unknown>;
        return createElement("input", {
          ...rest,
          ref,
          onChange: (event: { target: { value: string } }) => {
            (onChange as ((e: unknown) => void) | undefined)?.(event);
            (onValueChange as ((v: string) => void) | undefined)?.(
              event.target.value,
            );
          },
        });
      }),
      SplitButton: div,
      useColResize: () => ({
        startResize() {},
        resize() {},
        finishResize() {},
      }),
      ColResizeHandle: div,
      PopoverTrigger: pass,
      Popover: pass,
      PopoverAnchor: pass,
      PopoverContent: div,
      // 列表的视口经 viewportRef 交给 View（可视行、焦点交还），替身保留根与视口两层。
      ScrollArea: forwardRef<HTMLDivElement>((props, ref) => {
        const { children, viewportRef, viewportClassName: _, scrollbars: __, ...rest } = props as Record<string, unknown>;
        return createElement(
          "div",
          { ...rest, ref },
          createElement("div", { ref: viewportRef, tabIndex: 0, "data-scroll-area-viewport": "" }, children as never),
        );
      }),
      ContextMenu: pass,
      ContextMenuTrigger: pass,
      ContextMenuContent: div,
      ContextMenuItem: ({ children, onSelect }: { children?: unknown; onSelect?(event: unknown): void }) =>
        createElement("button", { onClick: (event: unknown) => onSelect?.(event) }, children as never),
      ContextMenuSeparator: () => null,
      ContextMenuSub: pass,
      ContextMenuSubTrigger: div,
      ContextMenuSubContent: div,
      ContextMenuCheckboxItem: div,
      Dialog: ({ open, children }: { open?: boolean; children?: unknown }) => (open ? children : null),
      DialogContent: div,
      DialogHeader: div,
      DialogTitle: div,
      DialogDescription: div,
      DialogFooter: div,
      DropdownMenu: pass,
      DropdownMenuTrigger: pass,
      DropdownMenuContent: div,
      DropdownMenuRadioGroup: div,
      DropdownMenuRadioItem: div,
      DropdownMenuItem: ({ children, onSelect, role, ...rest }: { children?: unknown; role?: string; onSelect?(event: unknown): void }) =>
        createElement("button", { role, "aria-checked": (rest as Record<string, unknown>)["aria-checked"], onClick: () => onSelect?.({ preventDefault() {} }) }, children as never),
      DropdownMenuSeparator: () => null,
      useWindowFocus: () => true,
      StockChart: () => null,
      Tooltip: pass,
      TooltipTrigger: pass,
      TooltipContent: div,
    };
});

it("小窗只在真实打开和关闭时上报", () => {
  const miniWindow = createMiniWindowState();
  miniWindow.open();
  miniWindow.open();
  miniWindow.close();

  expect(vi.mocked(track).mock.calls).toEqual([
    ["watchlist", "mini_window.open"],
    ["watchlist", "mini_window.close"],
  ]);
});
