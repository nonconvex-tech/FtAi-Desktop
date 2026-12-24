import { useSyncExternalStore } from "react";
import { useApplication } from "./useApplication";

/** 在这个会话的输入框里按下发送会怎样；按钮、提示与占位文字都从这里取。 */
export function useSubmitStatus(sessionId: string) {
  const { sending } = useApplication();
  return useSyncExternalStore(sending.onStatusChange, () => sending.status(sessionId));
}

/** 本机一个模型都没配。 */
export function useNoModels(sessionId: string) {
  const { sending } = useApplication();
  return useSyncExternalStore(sending.onAvailabilityChange, () => sending.noModels(sessionId));
}
