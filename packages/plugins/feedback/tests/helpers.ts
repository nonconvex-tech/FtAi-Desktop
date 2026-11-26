/** 测试用：解开 `.tar.gz`，逐条给出路径、正文与头部字段，并核对每个头的校验和。 */
import { gunzipSync } from 'node:zlib'

export interface UntarredEntry {
  text: string
  mode: number
  mtime: number
  uname: string
  gname: string
}

function field(block: Buffer, start: number, length: number): string {
  const raw = block.subarray(start, start + length)
  const end = raw.indexOf(0)
  return raw.subarray(0, end < 0 ? length : end).toString('utf8')
}

export function untar(bytes: Uint8Array): Map<string, UntarredEntry> {
  const tar = gunzipSync(bytes)
  const entries = new Map<string, UntarredEntry>()
  let offset = 0
  while (offset + 512 <= tar.length) {
    const block = tar.subarray(offset, offset + 512)
    if (block.every((byte) => byte === 0)) break
    const copy = Buffer.from(block)
    copy.fill(0x20, 148, 156)
    const sum = copy.reduce((total, byte) => total + byte, 0)
    if (parseInt(field(block, 148, 8), 8) !== sum) throw new Error(`bad checksum at ${String(offset)}`)
    const size = parseInt(field(block, 124, 12), 8)
    const data = tar.subarray(offset + 512, offset + 512 + size)
    entries.set(field(block, 0, 100), {
      text: data.toString('utf8'),
      mode: parseInt(field(block, 100, 8), 8),
      mtime: parseInt(field(block, 136, 12), 8),
      uname: field(block, 265, 32),
      gname: field(block, 297, 32),
    })
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return entries
}
