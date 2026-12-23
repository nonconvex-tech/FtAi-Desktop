import { expect, it } from "vitest";
import { formatTextFile, parseTextFile } from "@/lib/text-format";

it.each(["", "one", "a\nb\n", "a\r\nb\r\n", "a\rb\r", "\uFEFFa\r\nb", "\uFEFF"])(
  "换行统一的文件原样往返：%j",
  (source) => {
    const { text, format } = parseTextFile(source);
    expect(text).not.toMatch(/\r|^\uFEFF/);
    expect(formatTextFile(text, format)).toBe(source);
  },
);

it("换行混用时按多数写回，一样多时用 \\n", () => {
  const roundTrip = (source: string) => {
    const { text, format } = parseTextFile(source);
    return formatTextFile(text, format);
  };
  expect(roundTrip("a\r\nb\r\nc\n")).toBe("a\r\nb\r\nc\r\n");
  expect(roundTrip("a\nb\nc\r\n")).toBe("a\nb\nc\n");
  expect(roundTrip("a\r\nb\n")).toBe("a\nb\n");
});
