import { useLayoutEffect, useMemo, useRef } from "react";
import type { ColResizeOptions, ColResize } from "@ftai/plugin-sdk/app";
import { createColumnResize } from "@/lib/column-resize";

export function useColResize(options: ColResizeOptions): ColResize {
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
