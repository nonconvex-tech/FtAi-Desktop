/**
 * Markdown 表格的复制与导出。
 *
 * 从渲染后的 `<table>` 读出看得到的文字：提及、公式、图片占位在渲染时都已变成可见文字，不必在 AST 上重做一遍。
 * 这里只把表格换成 CSV、Markdown、HTML 与 Excel 的内容；另存为、落盘与剪贴板由服务层负责。
 */
import type { CellObject, SheetData } from "write-excel-file/universal";

export type TableAlign = "left" | "center" | "right";
export interface TableCell {
  text: string;
  /** 整格的文字都加粗（部分加粗不算）。 */
  bold: boolean;
  align?: TableAlign;
}
/** 第一行是表头。markdown-it 已按表头补齐短行、丢掉多出的单元格，各行列数相同。 */
export type TableData = TableCell[][];
export type TableFileFormat = "csv" | "xlsx";

/** 批注编号由批注插进正文，不是表格内容。 */
const SKIPPED = "[data-chat-annotation-marker]";

/** 元素里看得到的文字（连续空白合并、首尾去空），以及这些文字是否全部加粗。 */
function readText(element: Element): { text: string; bold: boolean } {
  const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let text = "", bold = true;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const parent = node.parentElement;
    if (parent?.closest(SKIPPED)) continue;
    text += node.data;
    if (node.data.trim() && !parent?.closest("strong, b")) bold = false;
  }
  text = text.replace(/\s+/g, " ").trim();
  return { text, bold: bold && text !== "" };
}

export function readTable(table: HTMLTableElement): TableData {
  return Array.from(table.rows, (row) => Array.from(row.cells, (cell) => {
    const align = cell.style.textAlign;
    return { ...readText(cell), ...(align === "left" || align === "center" || align === "right" ? { align } : {}) };
  }));
}

/** 一个块元素若是标题，或整段只有加粗文字的段落（模型常把「**表格二：…**」当小标题），返回它的文字；否则为空串。 */
function headingOf(block: Element | null | undefined): string {
  if (!block) return "";
  if (/^H[1-6]$/.test(block.tagName)) return readText(block).text;
  if (block.tagName !== "P") return "";
  const { text, bold } = readText(block);
  return bold ? text : "";
}

/**
 * 表格的标题：紧邻上方的标题或加粗段落；没有时为空串。
 * 表格是 `.markdown-html` 容器里的首个块时，上方的块在前一个容器的末尾，一并查看。
 */
export function tableHeading(card: Element): string {
  const wrapper = card.parentElement;
  const previousWrapper = wrapper?.classList.contains("markdown-html") ? wrapper.previousElementSibling : null;
  return headingOf(card.previousElementSibling) || headingOf(previousWrapper?.lastElementChild);
}

