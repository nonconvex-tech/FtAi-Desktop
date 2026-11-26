import { useStore } from 'zustand'
import type { ChatInteractionRequest } from '@/services/chat.service'
import { useApplication } from './useApplication'
import { useCoreMessages } from './useCoreMessages'
import { useDeviceName, useRemoteDevice } from './useRemoteDevice'

/**
 * 审批与提问卡上要说明的状态：
 * - `location`：远程会话的卡片写明「在 {设备} 上」，本机会话为 null；
 * - `blocked`：那台设备此刻没连上，答复送不过去，卡片说明并不让答（连回来后宿主重推，卡片接着可答）；
 * - `failed`：上一次答复没送到，卡片放回来了，请用户再答。
 */
export function useInteractionStatus(request: ChatInteractionRequest) {
  const app = useApplication(), { t } = useCoreMessages()
  const session = useStore(app.workspace.store, (state) => state.sessions.get(request.sessionId))
  const device = useRemoteDevice(session), name = useDeviceName(device)
  const failed = useStore(app.interactions.store, (state) => state.failed.has(request.id))
  const remote = session?.device !== undefined
  const blocked = remote && device?.status.kind !== 'ready'
  return {
    location: remote ? t('chat.remote.interactionOnDevice', { device: name }) : null,
    blocked: blocked ? t('chat.remote.interactionDisconnected', { device: name }) : null,
    failed: failed && !blocked ? t('chat.interaction.responseFailed') : null,
  }
}
