/**
 * 通用工具调用流式参数的 O(N) 增量词法扫描器。
 *
 * 模型流式生成大体积工具参数（如 `write` 写长脚本、`bash` 拼 heredoc）时，不能每次增量都对累计字符串
 * 从头跑 `JSON.parse`（O(n²)）。本扫描器按字节推进顶层对象状态机：
 * - 实时提取行头展示所需的短元数据字段（`file_path`、`path`、`description`、`display_title`、`url`、`query`、`command` 前缀）；
 * - 仅对 `write`、`edit`、`bash`、`pwsh` 的正文大字段保留有界尾部滑窗（最多 4 KB），供达到 2 KB 门槛后按需展开预览；
 * - 同步累计 UTF-8 字节数与估算 token 数，不持有完整原始参数字符串。
 */

import type { JsonValue } from "@/types";
import { addTextToTokenCounter, createTokenEstimateCounter, tokenCounterEstimate } from "./chat-token-estimate";

/** 达到该参数体积（字节）后才提供流式内容尾部预览，避免短工具调用出现多余折叠箭头。 */
export const STREAMING_TOOL_PREVIEW_MIN_BYTES = 2048;

/** 展开预览最多保留的末尾字符数（约 4 KB）。 */
export const STREAMING_TOOL_PREVIEW_MAX_CHARS = 4096;

/** 尾部滑窗触发裁剪的缓冲区上限，摊薄 slice 次数。 */
const PREVIEW_BUFFER_COMPACT_LIMIT = STREAMING_TOOL_PREVIEW_MAX_CHARS * 2;

/** 单个元数据字段最多保留的字符数，避免异常长字段撑大状态。 */
const MAX_META_FIELD_CHARS = 512;

/** 命令工具在缺少 description 时的主行摘要前缀上限。 */
const MAX_COMMAND_SUMMARY_CHARS = 240;

/** 顶层键名采集上限。 */
const MAX_KEY_CHARS = 64;

/** 截断预览开头时向后寻找首个换行符的最大距离，让首行从完整行头开始。 */
const CLEAN_LINE_SEARCH_LIMIT = 200;

const META_KEYS = new Set(["file_path", "path", "description", "display_title", "url", "query"]);

/** 预览字段优先级：edit 的 `new_string` 优先于 `old_string`，切到 `new_string` 时替换预览内容。 */
function previewFieldPriority(toolName: string, key: string): number {
  if (toolName === "write" && key === "content") return 1;
  if (toolName === "edit") {
    if (key === "new_string") return 2;
    if (key === "old_string") return 1;
  }
  if ((toolName === "bash" || toolName === "pwsh") && key === "command") return 1;
  return 0;
}

function isCommandTool(toolName: string): boolean {
  return toolName === "bash" || toolName === "pwsh";
}

function isWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function hexValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
}

/** O(delta) 估算字符串的 UTF-8 字节数，避免每次增量分配 Uint8Array。 */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4;
        i += 1;
        continue;
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

type RootState =
  | "beforeObject"
  | "expectKeyOrEnd"
  | "inKey"
  | "expectColon"
  | "expectValue"
  | "inStringValue"
  | "inNested"
  | "inPrimitive"
  | "done";

type EscapeState = "none" | "slash" | "unicode";

export interface PartialToolArgsSnapshot {
  /** 已提取到的顶层短字段（可安全传给工具标题/路径推导）。 */
  args: Record<string, JsonValue>;
  /** 已累计接收的原始参数 UTF-8 字节数。 */
  bytes: number;
  /** 按流式增量估算的已生成 token 数。 */
  estimatedTokens: number;
  /** 达到体积门槛且存在内容大字段时的尾部预览文本。 */
  preview?: string;
  /** 尾部预览是否经过头部截断。 */
  previewTruncated?: boolean;
}

export class PartialToolArgsScanner {
  private readonly toolName: string;
  private readonly tokenCounter = createTokenEstimateCounter();
  private readonly fields: Record<string, string> = {};

