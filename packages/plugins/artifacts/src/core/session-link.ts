import { appendPluginRecord, type SessionHandle } from '@ftai/plugin-sdk/host'

export const ARTIFACT_LINKED_RECORD_TYPE = 'plugin:ftai-artifacts/linked' as const

export interface ArtifactLinkedRecord {
  readonly artifactId: string
  readonly type: string
  readonly title: string
}

declare module '@ftai/plugin-sdk/host' {
  interface PluginRecordMap {
    readonly [ARTIFACT_LINKED_RECORD_TYPE]: ArtifactLinkedRecord
  }
}

/**
 * 向当前会话写入一条可忽略的插件记录（`ignorable: true`），
 * 既能让会话历史完整追溯产物归属，又保证卸载插件后旧会话照常打开。
 */
export async function linkArtifactToSession(
  session: SessionHandle | undefined,
  record: ArtifactLinkedRecord,
  warn?: (message: string) => void,
): Promise<void> {
  if (!session) return
  try {
    await appendPluginRecord(session, ARTIFACT_LINKED_RECORD_TYPE, record)
  } catch (error) {
    warn?.(`artifacts: failed to append session link record: ${error instanceof Error ? error.message : String(error)}`)
  }
}
