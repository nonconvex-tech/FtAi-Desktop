/**
 * 应用菜单「检查更新」在应用内的接手人：更新插件激活时登记，撤销后没有人接，主进程改用自己的「更新与反馈」。
 */
import { createStore } from "zustand/vanilla";

export const updateCheckRegistry = createStore(() => ({
  open: null as (() => void) | null,
}));

export function registerUpdateCheck(open: () => void): () => void {
  updateCheckRegistry.setState({ open });
  return () => {
    if (updateCheckRegistry.getState().open === open) {
      updateCheckRegistry.setState({ open: null });
    }
  };
}
