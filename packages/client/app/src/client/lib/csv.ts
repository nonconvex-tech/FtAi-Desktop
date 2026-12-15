/**
 * 侧栏 CSV / TSV 表格预览的格式判断、编码解码与解析。
 *
 * - 表格视图只读；编辑仍走源码视图。非 UTF-8 文件只读展示，避免按 UTF-8 保存时把原编码转坏。
 * - 解析遵循 RFC 4180 的引号规则，并对未闭合引号等异常尽量容错；不引第三方依赖。
 * - 大文件按时间片异步解析并支持中止，避免整份文件同步解析堵住渲染线程。
 */

export type CsvDelimiter = "," | "\t" | ";" | "|";

/** CSV 文本的解码编码；仅 CSV/TSV 读取会返回，缺省按 UTF-8 处理。 */
export type CsvTextEncoding = "utf-8" | "utf-16le" | "utf-16be" | "gb18030";

/** 表格预览的行数保护上限；超过时只解析前这么多行并给出提示。 */
export const CSV_PREVIEW_MAX_ROWS = 200_000;

/** 表格预览的列数保护上限；超过时只渲染前这么多列并给出提示。 */
export const CSV_PREVIEW_MAX_COLUMNS = 200;

/** 超过该字符数改为异步分片解析，小文件保持同步，打开即可见。 */
export const CSV_ASYNC_PARSE_THRESHOLD = 256 * 1024;

export type CsvParseWarning =
  | { code: "unterminatedQuote" }
  | { code: "rowsTruncated"; maxRows: number };

export interface CsvParseResult {
  rows: string[][];
  delimiter: CsvDelimiter;
  warnings: CsvParseWarning[];
}

export interface CsvParseOptions {
  /** 指定后不再按内容识别分隔符。 */
  delimiter?: CsvDelimiter;
  maxRows?: number;
  signal?: AbortSignal;
}

/** 识别顺序即优先级：列数同样整齐时取靠前的，逗号优先。 */
const DELIMITERS: readonly CsvDelimiter[] = [",", ";", "\t", "|"];

/** 与 path.extname 一致：以点开头的文件名（如 .csv）没有扩展名。 */
function csvPreviewExtension(path: string): "csv" | "tsv" | null {
  const name = path.trim().replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  const extension = name.slice(dot + 1).toLowerCase();
  return extension === "csv" || extension === "tsv" ? extension : null;
}

export function isCsvPreviewPath(path: string): boolean {
  return csvPreviewExtension(path) !== null;
}

/** .tsv 按定义用 Tab 分隔，不按内容识别；.csv 返回 undefined，由内容决定。 */
export function csvDelimiterForPath(path: string): CsvDelimiter | undefined {
  return csvPreviewExtension(path) === "tsv" ? "\t" : undefined;
}

