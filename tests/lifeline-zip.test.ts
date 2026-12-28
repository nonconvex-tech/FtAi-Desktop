/** 诊断包的 zip：按格式读回来与写进去的一致。 */
import { describe, expect, it } from "vitest";
import { crc32, inflateRawSync } from "node:zlib";
import { zip } from "../apps/electron/main/lifeline/zip";

/** 照中央目录逐项读出。 */
function unzip(archive: Buffer): Record<string, string> {
  const end = archive.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
  const files: Record<string, string> = {};
  let at = archive.readUInt32LE(end + 16);
  for (let index = 0; index < archive.readUInt16LE(end + 10); index += 1) {
    expect(archive.toString("latin1", at, at + 4)).toBe("PK\x01\x02");
    const [checksum, packed, size] = [16, 20, 24].map((offset) => archive.readUInt32LE(at + offset)) as [number, number, number];
    const nameLength = archive.readUInt16LE(at + 28);
    const name = archive.toString("utf8", at + 46, at + 46 + nameLength);
    const local = archive.readUInt32LE(at + 42);
    expect(archive.toString("latin1", local, local + 4)).toBe("PK\x03\x04");
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = inflateRawSync(archive.subarray(start, start + packed));
    expect(data.length).toBe(size);
    expect(crc32(data)).toBe(checksum);
    files[name] = data.toString("utf8");
    at += 46 + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
  }
  return files;
}

describe("诊断包", () => {
  it("写进去的文件原样读得出来", async () => {
    const entries = { "info.json": "{}", "logs/2026-12-28.log": "一行日志\n".repeat(5_000), "empty.txt": "" };
    const archive = await zip(Object.entries(entries).map(([name, text]) => ({ name, data: Buffer.from(text, "utf8") })), new Date(2026, 11, 28, 9, 30));
    expect(unzip(archive)).toEqual(entries);
  });
});
