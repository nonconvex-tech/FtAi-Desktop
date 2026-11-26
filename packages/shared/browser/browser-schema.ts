/** Browser 协议只接受普通对象，避免数组或带原型对象绕过字段白名单。 */
export function isBrowserRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function firstUnknownBrowserField(
  value: Record<string, unknown>,
  allowedFields: readonly string[],
): string | null {
  const allowed = new Set(allowedFields);
  return Object.keys(value).find((field) => !allowed.has(field)) ?? null;
}

export function hasOwnBrowserField(value: Record<string, unknown>, field: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, field);
}

const SECRET_FIELD_PATTERN = /(?:password|passwd|passcode|cookie|authorization|authheader|accesstoken|refreshtoken|apikey|secret|formvalue|pagetext|dom|html|requestbody|responsebody|localstorage|sessionstorage)/;

/**
 * 快照属于低信任恢复输入，先递归拦截常见秘密字段，再执行版本迁移。
 * 这避免旧格式迁移器无意间把未识别的秘密复制进新的 App Shell 状态。
 */
function findBrowserSecretFieldInner(value: unknown, visited: WeakSet<object>): string | null {
  if (Array.isArray(value)) {
    if (visited.has(value)) return null;
    visited.add(value);
    for (const item of value) {
      const nested = findBrowserSecretFieldInner(item, visited);
      if (nested) return nested;
    }
    return null;
  }
  if (!isBrowserRecord(value)) return null;
  if (visited.has(value)) return null;
  visited.add(value);
  for (const [field, nestedValue] of Object.entries(value)) {
    const normalized = field.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (SECRET_FIELD_PATTERN.test(normalized)) return field;
    const nested = findBrowserSecretFieldInner(nestedValue, visited);
    if (nested) return nested;
  }
  return null;
}

export function findBrowserSecretField(value: unknown): string | null {
  return findBrowserSecretFieldInner(value, new WeakSet<object>());
}

export function isBrowserIdentityPart(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

const BROWSER_STORAGE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Browser Storage 与 WKWebsiteDataStore 共用规范 UUID v4，禁止任意字符串进入身份链。 */
export function isBrowserStorageId(value: unknown): value is string {
  return typeof value === "string" && BROWSER_STORAGE_ID_PATTERN.test(value);
}

export function isBrowserSafeInteger(value: unknown, minimum = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

const BROWSER_TAB_ID_PATTERN = /^browser:[0-9a-z]{1,16}$/;

/**
 * `genId("browser:")` 的产出形状。标签 id 会被当成持久化文件的 key 和 IPC 的目标标识，
 * 两处都不能放宽；主进程与 Renderer 共用这一份判据，不各写一份正则。
 */
export function isBrowserTabId(value: unknown): value is string {
  return typeof value === "string" && BROWSER_TAB_ID_PATTERN.test(value);
}
