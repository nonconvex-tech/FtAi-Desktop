import { useEffect, useRef, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import { useApplication } from "@/composables/react/useApplication";
import { useColResize } from "@/composables/react/useColResize";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { cn } from "@/lib/utils";
import { ColResizeHandle } from "../ui/ColResizeHandle";

// 内容区至少保留 240。拖过 120 才收起，150~120 之间顶住下限不动，避免轻微越界误收起。
const MIN_WIDTH = 150,
  MAX_WIDTH = 480,
  DEFAULT_WIDTH = 240,
  CONTENT_RESERVE = 240,
  COLLAPSE_THRESHOLD = 120;

/**
 * 停在内容旁边的一列树：文件树与更改文件列表共用同一个宽度偏好，可拖动或用方向键调整，往窄里拖过头就收起。
 * children 收到这一列现在是否真的露出来。
 */
export function TreeColumn({
  open,
  side,
  visible,
  hideWhenNarrow = false,
  label,
  className,
  onCollapse,
  children,
}: {
  open: boolean;
  side: "left" | "right";
  /** 所在的标签是否可见：隐藏时容器宽度为 0，不量。 */
  visible: boolean;
  /** 放不下最窄的树加最窄的内容时先不显示，变宽后自动恢复。 */
  hideWhenNarrow?: boolean;
  label?: string;
  className?: string;
  onCollapse(): void;
  children: (shown: boolean) => ReactNode;
}) {
  const workbench = useApplication().workbench!,
    { t } = useCoreMessages(),
    column = useRef<HTMLDivElement>(null),
    preferred = useStore(workbench.store, (state) => state.treeWidth),
    [available, setAvailable] = useState(0);
  useEffect(() => {
    const parent = column.current?.parentElement;
    if (!parent || !visible) return;
    const measure = () => {
      if (parent.clientWidth > 0) setAvailable(parent.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [visible]);

  const max = available
      ? Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, available - CONTENT_RESERVE))
      : MAX_WIDTH,
    width = Math.min(preferred, max),
    tooNarrow = hideWhenNarrow && available > 0 && available < MIN_WIDTH + CONTENT_RESERVE,
    shown = open && !tooNarrow,
    // 手柄贴着内容一侧
    edge = side === "left" ? "right" : "left";
  const resize = useColResize({
    edge: () => edge,
    width: () => width,
    min: () => MIN_WIDTH,
    max: () => max,
    onResize: (next) => workbench.setTreeWidth(next),
    collapseThreshold: () => COLLAPSE_THRESHOLD,
    onCollapse: () => {
      workbench.setTreeWidth(DEFAULT_WIDTH);
      onCollapse();
    },
  });

  return (
    <div
      ref={column}
      className={cn(
        "shrink-0 overflow-hidden transition-[width] duration-[var(--sidebar-layout-motion-duration)] ease-[var(--sidebar-layout-motion-ease)] motion-reduce:transition-none",
        className,
      )}
      style={{ width: shown ? width : 0 }}
    >
      <aside className="relative flex h-full min-h-0 flex-col" style={{ width }} aria-label={label}>
        <ColResizeHandle
          edge={edge}
          tooltip={t("sidePanel.fileTree.resize")}
          tabIndex={0}
          aria-valuemin={MIN_WIDTH}
          aria-valuemax={max}
          aria-valuenow={width}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            const wider = (event.key === "ArrowRight") === (edge === "right");
            workbench.setTreeWidth(Math.min(max, width + (wider ? 10 : -10)));
          }}
          onPointerDown={resize.startResize}
          onPointerMove={resize.resize}
          onPointerUp={resize.finishResize}
          onPointerCancel={resize.finishResize}
        />
        {children(shown)}
      </aside>
    </div>
  );
}
