/**
 * `show_widget` 流式工具参数的容错增量解析器。
 *
 * 模型流式生成 `tool-call-delta` 时，参数是尚未闭合的 JSON 对象前缀。这里从根对象 `{` 开始按词法扫描顶层键值，
 * 提取已出现或正在流式增长的 `title`、`loading_messages` 与 `widget_code`：
 * - 完整 JSON 直接走 `JSON.parse` 快路径；
 * - 未闭合的字符串会解码已完整的转义序列，丢弃末尾半截 `\`、`\u00` 或悬空代理项，避免界面出现乱码闪烁；
 * - 严格在根对象深度识别键名，`widget_code` 内部的 ECharts 配置（如 `{"title": ...}`）不会覆盖顶层字段。
 */
import type { JsonValue } from "@/types";

interface ScannedString {
  value: string;
  closed: boolean;
  nextPos: number;
}

function isWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function skipWhitespace(raw: string, start: number): number {
  let pos = start;
  while (pos < raw.length && isWhitespace(raw.charCodeAt(pos))) pos += 1;
  return pos;
}

function parseHex4(raw: string, start: number): number | null {
  if (start + 4 > raw.length) return null;
  let value = 0;
  for (let i = 0; i < 4; i += 1) {
    const code = raw.charCodeAt(start + i);
    let digit: number;
    if (code >= 0x30 && code <= 0x39) digit = code - 0x30;
    else if (code >= 0x41 && code <= 0x46) digit = code - 0x41 + 10;
    else if (code >= 0x61 && code <= 0x66) digit = code - 0x61 + 10;
    else return null;
    value = (value << 4) | digit;
  }
  return value;
}

/**
 * 从 `start`（必须指向 `"`）扫描 JSON 字符串；流式截断在转义序列半途时，只保留已完整解码的前缀。
 */
