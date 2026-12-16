import { useCallback } from "react";
import { useShell } from "./useShell";
import { useLive } from "./usePluginWorkspace";

/** 借用当前视图的浏览器作用域；离页或插件撤销后，旧 hook 不再创建标签。 */
export function usePluginOpenInApp() {
  const { panels } = useShell();
  const active = useLive();
  return useCallback(
    async (url: string) => {
      if (!active.current) return;
      const parsed = new URL(url);
      if (!["http:", "https:"].includes(parsed.protocol))
        throw new Error("unsupported_protocol");
      if (!panels.openBrowser("side", undefined, parsed.href))
        throw new Error("openUnavailable");
    },
    [panels],
  );
}
