/** Rust 核心命名空间的调用端口；两框架共用生成载荷与同一应用桥。 */
import type { RemoteResult } from '@ftai/plugin-sdk/remote'
import type { AnnouncementReceiptAction, JsonValue } from './host-types.ts'

export interface AnnouncementRemote {
  active(signal?: AbortSignal): Promise<RemoteResult<JsonValue>>
  receipt(id: string, action: AnnouncementReceiptAction): Promise<RemoteResult<void>>
}