function scanJsonString(raw: string, start: number): ScannedString {
  let pos = start + 1;
  let out = "";
  while (pos < raw.length) {
    const ch = raw.charCodeAt(pos);
    if (ch === 0x22 /* " */) {
      return { value: out, closed: true, nextPos: pos + 1 };
    }
    if (ch !== 0x5c /* \ */) {
      // 一次追加到下一个引号或反斜杠为止的整段，不逐字符拼接（widget_code 可达 256 KB）
      let end = pos + 1;
      while (end < raw.length) {
        const next = raw.charCodeAt(end);
        if (next === 0x22 || next === 0x5c) break;
        end += 1;
      }
      out += raw.slice(pos, end);
      pos = end;
      continue;
    }
    if (pos + 1 >= raw.length) {
      return { value: out, closed: false, nextPos: raw.length };
    }
    const esc = raw.charCodeAt(pos + 1);
    switch (esc) {
      case 0x22:
        out += '"';
        pos += 2;
        break;
      case 0x5c:
        out += "\\";
        pos += 2;
        break;
      case 0x2f:
        out += "/";
        pos += 2;
        break;
      case 0x62:
        out += "\b";
        pos += 2;
        break;
      case 0x66:
        out += "\f";
        pos += 2;
        break;
      case 0x6e:
        out += "\n";
        pos += 2;
        break;
      case 0x72:
        out += "\r";
        pos += 2;
        break;
      case 0x74:
        out += "\t";
        pos += 2;
        break;
      case 0x75: {
        const unit = parseHex4(raw, pos + 2);
        if (unit === null) {
          return { value: out, closed: false, nextPos: raw.length };
        }
        // 高位代理项若正好落在流末尾或低位代理项还没流完，暂不输出，避免半个 emoji 变成替换符
        if (unit >= 0xd800 && unit <= 0xdbff) {
          if (pos + 6 >= raw.length) {
            return { value: out, closed: false, nextPos: raw.length };
          }
          if (raw.charCodeAt(pos + 6) === 0x5c) {
            if (pos + 7 >= raw.length) {
              return { value: out, closed: false, nextPos: raw.length };
            }
            if (raw.charCodeAt(pos + 7) === 0x75) {
              const low = parseHex4(raw, pos + 8);
              if (low === null) {
                return { value: out, closed: false, nextPos: raw.length };
              }
              if (low >= 0xdc00 && low <= 0xdfff) {
                out += String.fromCodePoint(((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000);
                pos += 12;
                break;
              }
            }
          }
        }
        out += String.fromCharCode(unit);
        pos += 6;
        break;
      }
      default:
        out += raw[pos + 1]!;
        pos += 2;
        break;
    }
  }
  return { value: out, closed: false, nextPos: raw.length };
}

/**
 * 跳过顶层不关心的嵌套值（对象、数组、数字、布尔、null）。返回跳过后的下标，未闭合时返回 `null`。
 */
function skipCompositeOrPrimitive(raw: string, start: number): number | null {
  const first = raw.charCodeAt(start);
  if (first === 0x22 /* " */) {
    const str = scanJsonString(raw, start);
    return str.closed ? str.nextPos : null;
  }
  if (first === 0x7b /* { */ || first === 0x5b /* [ */) {
    let depth = 0;
    let pos = start;
    while (pos < raw.length) {
      const ch = raw.charCodeAt(pos);
      if (ch === 0x22 /* " */) {
        const str = scanJsonString(raw, pos);
        if (!str.closed) return null;
        pos = str.nextPos;
        continue;
      }
      if (ch === 0x7b || ch === 0x5b) depth += 1;
      else if (ch === 0x7d /* } */ || ch === 0x5d /* ] */) {
        depth -= 1;
        if (depth === 0) return pos + 1;
      }
      pos += 1;
    }
    return null;
  }
  let pos = start;
  while (pos < raw.length) {
    const ch = raw.charCodeAt(pos);
    if (isWhitespace(ch) || ch === 0x2c /* , */ || ch === 0x7d /* } */ || ch === 0x5d /* ] */) {
      return pos;
    }
    pos += 1;
  }
  return null;
}

/**
 * 把完整或半截 JSON 工具参数解析成键值对象，供流式 `ui/notifications/tool-input-partial` 投递给画布。
 */
export function parsePartialWidgetArgs(raw: string): Record<string, JsonValue> {
  const trimmed = raw.trim();
  if (trimmed === "") return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, JsonValue>;
    }
    return {};
  } catch {
    // 半截 JSON 走下面的词法增量扫描
  }

  let pos = skipWhitespace(raw, 0);
  if (pos >= raw.length || raw.charCodeAt(pos) !== 0x7b /* { */) return {};
  pos += 1;

  const out: Record<string, JsonValue> = {};
  while (pos < raw.length) {
    pos = skipWhitespace(raw, pos);
    while (pos < raw.length && raw.charCodeAt(pos) === 0x2c /* , */) {
      pos = skipWhitespace(raw, pos + 1);
    }
    if (pos >= raw.length || raw.charCodeAt(pos) === 0x7d /* } */) break;
    if (raw.charCodeAt(pos) !== 0x22 /* " */) break;

    const keyToken = scanJsonString(raw, pos);
    if (!keyToken.closed) break;
    pos = skipWhitespace(raw, keyToken.nextPos);
    if (pos >= raw.length || raw.charCodeAt(pos) !== 0x3a /* : */) break;
    pos = skipWhitespace(raw, pos + 1);
    if (pos >= raw.length) break;

    const valueChar = raw.charCodeAt(pos);
    if (valueChar === 0x22 /* " */) {
      const valToken = scanJsonString(raw, pos);
      out[keyToken.value] = valToken.value;
      if (!valToken.closed) break;
      pos = valToken.nextPos;
      continue;
    }
    if (valueChar === 0x5b /* [ */) {
      pos += 1;
      const items: JsonValue[] = [];
      let arrayClosed = false;
      while (pos < raw.length) {
        pos = skipWhitespace(raw, pos);
        while (pos < raw.length && raw.charCodeAt(pos) === 0x2c /* , */) {
          pos = skipWhitespace(raw, pos + 1);
        }
        if (pos >= raw.length) break;
        if (raw.charCodeAt(pos) === 0x5d /* ] */) {
          pos += 1;
          arrayClosed = true;
          break;
        }
        if (raw.charCodeAt(pos) === 0x22 /* " */) {
          const itemToken = scanJsonString(raw, pos);
          if (itemToken.closed || itemToken.value.length > 0) {
            items.push(itemToken.value);
          }
          if (!itemToken.closed) {
            pos = itemToken.nextPos;
            break;
          }
          pos = itemToken.nextPos;
          continue;
        }
        const skipped = skipCompositeOrPrimitive(raw, pos);
        if (skipped === null) break;
        pos = skipped;
      }
      out[keyToken.value] = items;
      if (!arrayClosed) break;
      continue;
    }

    const next = skipCompositeOrPrimitive(raw, pos);
    if (next === null) break;
    try {
      out[keyToken.value] = JSON.parse(raw.slice(pos, next)) as JsonValue;
    } catch {
      // 忽略尚未闭合的非字符串原语
    }
    pos = next;
  }

  return out;
}
