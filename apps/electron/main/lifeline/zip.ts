/** 最小的 zip 写出：诊断包里只有几个短路径的普通文件，用不上别的特性。 */
import { promisify } from "node:util";
import { crc32, deflateRaw } from "node:zlib";

const compress = promisify(deflateRaw);
/** 文件名是 UTF-8。 */
const FLAG_UTF8 = 0x0800;
const METHOD_DEFLATE = 8;
const VERSION = 20;

export interface ZipEntry {
  /** 包内路径，用 `/` 分隔。 */
  name: string;
  data: Uint8Array;
}

/** MS-DOS 的日期与时间，两秒一格，本地时间。 */
function dosTime(at: Date): { time: number; date: number } {
  return {
    time: (at.getHours() << 11) | (at.getMinutes() << 5) | (at.getSeconds() >> 1),
    date: ((at.getFullYear() - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate(),
  };
}

export async function zip(entries: readonly ZipEntry[], at: Date): Promise<Buffer> {
  const { time, date } = dosTime(at);
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const path = Buffer.from(name, "utf8");
    const packed = await compress(data);
    // 本地文件头与目录项里相同的一段
    const common = Buffer.alloc(26);
    common.writeUInt16LE(VERSION, 0);
    common.writeUInt16LE(FLAG_UTF8, 2);
    common.writeUInt16LE(METHOD_DEFLATE, 4);
    common.writeUInt16LE(time, 6);
    common.writeUInt16LE(date, 8);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(path.length, 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), common, path, packed]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.concat([Buffer.from("PK\x01\x02", "latin1"), Buffer.from([VERSION, 0]), common, tail, path]));
    files.push(local);
    offset += local.length;
  }
  const listing = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", 0, "latin1");
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(listing.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, listing, end]);
}

/** 从最新的日志往回留，压缩前总共不超过 `budget` 字节；放不下的那一份只留末尾。`logs` 从新到旧。 */
export function newestWithin(logs: readonly ZipEntry[], budget: number): ZipEntry[] {
  let left = budget;
  return logs.flatMap(({ name, data }) => {
    if (left <= 0) return [];
    const kept = data.subarray(Math.max(0, data.length - left));
    left -= kept.length;
    return [{ name, data: kept }];
  });
}
