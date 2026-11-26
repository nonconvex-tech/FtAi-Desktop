/**
 * 最小的 tar 写出：只写普通文件，USTAR 头的取值同旧版 Rust（tar crate 的 new_ustar）。
 * 包里只有固定的几个短路径，用不上长路径扩展。
 */

export interface TarEntry {
  /** 包内路径，UTF-8 至多 100 字节。 */
  name: string
  data: Uint8Array
}

const BLOCK = 512
const OWNER = 'ftai'

/** 定长八进制字段：数字左补零占满 `width - 1` 位，最后一位 NUL。 */
function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, '0') + '\0'
}

function header(entry: TarEntry, mtimeSeconds: number): Buffer {
  const block = Buffer.alloc(BLOCK)
  const name = Buffer.from(entry.name, 'utf8')
  if (name.length > 100) throw new Error(`tar entry name is too long: ${entry.name}`)
  name.copy(block, 0)
  block.write(octal(0o600, 8), 100, 'ascii')
  block.write(octal(0, 8), 108, 'ascii')
  block.write(octal(0, 8), 116, 'ascii')
  block.write(octal(entry.data.length, 12), 124, 'ascii')
  block.write(octal(mtimeSeconds, 12), 136, 'ascii')
  block.write('0', 156, 'ascii')
  block.write('ustar\0', 257, 'ascii')
  block.write('00', 263, 'ascii')
  block.write(OWNER, 265, 'ascii')
  block.write(OWNER, 297, 'ascii')
  // 校验和按校验和字段全为空格时计算：六位八进制、NUL、空格
  block.fill(0x20, 148, 156)
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  return block
}

/**
 * 打包（未压缩）：每个条目属主与属组为 `ftai`、uid 与 gid 为 0、权限 0600、修改时间统一，末尾两块全零。
 * @param entries - 按给定顺序写入。
 * @param mtimeSeconds - 全部条目的修改时间（Unix 秒）。
 */
export function tarEntries(entries: readonly TarEntry[], mtimeSeconds: number): Buffer {
  const chunks: Uint8Array[] = []
  for (const entry of entries) {
    chunks.push(header(entry, mtimeSeconds), entry.data)
    const padding = (BLOCK - (entry.data.length % BLOCK)) % BLOCK
    if (padding > 0) chunks.push(Buffer.alloc(padding))
  }
  chunks.push(Buffer.alloc(BLOCK * 2))
  return Buffer.concat(chunks)
}