  private totalBytes = 0;
  private state: RootState = "beforeObject";
  private currentKey = "";
  private currentMetaBuf = "";
  private captureMeta = false;
  private captureCommandHead = false;
  private capturePreview = false;
  private activePreviewPriority = 0;
  private previewBuf = "";
  private previewTrimmed = false;

  // 字符串转义跨分片状态
  private escape: EscapeState = "none";
  private unicodeDigits = 0;
  private unicodeValue = 0;
  private pendingHighSurrogate: number | null = null;
  private awaitingLowSurrogateSlash = false;

  // 嵌套对象/数组跳过状态
  private nestedDepth = 0;
  private nestedInString = false;
  private nestedEscape = false;

  constructor(toolName: string) {
    this.toolName = toolName;
  }

  /**
   * 喂入一段新的 `argumentsDelta`，返回本次增量是否首次拿到或更新了影响行头的短元信息。
   */
  push(delta: string): { metadataChanged: boolean } {
    if (!delta) return { metadataChanged: false };
    this.totalBytes += utf8ByteLength(delta);
    addTextToTokenCounter(this.tokenCounter, delta);

    let metadataChanged = false;
    let i = 0;
    while (i < delta.length && this.state !== "done") {
      const code = delta.charCodeAt(i);
      switch (this.state) {
        case "beforeObject":
          if (isWhitespace(code)) {
            i += 1;
          } else if (code === 0x7b /* { */) {
            this.state = "expectKeyOrEnd";
            i += 1;
          } else {
            this.state = "done";
          }
          break;

        case "expectKeyOrEnd":
          if (isWhitespace(code) || code === 0x2c /* , */) {
            i += 1;
          } else if (code === 0x7d /* } */) {
            this.state = "done";
            i += 1;
          } else if (code === 0x22 /* " */) {
            this.currentKey = "";
            this.resetStringDecoder();
            this.state = "inKey";
            i += 1;
          } else {
            this.state = "done";
          }
          break;

        case "inKey":
          i = this.consumeString(delta, i, (piece) => {
            if (this.currentKey.length < MAX_KEY_CHARS) {
              this.currentKey += piece.slice(0, MAX_KEY_CHARS - this.currentKey.length);
            }
          }, () => {
            this.state = "expectColon";
          });
          break;

        case "expectColon":
          if (isWhitespace(code)) {
            i += 1;
          } else if (code === 0x3a /* : */) {
            this.state = "expectValue";
            i += 1;
          } else {
            this.state = "done";
          }
          break;

        case "expectValue":
          if (isWhitespace(code)) {
            i += 1;
          } else if (code === 0x22 /* " */) {
            this.startStringValue();
            i += 1;
          } else if (code === 0x7b /* { */ || code === 0x5b /* [ */) {
            this.nestedDepth = 1;
            this.nestedInString = false;
            this.nestedEscape = false;
            this.state = "inNested";
            i += 1;
          } else {
            this.state = "inPrimitive";
            i += 1;
          }
          break;

        case "inStringValue": {
          const hadMeta = this.captureMeta || this.captureCommandHead;
          const prevMetaLen = this.currentMetaBuf.length;
          i = this.consumeString(delta, i, (piece) => {
            this.onStringValuePiece(piece);
          }, () => {
            if (this.captureMeta || this.captureCommandHead) {
              this.fields[this.currentKey] = this.currentMetaBuf;
              metadataChanged = true;
            }
            this.captureMeta = false;
            this.captureCommandHead = false;
            this.capturePreview = false;
            this.state = "expectKeyOrEnd";
          });
          if (hadMeta && this.currentMetaBuf.length !== prevMetaLen) {
            metadataChanged = true;
          }
          break;
        }

        case "inNested":
          i = this.consumeNested(delta, i);
          break;

        case "inPrimitive":
          if (isWhitespace(code) || code === 0x2c /* , */ || code === 0x7d /* } */) {
            this.state = code === 0x7d ? "done" : "expectKeyOrEnd";
            if (code === 0x7d) i += 1;
          } else {
            i += 1;
          }
          break;
      }
    }
    return { metadataChanged };
  }

