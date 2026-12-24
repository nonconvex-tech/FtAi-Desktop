import { useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { useApplication } from "./useApplication";

/**
 * 对话里的引用与批注此刻归哪份草稿：正在编辑已发消息时归编辑卡，否则归会话输入框。
 * 只订阅引用本身，在哪个框里打字都不会唤醒消息列表。
 */
export function useActiveInput(sessionId: string | null) {
  const { composer, threads } = useApplication();
  const editing = useStore(threads.store, () => !!threads.editFor(sessionId));
  const input = editing ? threads : composer;
  const references = useSyncExternalStore(input.onDraftChange, () =>
    sessionId ? input.draft(sessionId)?.draftReferences : undefined,
  );
  const annotation = useStore(input.annotation, ({ request }) => (request?.sessionId === sessionId ? request : null));
  return { input, references, annotation };
}
