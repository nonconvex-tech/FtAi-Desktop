import type { ILinkProvider, Terminal } from "@xterm/xterm";
import type { TerminalPorts } from "./ports.ts";

/**
 * 包装 link provider：`provideLinks` 同步抛错时按「本次无链接」处理，而不是让异常逃到
 * `window.onerror`。
 *
 * 为什么：web-links 的 LinkComputer 扫描病态换行（agent CLI 输出的超宽/被控制序列打乱的
 * 缓冲行）时会抛 `RangeError: Invalid array length`；provider 是同步调用的，异常会卡死
 * renderer 并被 Chromium 杀掉。降级后用户移动鼠标即可重试。移植自 Orca。
 */
function guardLinkProvider(
  provider: ILinkProvider,
  label: string,
  logger: TerminalPorts["logger"],
): ILinkProvider {
  return {
    provideLinks(bufferLineNumber, callback) {
      let callbackInvoked = false;
      const trackedCallback: typeof callback = (links) => {
        callbackInvoked = true;
        callback(links);
      };
      try {
        provider.provideLinks(bufferLineNumber, trackedCallback);
      } catch (error) {
        logger.warn("link provider failed", {
          provider: label,
          bufferLineNumber,
          error,
        });
        // 只在 provider 尚未回调时兜底，避免二次回调
        if (!callbackInvoked) callback(undefined);
      }
    },
  };
}

/**
 * 给 `terminal.registerLinkProvider` 打补丁，让之后注册的每个 provider（包括 addon 内部
 * 通过 `loadAddon` 注册的）都经过 {@link guardLinkProvider}。必须在任何 `loadAddon` /
 * `registerLinkProvider` 之前调用。
 */
export function installGuardedLinkProviderRegistration(
  terminal: Terminal,
  logger: TerminalPorts["logger"],
): void {
  const register = terminal.registerLinkProvider.bind(terminal);
  let providerCount = 0;
  terminal.registerLinkProvider = (provider: ILinkProvider) => {
    providerCount += 1;
    return register(
      guardLinkProvider(provider, `provider-${providerCount}`, logger),
    );
  };
}
