/** 文件字节与编辑器文本之间的差别：编辑器里换行只有 `\n`、没有 BOM，写回磁盘时按这里原样还原。 */
export interface TextFormat {
  bom: string;
  lineBreak: "\n" | "\r\n" | "\r";
}

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;

/** 拆出编辑器文本与原文件的写法。换行混用时取多数，一样多时取 `\n`。 */
export function parseTextFile(source: string): { text: string; format: TextFormat } {
  const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
  const crlf = count(source, /\r\n/g),
    lf = count(source, /\n/g) - crlf,
    cr = count(source, /\r/g) - crlf;
  const lineBreak = crlf > lf && crlf >= cr ? "\r\n" : cr > lf ? "\r" : "\n";
  return {
    text: source.slice(bom.length).replace(/\r\n?/g, "\n"),
    format: { bom, lineBreak },
  };
}

/** 按原文件的写法还原编辑器文本。 */
export function formatTextFile(text: string, format: TextFormat): string {
  return format.bom + (format.lineBreak === "\n" ? text : text.replace(/\n/g, format.lineBreak));
}
