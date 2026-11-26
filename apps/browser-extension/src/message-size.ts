import {
  EXTERNAL_BROWSER_BUSINESS_ERROR,
  EXTERNAL_BROWSER_MAX_MESSAGE_BYTES,
  isRecord,
} from "../../../packages/shared/browser/external/protocol";

const encoder = new TextEncoder();

function serializedBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

function tooLarge(id: unknown): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: EXTERNAL_BROWSER_BUSINESS_ERROR,
      message: "page_too_large",
      data: { code: "page_too_large" },
    },
  };
}

/**
 * 读页响应在扩展侧最后一跳按真实 JSON-RPC JSON 计算大小。
 *
 * Native Messaging 的宿主长度字段包住的就是 JSON UTF-8 字节串；这里用同一个
 * JSON.stringify + TextEncoder 组合计数，包含 jsonrpc、请求 ID、tabId、地址和标题，
 * 不额外预留“保险字节”。截断按 Unicode code point 搜索，避免切断代理项或多字节字符。
 */
export function fitReadResponse(message: unknown, method: string): unknown {
  // 调试命令的返回值（截图、无障碍树……）超过单帧上限时只让这一条报 page_too_large：
  // 发出去会让宿主断开整条连接，连累同一浏览器里所有对话
  if (method === "debugger.send") {
    return isRecord(message) && serializedBytes(message) > EXTERNAL_BROWSER_MAX_MESSAGE_BYTES ? tooLarge(message.id) : message;
  }
  if (method !== "tabs.read" || !isRecord(message) || !isRecord(message.result)) return message;
  const result = message.result;
  if (typeof result.tabId !== "string" || typeof result.url !== "string"
    || typeof result.title !== "string" || typeof result.text !== "string"
    || typeof result.truncated !== "boolean") return message;

  if (serializedBytes(message) <= EXTERNAL_BROWSER_MAX_MESSAGE_BYTES) return message;

  // 先测不带正文的真实成功包；元数据本身放不下时不能发送一个超大的错误详情包。
  const empty = { ...result, text: "", truncated: false };
  const emptyMessage = { ...message, result: empty };
  if (serializedBytes(emptyMessage) > EXTERNAL_BROWSER_MAX_MESSAGE_BYTES) return tooLarge(message.id);

  const codePoints = Array.from(result.text);
  const marker = "<browser__truncated />";
  let low = 0;
  let high = codePoints.length;
  let best: Record<string, unknown> | undefined;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = {
      ...message,
      result: { ...result, text: codePoints.slice(0, middle).join("") + marker, truncated: true },
    };
    if (serializedBytes(candidate) <= EXTERNAL_BROWSER_MAX_MESSAGE_BYTES) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  // 只有在元数据加截断标记也放不下时，才返回稳定的小错误包。
  return best ?? tooLarge(message.id);
}