/** 纯数字：可带正负号、千分位逗号、小数与末尾百分号。 */
const NUMBER = /^([+-]?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(%?)$/;
/** 表格软件会当成公式的开头（OWASP 的 CSV 注入清单）。 */
const FORMULA_START = /^[=+\-@\t\r]/;

function csvField(text: string): string {
  // 纯数字（如 -3.21%）表格软件按数值读入，不会执行；加了前缀反而会在 Excel 里显示出 `'`。
  const safe = FORMULA_START.test(text) && !NUMBER.test(text) ? `'${text}` : text;
  return /[",\r\n]|^\s|\s$/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** UTF-8 带 BOM（Excel 才按 UTF-8 读中文），CRLF 换行，字段按 RFC 4180 转义。 */
export function tableToCsv(table: TableData): string {
  return `\uFEFF${table.map((row) => row.map((cell) => csvField(cell.text)).join(",")).join("\r\n")}\r\n`;
}

const MARKDOWN_ALIGN: Record<TableAlign | "none", string> = { left: ":---", center: ":---:", right: "---:", none: "---" };

export function tableToMarkdown(table: TableData): string {
  const [header = [], ...rows] = table;
  const line = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
  const cells = (row: readonly TableCell[]) => row.map((cell) => cell.text.replace(/\|/g, "\\|"));
  return [line(cells(header)), line(header.map((cell) => MARKDOWN_ALIGN[cell.align ?? "none"])), ...rows.map((row) => line(cells(row)))].join("\n");
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** 剪贴板用的干净表格：粘到 Excel、飞书、Word 里是表格，保留对齐与整格加粗。 */
export function tableToHtml(table: TableData): string {
  const [header = [], ...rows] = table;
  const cell = (tag: "th" | "td", value: TableCell) => {
    const text = escapeHtml(value.text);
    return `<${tag}${value.align ? ` style="text-align:${value.align}"` : ""}>${tag === "td" && value.bold ? `<b>${text}</b>` : text}</${tag}>`;
  };
  const body = rows.map((row) => `<tr>${row.map((value) => cell("td", value)).join("")}</tr>`).join("");
  return `<table><thead><tr>${header.map((value) => cell("th", value)).join("")}</tr></thead><tbody>${body}</tbody></table>`;
}

/**
 * 写成数值的单元格与沿用原文样子的显示格式（小数位、千分位、百分号、正号）。
 * 以 0 开头的整数（股票代码 000001）与超过 15 位有效数字（Excel 的精度）仍按文本写，否则会丢掉原文。
 */
export function excelNumber(text: string): { value: number; format: string } | null {
  const match = NUMBER.exec(text);
  if (!match) return null;
  const [, sign, integer, fraction = "", percent] = match;
  const digits = integer.replace(/,/g, "");
  if (digits.length > 1 && digits.startsWith("0")) return null;
  if ((digits + fraction).replace(/^0+/, "").length > 15) return null;
  // 按十进制指数换算百分比，避免 1.1 / 100 这类二进制误差写进单元格。
  const value = Number(`${sign === "-" ? "-" : ""}${digits}.${fraction || "0"}e${percent ? -2 : 0}`) || 0;
  const format = `${integer.includes(",") ? "#,##0" : "0"}${fraction ? `.${"0".repeat(fraction.length)}` : ""}${percent}`;
  return { value, format: sign === "+" ? `+${format};-${format};${format}` : format };
}

/** 中日韩文字与 emoji 在表格软件里约占两个字符宽。 */
const WIDE = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]|\p{Extended_Pictographic}/u;

function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) width += WIDE.test(char) ? 2 : 1;
  return width;
}

const BORDER = { borderColor: "#D9D9D9", borderStyle: "thin" } as const;
const HEADER_FILL = "#F2F2F2";

/** Excel 的单元格与列宽：表头加粗加底色，全部细边框、自动换行、顶端对齐；列宽按最长的单元格估算，限制在 8～50 个字符。 */
export function tableSheet(table: TableData): { data: SheetData; columns: { width: number }[] } {
  const columns = (table[0] ?? []).map((_, index) => {
    const widest = Math.max(...table.map((row) => displayWidth(row[index]?.text ?? "")));
    return { width: Math.min(50, Math.max(8, widest + 2)) };
  });
  const data = table.map((row, rowIndex) => row.map((cell): CellObject => {
    const style = { ...BORDER, wrap: true, alignVertical: "top" as const, ...(cell.align ? { align: cell.align } : {}) };
    if (rowIndex === 0) return { ...style, fontWeight: "bold", backgroundColor: HEADER_FILL, value: cell.text, type: String };
    const number = excelNumber(cell.text);
    return {
      ...style,
      ...(cell.bold ? { fontWeight: "bold" as const } : {}),
      ...(number ? { value: number.value, type: Number, format: number.format } : { value: cell.text, type: String }),
    };
  }));
  return { data, columns };
}

/** Excel 文件的字节；表格软件不会把文本单元格当公式执行，所以这里不需要 CSV 那样的前缀。 */
export async function tableToXlsx(table: TableData): Promise<Uint8Array> {
  // 按需导入（同 highlight.js）。界面包目前构建成单个文件，生成库会打进包里，约 70 KB；
  // 表格不大时它在主线程同步压缩，单个文件超过约 160 KB 才起 Web Worker。
  const { default: writeXlsxFile } = await import("write-excel-file/universal");
  const { data, columns } = tableSheet(table);
  const blob = await writeXlsxFile(data, { sheet: "Sheet1", columns, stickyRowsCount: 1 }).toBlob();
  return new Uint8Array(await blob.arrayBuffer());
}

function fileStamp(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
}

/**
 * `<标题>_<时间>.<扩展名>`：按顺序取第一个清理后不为空的标题。
 * 去掉 Windows 不允许的字符与控制字符；首尾的点和空格也去掉（Windows 会吞掉结尾的点，开头的点在 macOS 上是隐藏文件）；最长 60 个字符。
 */
export function tableFileName(titles: readonly string[], format: TableFileFormat, now = new Date()): string {
  const clean = (value: string) => Array.from(value.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim())
    .slice(0, 60).join("").replace(/^[.\s]+|[.\s]+$/g, "");
  const title = titles.map(clean).find(Boolean) ?? "";
  return `${title}_${fileStamp(now)}.${format}`;
}