  snapshot(): PartialToolArgsSnapshot {
    const args: Record<string, JsonValue> = { ...this.fields };
    // 正在流式解码中的短元信息也即时暴露，避免长 description 等字段未闭合时标题空白
    if (this.state === "inStringValue" && (this.captureMeta || this.captureCommandHead) && this.currentMetaBuf.length > 0) {
      args[this.currentKey] = this.currentMetaBuf;
    }

    const result: PartialToolArgsSnapshot = {
      args,
      bytes: this.totalBytes,
      estimatedTokens: tokenCounterEstimate(this.tokenCounter),
    };

    if (this.totalBytes >= STREAMING_TOOL_PREVIEW_MIN_BYTES && this.previewBuf.length > 0) {
      let preview = this.previewBuf;
      let truncated = this.previewTrimmed;
      if (preview.length > STREAMING_TOOL_PREVIEW_MAX_CHARS) {
        preview = preview.slice(preview.length - STREAMING_TOOL_PREVIEW_MAX_CHARS);
        truncated = true;
      }
      if (truncated) {
        const nl = preview.indexOf("\n");
        if (nl >= 0 && nl <= CLEAN_LINE_SEARCH_LIMIT && nl + 1 < preview.length) {
          preview = preview.slice(nl + 1);
        }
      }
      if (preview.length > 0) {
        result.preview = preview;
        result.previewTruncated = truncated;
      }
    }

    return result;
  }

  private resetStringDecoder(): void {
    this.escape = "none";
    this.unicodeDigits = 0;
    this.unicodeValue = 0;
    this.pendingHighSurrogate = null;
    this.awaitingLowSurrogateSlash = false;
  }

  private startStringValue(): void {
    this.resetStringDecoder();
    this.currentMetaBuf = "";
    this.captureMeta = META_KEYS.has(this.currentKey);
    this.captureCommandHead = isCommandTool(this.toolName) && this.currentKey === "command";

    const priority = previewFieldPriority(this.toolName, this.currentKey);
    if (priority > 0 && priority >= this.activePreviewPriority) {
      if (priority > this.activePreviewPriority || this.previewBuf.length > 0) {
        this.previewBuf = "";
        this.previewTrimmed = false;
      }
      this.activePreviewPriority = priority;
      this.capturePreview = true;
    } else {
      this.capturePreview = false;
    }
    this.state = "inStringValue";
  }

  private onStringValuePiece(piece: string): void {
    if (!piece) return;
    if (this.captureMeta) {
      const remaining = MAX_META_FIELD_CHARS - this.currentMetaBuf.length;
      if (remaining > 0) this.currentMetaBuf += piece.slice(0, remaining);
    } else if (this.captureCommandHead) {
      const remaining = MAX_COMMAND_SUMMARY_CHARS - this.currentMetaBuf.length;
      if (remaining > 0) this.currentMetaBuf += piece.slice(0, remaining);
    }
    if (this.capturePreview) {
      this.previewBuf += piece;
      if (this.previewBuf.length > PREVIEW_BUFFER_COMPACT_LIMIT) {
        this.previewBuf = this.previewBuf.slice(this.previewBuf.length - STREAMING_TOOL_PREVIEW_MAX_CHARS);
        this.previewTrimmed = true;
      }
    }
  }

