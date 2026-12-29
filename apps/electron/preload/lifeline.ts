/** 生命线页（apps/electron/lifeline）的 preload：只有它自己的几个通道。主进程另核对调用来自生命线页。 */
import { contextBridge, ipcRenderer } from "electron";
import { lifelineIpc, type LifelineAction, type LifelineFeedbackDraft, type LifelineState } from "@shared/ipc/lifeline";
import type { IpcResult } from "@shared/ipc/result";

async function invoke<T>(channel: string, payload?: unknown): Promise<T> {
  const result = (await ipcRenderer.invoke(channel, payload)) as IpcResult<T>;
  if (!result.ok) throw new Error(result.error.message ?? result.error.code);
  return result.data;
}

contextBridge.exposeInMainWorld("lifeline", {
  state: () => invoke<LifelineState>(lifelineIpc.state.channel),
  onChange: (listener: (state: LifelineState) => void) => {
    ipcRenderer.on(lifelineIpc.changed.channel, (_event, state: LifelineState) => { listener(state); });
  },
  act: (action: LifelineAction) => { void invoke(lifelineIpc.act.channel, action); },
  sendFeedback: (draft: LifelineFeedbackDraft) => { void invoke(lifelineIpc.sendFeedback.channel, draft); },
  saveFeedback: (draft: LifelineFeedbackDraft) => { void invoke(lifelineIpc.saveFeedback.channel, draft); },
});
