import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import type { ArtifactAssetEntry } from '../types.ts'
import { ARTIFACT_QUOTAS, ArtifactError } from './security.ts'

const BLOB_URI_PATTERN = /^\/_blob\/([a-f0-9]{64}\.(png|jpg|jpeg|webp|gif|svg|woff2|woff|ttf|otf))$/

const ALLOWED_MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  woff2: 'font/woff2',
  woff: 'font/woff',
  ttf: 'font/ttf',
  otf: 'font/otf',
}

interface BlobsIndex {
  readonly schemaVersion: 1
  readonly items: Record<string, ArtifactAssetEntry>
}

/** 原子写入文件（Windows 上 rename 无法覆盖目标，需先删旧文件）。 */
export function writeFileAtomically(filePath: string, data: Uint8Array | string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const tempPath = join(dirname(filePath), `.${basename(filePath)}.${process.pid}-${nonce}.tmp`)
  try {
    writeFileSync(tempPath, data)
    if (process.platform === 'win32' && existsSync(filePath)) {
      unlinkSync(filePath)
    }
    renameSync(tempPath, filePath)
  } catch (error) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath)
    } catch {}
    throw error
  }
}

function startsWithBytes(buf: Uint8Array, prefix: readonly number[]): boolean {
  if (buf.length < prefix.length) return false
  for (let i = 0; i < prefix.length; i++) {
    if (buf[i] !== prefix[i]) return false
  }
  return true
}

/**
 * 结合扩展名与文件头魔数验证资产类型，阻止伪装扩展名的二进制文件进入资产库。
 */
export function detectAllowedAsset(fileName: string, bytes: Uint8Array): { ext: string; mime: string } {
  const rawExt = extname(fileName).slice(1).toLowerCase()
  const mime = ALLOWED_MIME_BY_EXT[rawExt]
  if (!mime) {
    throw new ArtifactError('unsupported_asset_type', `Unsupported asset extension: ".${rawExt || 'none'}"`, {
      fileName,
      allowed: Object.keys(ALLOWED_MIME_BY_EXT),
    })
  }
  if (bytes.byteLength === 0) {
    throw new ArtifactError('empty_asset', 'Asset file is empty', { fileName })
  }
  if (bytes.byteLength > ARTIFACT_QUOTAS.maxAssetBytes) {
    throw new ArtifactError('asset_too_large', `Asset exceeds ${String(ARTIFACT_QUOTAS.maxAssetBytes)} bytes`, {
      fileName,
      size: bytes.byteLength,
      maxBytes: ARTIFACT_QUOTAS.maxAssetBytes,
    })
  }

  let validMagic = false
  if (rawExt === 'png') {
    validMagic = startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  } else if (rawExt === 'jpg' || rawExt === 'jpeg') {
    validMagic = startsWithBytes(bytes, [0xff, 0xd8, 0xff])
  } else if (rawExt === 'gif') {
    validMagic =
      startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
      startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  } else if (rawExt === 'webp') {
    validMagic =
      bytes.byteLength >= 12 &&
      startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46]) &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
  } else if (rawExt === 'svg') {
    const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 2048))
    validMagic = /<svg[\s>]/i.test(head)
  } else if (rawExt === 'woff2') {
    validMagic = startsWithBytes(bytes, [0x77, 0x4f, 0x46, 0x32])
  } else if (rawExt === 'woff') {
    validMagic = startsWithBytes(bytes, [0x77, 0x4f, 0x46, 0x46])
  } else if (rawExt === 'ttf') {
    validMagic =
      startsWithBytes(bytes, [0x00, 0x01, 0x00, 0x00]) ||
      startsWithBytes(bytes, [0x74, 0x72, 0x75, 0x65])
  } else if (rawExt === 'otf') {
    validMagic = startsWithBytes(bytes, [0x4f, 0x54, 0x54, 0x4f])
  }

  if (!validMagic) {
    throw new ArtifactError('invalid_asset_magic', `File content does not match extension ".${rawExt}"`, {
      fileName,
      ext: rawExt,
    })
  }
  return { ext: rawExt === 'jpeg' ? 'jpg' : rawExt, mime }
}

function readBlobsIndex(instanceDir: string): BlobsIndex {
  const indexPath = join(instanceDir, 'blobs.json')
  if (!existsSync(indexPath)) {
    return { schemaVersion: 1, items: {} }
  }
  try {
    const parsed = JSON.parse(readFileSync(indexPath, 'utf8')) as Partial<BlobsIndex>
    if (parsed && typeof parsed.items === 'object' && parsed.items !== null) {
      return { schemaVersion: 1, items: { ...parsed.items } }
    }
  } catch {
    // 索引损坏时退化为空索引，避免阻塞读取
  }
  return { schemaVersion: 1, items: {} }
}

function writeBlobsIndex(instanceDir: string, index: BlobsIndex): void {
  writeFileAtomically(join(instanceDir, 'blobs.json'), JSON.stringify(index, null, 2))
}

/** 将二进制资产按 SHA-256 去重写入实例 `blobs/` 目录，并返回可引用的 `/_blob/<sha>.<ext>` 地址。 */
export function storeBlobAsset(instanceDir: string, originalName: string, bytes: Uint8Array): ArtifactAssetEntry {
  const { ext, mime } = detectAllowedAsset(originalName, bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const fileName = `${sha256}.${ext}`
  const uri = `/_blob/${fileName}`
  const blobsDir = join(instanceDir, 'blobs')
  const targetPath = join(blobsDir, fileName)

  const index = readBlobsIndex(instanceDir)
  const existing = index.items[fileName]
  if (existing && existsSync(targetPath)) {
    return existing
  }

  writeFileAtomically(targetPath, bytes)
  const entry: ArtifactAssetEntry = {
    uri,
    sha256,
    ext,
    mime,
    name: basename(originalName) || fileName,
    size: bytes.byteLength,
    createdAt: new Date().toISOString(),
  }
  index.items[fileName] = entry
  writeBlobsIndex(instanceDir, index)
  return entry
}

export function listBlobAssets(instanceDir: string): ArtifactAssetEntry[] {
  const index = readBlobsIndex(instanceDir)
  return Object.values(index.items).sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

export function hasBlobUri(instanceDir: string, uri: string): boolean {
  const match = BLOB_URI_PATTERN.exec(uri)
  if (!match) return false
  return existsSync(join(instanceDir, 'blobs', match[1]!))
}

export function readBlobAssetBytes(instanceDir: string, uri: string): { bytes: Buffer; mime: string } | null {
  const match = BLOB_URI_PATTERN.exec(uri)
  if (!match) return null
  const fileName = match[1]!
  const ext = match[2]!
  const targetPath = join(instanceDir, 'blobs', fileName)
  if (!existsSync(targetPath)) return null
  return {
    bytes: readFileSync(targetPath),
    mime: ALLOWED_MIME_BY_EXT[ext] ?? 'application/octet-stream',
  }
}
