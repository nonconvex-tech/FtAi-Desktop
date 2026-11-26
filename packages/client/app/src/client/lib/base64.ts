/** 按片拼接：一次把整个数组展开给 `String.fromCharCode` 会超出调用参数上限。 */
const CHUNK_SIZE = 0x8000;

/** 二进制 → base64（文件查看里的图片预览）。 */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += CHUNK_SIZE) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + CHUNK_SIZE));
  }
  return btoa(binary);
}

/** 浏览器自带的解码（Chromium 140 起）；类型库还没有它。 */
const native = Uint8Array as unknown as { fromBase64?: (value: string) => Uint8Array<ArrayBuffer> };

/** base64 → 二进制。大文件（宿主读出的 PDF 可到 256 MB）逐字符转太慢，有自带的解码就用它。 */
export function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  if (native.fromBase64 !== undefined) return native.fromBase64(value);
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}