  private consumeString(
    delta: string,
    start: number,
    emit: (piece: string) => void,
    onClose: () => void,
  ): number {
    let i = start;
    const flushPendingSurrogate = () => {
      if (this.pendingHighSurrogate !== null) {
        emit(String.fromCharCode(this.pendingHighSurrogate));
        this.pendingHighSurrogate = null;
        this.awaitingLowSurrogateSlash = false;
      }
    };

    while (i < delta.length) {
      const code = delta.charCodeAt(i);
      if (this.escape === "none") {
        // 刚收完高位代理项 `\uD8xx`，检查紧随其后的是否是低位代理项转义 `\uDCxx`
        if (this.pendingHighSurrogate !== null) {
          if (code === 0x5c /* \ */) {
            this.escape = "slash";
            this.awaitingLowSurrogateSlash = true;
            i += 1;
            continue;
          }
          flushPendingSurrogate();
        }
        if (code === 0x22 /* " */) {
          flushPendingSurrogate();
          onClose();
          return i + 1;
        }
        if (code === 0x5c /* \ */) {
          this.escape = "slash";
          i += 1;
          continue;
        }
        // 批量切片扫描普通字符，避免逐字符拼接
        let end = i + 1;
        while (end < delta.length) {
          const next = delta.charCodeAt(end);
          if (next === 0x22 || next === 0x5c) break;
          end += 1;
        }
        emit(delta.slice(i, end));
        i = end;
        continue;
      }

      if (this.escape === "slash") {
        if (code === 0x75 /* u */) {
          this.escape = "unicode";
          this.unicodeDigits = 0;
          this.unicodeValue = 0;
          i += 1;
          continue;
        }
        if (this.awaitingLowSurrogateSlash) {
          flushPendingSurrogate();
        }
        this.escape = "none";
        switch (code) {
          case 0x22: emit('"'); break;
          case 0x5c: emit("\\"); break;
          case 0x2f: emit("/"); break;
          case 0x62: emit("\b"); break;
          case 0x66: emit("\f"); break;
          case 0x6e: emit("\n"); break;
          case 0x72: emit("\r"); break;
          case 0x74: emit("\t"); break;
          default: emit(delta[i]!); break;
        }
        i += 1;
        continue;
      }

      // this.escape === "unicode"
      const digit = hexValue(code);
      if (digit < 0) {
        flushPendingSurrogate();
        this.escape = "none";
        this.unicodeDigits = 0;
        this.unicodeValue = 0;
        continue;
      }
      this.unicodeValue = (this.unicodeValue << 4) | digit;
      this.unicodeDigits += 1;
      i += 1;
      if (this.unicodeDigits === 4) {
        const unit = this.unicodeValue;
        this.escape = "none";
        this.unicodeDigits = 0;
        this.unicodeValue = 0;
        if (this.pendingHighSurrogate !== null) {
          const high = this.pendingHighSurrogate;
          this.pendingHighSurrogate = null;
          this.awaitingLowSurrogateSlash = false;
          if (unit >= 0xdc00 && unit <= 0xdfff) {
            emit(String.fromCodePoint(((high - 0xd800) << 10) + (unit - 0xdc00) + 0x10000));
            continue;
          }
          emit(String.fromCharCode(high));
        }
        if (unit >= 0xd800 && unit <= 0xdbff) {
          this.pendingHighSurrogate = unit;
        } else {
          emit(String.fromCharCode(unit));
        }
      }
    }
    return i;
  }

  private consumeNested(delta: string, start: number): number {
    let i = start;
    while (i < delta.length) {
      const code = delta.charCodeAt(i);
      i += 1;
      if (this.nestedInString) {
        if (this.nestedEscape) {
          this.nestedEscape = false;
        } else if (code === 0x5c /* \ */) {
          this.nestedEscape = true;
        } else if (code === 0x22 /* " */) {
          this.nestedInString = false;
        }
        continue;
      }
      if (code === 0x22 /* " */) {
        this.nestedInString = true;
      } else if (code === 0x7b /* { */ || code === 0x5b /* [ */) {
        this.nestedDepth += 1;
      } else if (code === 0x7d /* } */ || code === 0x5d /* ] */) {
        this.nestedDepth -= 1;
        if (this.nestedDepth === 0) {
          this.state = "expectKeyOrEnd";
          return i;
        }
      }
    }
    return i;
  }
}
