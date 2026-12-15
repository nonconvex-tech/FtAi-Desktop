import { describe, expect, it } from "vitest";
import {
  csvDelimiterForPath,
  decodeCsvBytes,
  isCsvPreviewPath,
  parseCsv,
  parseCsvAsync,
  sniffDelimiter,
} from "@/lib/csv";

function utf16Bytes(text: string, littleEndian: boolean): Uint8Array {
  const bytes = new Uint8Array(2 + text.length * 2);
  bytes[0] = littleEndian ? 0xff : 0xfe;
  bytes[1] = littleEndian ? 0xfe : 0xff;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const high = code >> 8;
    const low = code & 0xff;
    bytes[2 + i * 2] = littleEndian ? low : high;
    bytes[3 + i * 2] = littleEndian ? high : low;
  }
  return bytes;
}

describe("CSV 格式判断", () => {
  it("按扩展名识别 csv/tsv，大小写不敏感，点开头文件没有扩展名", () => {
    expect(isCsvPreviewPath("/a/data.CSV")).toBe(true);
    expect(isCsvPreviewPath("C:\\a\\data.tsv")).toBe(true);
    expect(isCsvPreviewPath("data.txt")).toBe(false);
    expect(isCsvPreviewPath("/a/.csv")).toBe(false);
    expect(isCsvPreviewPath("")).toBe(false);
  });

  it(".tsv 固定用 Tab，.csv 交给内容识别", () => {
    expect(csvDelimiterForPath("/a/data.TSV")).toBe("\t");
    expect(csvDelimiterForPath("/a/data.csv")).toBeUndefined();
    expect(
      parseCsv("id\tdesc\n1\tx, y, z\n2\tp, q, r\n", { delimiter: "\t" }).rows,
    ).toEqual([
      ["id", "desc"],
      ["1", "x, y, z"],
      ["2", "p, q, r"],
    ]);
  });
});

describe("CSV 解析", () => {
  it("处理引号、转义引号、字段内换行与 CRLF", () => {
    const source =
      'name,note\r\n"张三","你好, ""世界"""\r\n李四,"第一行\n第二行"\r\n';
    expect(parseCsv(source)).toEqual({
      rows: [
        ["name", "note"],
        ["张三", '你好, "世界"'],
        ["李四", "第一行\n第二行"],
      ],
      delimiter: ",",
      warnings: [],
    });
  });

  it("去掉开头的 BOM，中间空行保留为空记录，文件末尾的空行不算记录", () => {
    expect(parseCsv("\uFEFFa,b\n1,2\n").rows).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    expect(parseCsv("a;b\n\n1;2\n\n\n").rows).toEqual([["a", "b"], [""], ["1", "2"]]);
    expect(parseCsv("name\nAlice\n\nBob\n").rows).toEqual([["name"], ["Alice"], [""], ["Bob"]]);
    expect(parseCsv('""\n').rows).toEqual([[""]]);
    expect(parseCsv("").rows).toEqual([]);
  });

  it("自动识别逗号、Tab、分号与竖线，引号里的分隔符不参与判断", () => {
    expect(sniffDelimiter("a;b;c\n1;2;3\n")).toBe(";");
    expect(sniffDelimiter("a\tb\tc\n1\t2\t3\n")).toBe("\t");
    expect(sniffDelimiter("a|b|c\n1|2|3\n")).toBe("|");
    expect(sniffDelimiter('a;b\n"x,y";z\n')).toBe(";");
    expect(sniffDelimiter("single\ncolumn\n")).toBe(",");
  });

  it("按列数是否整齐识别分隔符，字段里成串的其它分隔符不会胜出", () => {
    expect(sniffDelimiter("id,tags\n1,a;b;c;d\n2,e;f;g;h\n")).toBe(",");
    expect(sniffDelimiter("id,path\n1,a|b|c\n2,d|e|f\n")).toBe(",");
    expect(sniffDelimiter("a;b;c\n1,5;2,3;4\n7,1;8;9\n")).toBe(";");
  });

  it("未闭合引号给出提示并尽量保留内容", () => {
    const result = parseCsv('a,b\n"oops,1');
    expect(result.warnings).toEqual([{ code: "unterminatedQuote" }]);
    expect(result.rows).toEqual([["a", "b"], ["oops,1"]]);
  });

  it("超过行数上限时截断并给出提示", () => {
    const result = parseCsv("a\nb\nc\n", { maxRows: 2 });
    expect(result.rows).toEqual([["a"], ["b"]]);
    expect(result.warnings).toEqual([{ code: "rowsTruncated", maxRows: 2 }]);
  });

  it("异步解析与同步解析结果一致，能跨分片边界处理转义引号", async () => {
    const boundaryText = 'a\n"' + "x".repeat(65532) + '""y"';
    const [syncResult, asyncResult] = await Promise.all([
      Promise.resolve(parseCsv(boundaryText)),
      parseCsvAsync(boundaryText),
    ]);
    expect(asyncResult).toEqual(syncResult);
    expect(asyncResult.rows[1]?.[0]?.endsWith('"y')).toBe(true);
  });

  it("异步解析响应中止信号", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(
      parseCsvAsync("a,b\n1,2\n", { signal: controller.signal }),
    ).rejects.toThrow("cancelled");
  });
});

describe("CSV 编码解码", () => {
  const encoder = new TextEncoder();

  it("识别 UTF-8 与 BOM", () => {
    const plain = encoder.encode("a,b\n1,2");
    expect(decodeCsvBytes(plain)).toEqual({ text: "a,b\n1,2", encoding: "utf-8" });
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...plain]);
    expect(decodeCsvBytes(bom)).toEqual({ text: "a,b\n1,2", encoding: "utf-8" });
  });

  it("识别 UTF-16LE/BE 的 BOM", () => {
    const text = "姓名,年龄\n张三,18";
    expect(decodeCsvBytes(utf16Bytes(text, true))).toEqual({ text, encoding: "utf-16le" });
    expect(decodeCsvBytes(utf16Bytes(text, false))).toEqual({ text, encoding: "utf-16be" });
  });

  it("非 UTF-8 中文 CSV 回退 GB18030，含 NUL 的二进制拒绝", () => {
    const gbk = new Uint8Array([
      0xd0, 0xd5, 0xc3, 0xfb, 0x2c, 0xc4, 0xea, 0xc1, 0xe4, 0x0a, 0xd5, 0xc5, 0xc8, 0xfd, 0x2c, 0x31,
      0x38,
    ]);
    expect(decodeCsvBytes(gbk)).toEqual({ text: "姓名,年龄\n张三,18", encoding: "gb18030" });
    expect(decodeCsvBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d]))).toBeNull();
  });
});
