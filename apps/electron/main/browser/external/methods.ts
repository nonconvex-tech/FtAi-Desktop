import {
  EXTERNAL_BROWSER_PROTOCOL_VERSION, ExternalBrowserError, parseHandshake,
  type ExternalHandshake, type RpcMethods,
} from "@shared/browser/external/protocol";
import { channelForExtensionId, type BrowserChannel } from "./channel";

export function createAppMethods(options: {
  appVersion: string;
  channel: BrowserChannel;
  onHandshake: (params: ExternalHandshake) => void;
  onMismatch?: (extensionVersion: number) => void;
  onChannelMismatch?: () => void;
}): RpcMethods {
  return {
    handshake(params) {
      const handshake = parseHandshake(params);
      if (handshake.protocolVersion !== EXTERNAL_BROWSER_PROTOCOL_VERSION) {
        options.onMismatch?.(handshake.protocolVersion);
        throw new ExternalBrowserError("protocol_version_mismatch", {
          appProtocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
          extensionProtocolVersion: handshake.protocolVersion,
        });
      }
      // 必须先给旧协议返回升级方向，再验证新字段；另一档与未知 ID 都不能进入接管流程。
      const { extensionId } = handshake;
      if (typeof extensionId !== "string" || !extensionId) throw new ExternalBrowserError("invalid_params");
      if (channelForExtensionId(extensionId) !== options.channel) {
        options.onChannelMismatch?.();
        throw new ExternalBrowserError("extension_channel_mismatch");
      }
      options.onHandshake({ ...handshake, extensionId });
      return { protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION, appVersion: options.appVersion };
    },
    // 扩展的心跳：只要有成功响应就说明 FtAi 活着；内容无意义
    ping() { return {}; },
  };
}
