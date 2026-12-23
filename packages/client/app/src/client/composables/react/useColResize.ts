import { useLayoutEffect, useMemo, useRef } from "react";
import type { ColResizeOptions, ColResize } from "@ftai/plugin-sdk/app";
import { createColumnResize, type ColumnResizeOptions } from "@/lib/column-resize";

/** 拖动调整列宽。实例在挂载时创建、卸载时释放；`collapseThreshold` 与 `onCollapse` 供拖过头收起的列使用。 */
export function useColResize(
  options: ColResizeOptions & Pick<ColumnResizeOptions, "collapseThreshold" | "onCollapse">,
): ColResize {
  const latest = useRef(options);
  const current = useRef<ReturnType<typeof createColumnResize>>();
  useLayoutEffect(() => {
    latest.current = options;
  });
  useLayoutEffect(() => {
    const resize = createColumnResize({
      width: () => latest.current.width(),
      min: () => latest.current.min(),
      max: () => latest.current.max(),
      edge: () => latest.current.edge?.() ?? "left",
      onResize: (value) => latest.current.onResize(value),
      onStart: () => latest.current.onStart?.(),
      onFinish: () => latest.current.onFinish?.(),
      collapseThreshold: () => latest.current.collapseThreshold?.() ?? -Infinity,
      onCollapse: () => latest.current.onCollapse?.(),
    });
    current.current = resize;
    return () => {
      resize.dispose();
      if (current.current === resize) current.current = undefined;
    };
  }, []);
  return useMemo(
    () => ({
      startResize: (event) => current.current?.startResize(event),
      resize: (event) => current.current?.resize(event),
      finishResize: (event) => current.current?.finishResize(event),
    }),
    [],
  );
}