/** 前 8KB 内出现 NUL 基本可以判定为二进制，避免把压缩包、图片误当 GB18030 文本。 */
function hasNulByte(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

function decodeStrict(label: string, bytes: Uint8Array): string | null {
  try {
    // TextDecoder 默认会去掉开头的 BOM，不把 U+FEFF 留在第一列表头里。
    return new TextDecoder(label, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * 解码 CSV 字节：优先识别 BOM（UTF-8 / UTF-16），否则先按严格 UTF-8，再回退 GB18030。
 * GB18030 是中文版 Excel 导出 CSV 的默认编码；它几乎能解开任意字节，Windows-1252 等其它旧编码
 * 也会按它解出乱码。非 UTF-8 结果只读展示，乱码不会写回文件。
 * 含 NUL 或两种解码都失败时返回 null，交由「不支持预览」分支处理。
 */
export function decodeCsvBytes(
  bytes: Uint8Array,
): { text: string; encoding: CsvTextEncoding } | null {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    const text = decodeStrict("utf-8", bytes);
    return text === null ? null : { text, encoding: "utf-8" };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    const text = decodeStrict("utf-16le", bytes);
    return text === null ? null : { text, encoding: "utf-16le" };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const text = decodeStrict("utf-16be", bytes);
    return text === null ? null : { text, encoding: "utf-16be" };
  }
  if (hasNulByte(bytes)) return null;
  const utf8 = decodeStrict("utf-8", bytes);
  if (utf8 !== null) return { text: utf8, encoding: "utf-8" };
  const gb18030 = decodeStrict("gb18030", bytes);
  if (gb18030 !== null) return { text: gb18030, encoding: "gb18030" };
  return null;
}

/** 去掉开头 BOM 并统一成 \n；引号内的换行也保持单一 \n 便于渲染。 */
function prepareText(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

function isBlankRow(row: readonly string[]): boolean {
  return row.length === 1 && row[0] === "";
}

/**
 * 有状态的 CSV 解析器：同步解析一次喂完整段，异步解析分片喂入。
 * 分块边界可能落在转义引号的第二个引号前，因此用 pendingQuote 暂存判断。
 */
class CsvParserState {
  private field = "";
  private row: string[] = [];
  private inQuotes = false;
  private afterQuote = false;
  private pendingQuote = false;
  /** 当前字段从引号开始，用于区分明确写了 "" 的记录与空行。 */
  private fieldQuoted = false;
  /** 已读到、尚未写入的空行数；后面还有记录时才补成空记录，文件末尾的空行丢弃。 */
  private pendingBlankRows = 0;
  private truncated = false;
  private unterminatedQuote = false;
  private stopped = false;
  private readonly rows: string[][] = [];

  constructor(
    private readonly delimiter: CsvDelimiter,
    private readonly maxRows: number,
  ) {}

  feed(chunk: string, final: boolean): void {
    if (this.stopped) return;
    let index = 0;
    // 上一块末尾在引号内遇到一个引号，先看这一块首字符决定是转义还是闭合。
    if (this.pendingQuote) {
      if (chunk.length === 0) {
        if (final) {
          this.pendingQuote = false;
          this.inQuotes = false;
          this.afterQuote = true;
        }
      } else if (chunk[0] === '"') {
        this.field += '"';
        this.pendingQuote = false;
        index = 1;
      } else {
        this.pendingQuote = false;
        this.inQuotes = false;
        this.afterQuote = true;
      }
    }
    while (index < chunk.length && !this.stopped) {
      const char = chunk[index]!;
      if (this.inQuotes) {
        if (char === '"') {
          const next = chunk[index + 1];
          if (next === '"') {
            this.field += '"';
            index += 2;
            continue;
          }
          if (next === undefined && !final) {
            this.pendingQuote = true;
            index += 1;
            continue;
          }
          this.inQuotes = false;
          this.afterQuote = true;
          index += 1;
          continue;
        }
        this.field += char;
        index += 1;
        continue;
      }
      if (this.afterQuote) {
        if (char === this.delimiter) {
          this.row.push(this.field);
          this.field = "";
          this.afterQuote = false;
          this.fieldQuoted = false;
          index += 1;
          continue;
        }
        if (char === "\n") {
          this.completeRow();
          index += 1;
          continue;
        }
        // 闭合引号后、分隔符前出现的其它字符按容错保留，不丢数据。
        this.field += char;
        index += 1;
        continue;
      }
      if (char === '"' && this.field.length === 0) {
        this.inQuotes = true;
        this.fieldQuoted = true;
        index += 1;
        continue;
      }
      if (char === this.delimiter) {
        this.row.push(this.field);
        this.field = "";
        this.fieldQuoted = false;
        index += 1;
        continue;
      }
      if (char === "\n") {
        this.completeRow();
        index += 1;
        continue;
      }
      this.field += char;
      index += 1;
    }
    if (final && !this.stopped) {
      if (this.pendingQuote) {
        this.pendingQuote = false;
        this.inQuotes = false;
        this.afterQuote = true;
      }
      const hadPending =
        this.afterQuote || this.field.length > 0 || this.row.length > 0 || this.inQuotes;
      if (this.inQuotes) {
        this.unterminatedQuote = true;
        this.inQuotes = false;
      }
      if (hadPending) this.completeRow();
    }
  }

  private completeRow(): void {
    this.row.push(this.field);
    const row = this.row;
    const blank = isBlankRow(row) && !this.fieldQuoted;
    this.row = [];
    this.field = "";
    this.afterQuote = false;
    this.fieldQuoted = false;
    // 与表格软件一致，中间的空行保留为空记录，没有字段内换行时行号与源码一致。
    if (blank) {
      this.pendingBlankRows += 1;
      return;
    }
    for (; this.pendingBlankRows > 0; this.pendingBlankRows -= 1) {
      if (!this.pushRow([""])) return;
    }
    this.pushRow(row);
  }

  private pushRow(row: string[]): boolean {
    if (this.rows.length >= this.maxRows) {
      this.truncated = true;
      this.stopped = true;
      return false;
    }
    this.rows.push(row);
    return true;
  }

  result(): CsvParseResult {
    const warnings: CsvParseWarning[] = [];
    if (this.unterminatedQuote) warnings.push({ code: "unterminatedQuote" });
    if (this.truncated) warnings.push({ code: "rowsTruncated", maxRows: this.maxRows });
    return { rows: this.rows, delimiter: this.delimiter, warnings };
  }
}

const SNIFF_SAMPLE_CHARS = 64 * 1024;
const SNIFF_SAMPLE_ROWS = 20;

/**
 * 按 Papa Parse guessDelimiter 的思路识别分隔符：取前若干条记录（含表头），各候选分隔符下
 * 相邻记录列数差之和最小者胜，平均不足两列的候选不参与；列数同样整齐时按 DELIMITERS 顺序取。
 * 与 Papa Parse 不同，不要求平均列数更多，避免字段里成串的分号、逗号刷高列数而误判。
 * 引号内的分隔符由状态机忽略。没有多列结构时默认逗号。
 */
export function sniffDelimiter(text: string): CsvDelimiter {
  const complete = text.length <= SNIFF_SAMPLE_CHARS;
  const sample = prepareText(text.slice(0, SNIFF_SAMPLE_CHARS));
  let best: CsvDelimiter = ",";
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const delimiter of DELIMITERS) {
    const state = new CsvParserState(delimiter, SNIFF_SAMPLE_ROWS);
    // 样本被截断时不收尾，末尾的半条记录不参与统计。
    state.feed(sample, complete);
    const counts = state
      .result()
      .rows.filter((row) => !isBlankRow(row))
      .map((row) => row.length);
    if (counts.length === 0) continue;
    const average = counts.reduce((sum, count) => sum + count, 0) / counts.length;
    if (average < 2) continue;
    let delta = 0;
    for (let i = 1; i < counts.length; i += 1) delta += Math.abs(counts[i]! - counts[i - 1]!);
    if (delta < bestDelta) {
      best = delimiter;
      bestDelta = delta;
    }
  }
  return best;
}

/** 同步解析：适用于小文件或已运行在后台线程的场景。 */
export function parseCsv(
  rawText: string,
  options: Omit<CsvParseOptions, "signal"> = {},
): CsvParseResult {
  const text = prepareText(rawText);
  const delimiter = options.delimiter ?? sniffDelimiter(text);
  const state = new CsvParserState(delimiter, options.maxRows ?? CSV_PREVIEW_MAX_ROWS);
  state.feed(text, true);
  return state.result();
}

/** 超过时间片就先让出主线程，避免大文件解析期间界面掉帧。 */
const ASYNC_PARSE_SLICE_MS = 8;
const ASYNC_PARSE_CHUNK_CHARS = 64 * 1024;

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return new DOMException("Aborted", "AbortError");
}

/**
 * 异步分片解析：每约 8ms 让出一次事件循环，并在分片间响应中止。
 * 结果与非异步版本一致；数据量小时与 parseCsv 的差别仅在多几次微任务。
 */
export async function parseCsvAsync(
  rawText: string,
  options: CsvParseOptions = {},
): Promise<CsvParseResult> {
  const text = prepareText(rawText);
  const delimiter = options.delimiter ?? sniffDelimiter(text);
  const state = new CsvParserState(delimiter, options.maxRows ?? CSV_PREVIEW_MAX_ROWS);
  const signal = options.signal;
  let start = 0;
  let sliceStart = performance.now();
  while (start < text.length) {
    if (signal?.aborted) throw abortError(signal);
    let end = Math.min(start + ASYNC_PARSE_CHUNK_CHARS, text.length);
    // 不把代理对拆到两个分片，避免拼出半个字符。
    const lastCode = text.charCodeAt(end - 1);
    if (end < text.length && lastCode >= 0xd800 && lastCode <= 0xdbff) end += 1;
    state.feed(text.slice(start, end), false);
    start = end;
    if (performance.now() - sliceStart >= ASYNC_PARSE_SLICE_MS) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      sliceStart = performance.now();
    }
  }
  if (signal?.aborted) throw abortError(signal);
  state.feed("", true);
  return state.result();
}
