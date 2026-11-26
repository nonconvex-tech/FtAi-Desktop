/**
 * 埋点属性净化。
 *
 * 独立成模块是为了可被 node:test 直接导入——本文件不依赖 Vite 别名与 Tauri API，
 * 与 tauri/thread-binding.ts 的做法一致。
 */

/** 单个属性字符串值上限，超出截断。 */
export const MAX_PROPERTY_STRING_LENGTH = 512;
/** 净化后 properties 序列化上限。后端限 16 KiB，此处留一半余量避免序列化差异导致 400。 */
export const MAX_PROPERTIES_BYTES = 8 * 1024;

/**
 * 属性值只允许标量。
 *
 * 不含 object/array 是刻意的：嵌套结构是对话内容、文件内容混入埋点的唯一途径，
 * 用类型系统挡住比靠代码评审可靠。
 */
export type TrackingPropertyValue = string | number | boolean | null | undefined;
export type TrackingProperties = Record<string, TrackingPropertyValue>;
export type SanitizedProperties = Record<string, string | number | boolean | null>;

/**
 * 净化事件属性。返回 null 表示整条事件应被丢弃。
 *
 * 丢弃而非「尽力修补」的理由：属性形状不符预期说明调用方写错了，
 * 静默发出半截数据会让分析侧得到错误结论，不如整条不发并留下日志。
 */
export function sanitizeProperties(properties: TrackingProperties): SanitizedProperties | null {
  const result: SanitizedProperties = {};

  for (const [key, value] of Object.entries(properties)) {
    // undefined 视为「未提供」，剔除该键即可，不影响其余属性。
    if (value === undefined) continue;

    if (value === null || typeof value === "boolean") {
      result[key] = value;
      continue;
    }

    if (typeof value === "number") {
      // NaN/Infinity 无法被 JSON 正确表达，会被序列化成 null 而静默失真。
      if (!Number.isFinite(value)) return null;
      result[key] = value;
      continue;
    }

    if (typeof value === "string") {
      result[key] =
        value.length > MAX_PROPERTY_STRING_LENGTH
          ? value.slice(0, MAX_PROPERTY_STRING_LENGTH)
          : value;
      continue;
    }

    // 对象、数组、函数、symbol、bigint 一律拒绝。
    return null;
  }

  if (new TextEncoder().encode(JSON.stringify(result)).length > MAX_PROPERTIES_BYTES) {
    return null;
  }

  return result;
}
