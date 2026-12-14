import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  ArtifactAssetEntry,
  ArtifactEvent,
  ArtifactFileEntry,
  ArtifactMeta,
  ArtifactSummary,
  ArtifactWatchFrame,
} from '../types.ts'
import { hasBlobUri, listBlobAssets, readBlobAssetBytes, storeBlobAsset, writeFileAtomically } from './blobs.ts'
import type { ArtifactTypeRegistry, ValidationIssue } from './registry.ts'
import {
  ARTIFACT_QUOTAS,
  ArtifactError,
  assertValidArtifactUuid,
  isValidArtifactUuid,
  normalizeProjectPath,
  resolveConfinedPath,
} from './security.ts'

export interface WritePatchInput {
  readonly id: string
  readonly baseVersion: number
  readonly title?: string
  readonly files?: Readonly<Record<string, string>>
  readonly remove?: readonly string[]
}

export interface WritePatchResult {
  readonly meta: ArtifactMeta
  readonly changedPaths: readonly string[]
  readonly removedPaths: readonly string[]
  readonly warnings: readonly ValidationIssue[]
}

interface VersionChangeRecord {
  readonly version: number
  readonly paths: readonly string[]
}

/** 递归收集目录内所有文件的相对路径（POSIX 格式）与元数据。 */
function walkProjectFiles(projectDir: string, prefix = 'project'): ArtifactFileEntry[] {
  if (!existsSync(projectDir)) return []
  const entries: ArtifactFileEntry[] = []
  for (const name of readdirSync(projectDir)) {
    const fullPath = join(projectDir, name)
    const st = statSync(fullPath)
    const rel = `${prefix}/${name}`
    if (st.isDirectory()) {
      entries.push(...walkProjectFiles(fullPath, rel))
    } else if (st.isFile()) {
      entries.push({
        path: rel,
        size: st.size,
        updatedAt: st.mtime.toISOString(),
      })
    }
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path))
}

/** 统计目录总字节数与文件数（含 `blobs/` 与 `project/`，用于实例级配额检查）。 */
function measureDirectory(dir: string): { bytes: number; files: number } {
  if (!existsSync(dir)) return { bytes: 0, files: 0 }
  let bytes = 0
  let files = 0
  for (const name of readdirSync(dir)) {
    const fullPath = join(dir, name)
    const st = statSync(fullPath)
    if (st.isDirectory()) {
      const sub = measureDirectory(fullPath)
      bytes += sub.bytes
      files += sub.files
    } else if (st.isFile()) {
      bytes += st.size
      files += 1
    }
  }
  return { bytes, files }
}

/**
 * 通用文档产物托管存储：
 * - 统一落盘于 `$FTAI_HOST_HOME/artifacts/<uuid>/`；
 * - 单实例内存串行写锁 + 原子文件替换；
 * - 基于 `meta.version` 的乐观并发控制（OCC），并保留最近 32 个版本的变更路径用于冲突提示；
 * - 强配额限制与路径隔离。
 */
export class ArtifactStore {
  private readonly locks = new Map<string, Promise<void>>()
  private readonly versionHistory = new Map<string, VersionChangeRecord[]>()
  private readonly listeners = new Set<(event: ArtifactEvent) => void>()

  constructor(
    private readonly rootDir: string,
    private readonly registry: ArtifactTypeRegistry,
  ) {
    mkdirSync(this.rootDir, { recursive: true })
  }

  subscribe(listener: (event: ArtifactEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 每次连接都先订阅再确认就绪。界面收到首帧后才补读快照，期间的写入已入队，不会漏掉。 */
  async *watchEvents(signal: AbortSignal): AsyncGenerator<ArtifactWatchFrame, void> {
    if (signal.aborted) return
    const queue: ArtifactEvent[] = []
    let notify: (() => void) | undefined
    const wake = () => {
      notify?.()
      notify = undefined
    }
    const unsubscribe = this.subscribe((event) => {
      queue.push(event)
      wake()
    })
    signal.addEventListener('abort', wake, { once: true })
    try {
      yield { kind: 'ready' }
      while (!signal.aborted) {
        const event = queue.shift()
        if (event) yield event
        else await new Promise<void>((resolve) => { notify = resolve })
      }
    } finally {
      signal.removeEventListener('abort', wake)
      unsubscribe()
    }
  }

  private emit(event: ArtifactEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // 单个订阅者异常不影响其他监听者与主写入流程
      }
    }
  }

  /** 每个 `artifactId` 独立串行队列，避免同一实例并发写入导致元数据与文件状态撕裂。 */
  private async withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => next)
    this.locks.set(id, tail)
    await previous
    try {
      return await fn()
    } finally {
      release()
      if (this.locks.get(id) === tail) {
        this.locks.delete(id)
      }
    }
  }

  /** 供同属核心底座的批注子存储复用单实例串行写锁，避免并发写撕裂。 */
  runExclusive<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const safeId = assertValidArtifactUuid(id)
    return this.withLock(safeId, fn)
  }

  /** 广播产物级事件到所有远端订阅者（供核心子模块复用事件流）。 */
  emitEvent(event: ArtifactEvent): void {
    this.emit(event)
  }

  instanceDir(id: string): string {
    const safeId = assertValidArtifactUuid(id)
    return resolveConfinedPath(this.rootDir, safeId)
  }

  private readMetaUnlocked(id: string): ArtifactMeta {
    const dir = this.instanceDir(id)
    const metaPath = join(dir, 'meta.json')
    if (!existsSync(metaPath)) {
      throw new ArtifactError('artifact_not_found', `Artifact not found: "${id}"`, { id })
    }
    try {
      return JSON.parse(readFileSync(metaPath, 'utf8')) as ArtifactMeta
    } catch {
      throw new ArtifactError('artifact_corrupted', `Artifact metadata is corrupted: "${id}"`, { id })
    }
  }

  private writeMetaUnlocked(meta: ArtifactMeta): void {
    const dir = this.instanceDir(meta.id)
    writeFileAtomically(join(dir, 'meta.json'), JSON.stringify(meta, null, 2))
  }

  private readAllProjectTextUnlocked(id: string): Map<string, string> {
    const dir = this.instanceDir(id)
    const projectDir = join(dir, 'project')
    const entries = walkProjectFiles(projectDir)
    const map = new Map<string, string>()
    for (const entry of entries) {
      const rel = entry.path.slice('project/'.length)
      const abs = resolveConfinedPath(projectDir, rel, true)
      map.set(entry.path, readFileSync(abs, 'utf8'))
    }
    return map
  }

  private countItemsUnlocked(meta: ArtifactMeta, projectFiles?: Map<string, string>): number {
    const def = this.registry.get(meta.type)
    if (!def?.countItems) return 0
    const files = projectFiles ?? this.readAllProjectTextUnlocked(meta.id)
    return def.countItems(files)
  }

  private recordVersionChange(id: string, version: number, paths: readonly string[]): void {
    const list = this.versionHistory.get(id) ?? []
    list.push({ version, paths: [...paths] })
    if (list.length > ARTIFACT_QUOTAS.maxHistoryVersions) {
      list.splice(0, list.length - ARTIFACT_QUOTAS.maxHistoryVersions)
    }
    this.versionHistory.set(id, list)
  }

  private changedPathsSince(id: string, baseVersion: number): string[] {
    const list = this.versionHistory.get(id) ?? []
    const set = new Set<string>()
    for (const record of list) {
      if (record.version > baseVersion) {
        for (const p of record.paths) set.add(p)
      }
    }
    return [...set].sort()
  }

  async create(typeKey: string, title: string, sessionId?: string): Promise<ArtifactMeta> {
    const def = this.registry.require(typeKey)
    const normalizedTitle = title.trim() || def.displayName.en
    const id = randomUUID()
    const now = new Date().toISOString()

    return this.withLock(id, async () => {
      const dir = this.instanceDir(id)
      mkdirSync(join(dir, 'project'), { recursive: true })
      mkdirSync(join(dir, 'blobs'), { recursive: true })
      const meta: ArtifactMeta = {
        schemaVersion: 1,
        id,
        type: def.key,
        title: normalizedTitle,
        version: 1,
        ...(sessionId ? { sessionId } : {}),
        createdAt: now,
        updatedAt: now,
      }
      this.writeMetaUnlocked(meta)
      this.emit({ kind: 'artifact/created', artifact: meta, slideCount: 0 })
      return meta
    })
  }

  getMeta(id: string): ArtifactMeta {
    return this.readMetaUnlocked(id)
  }

  listFiles(id: string): { meta: ArtifactMeta; files: ArtifactFileEntry[]; assets: ArtifactAssetEntry[] } {
    const meta = this.readMetaUnlocked(id)
    const dir = this.instanceDir(id)
    return {
      meta,
      files: walkProjectFiles(join(dir, 'project')),
      assets: listBlobAssets(dir),
    }
  }

  readFiles(id: string, paths: readonly string[]): { meta: ArtifactMeta; files: Record<string, string>; missing: string[] } {
    if (paths.length === 0 || paths.length > ARTIFACT_QUOTAS.maxReadPaths) {
      throw new ArtifactError(
        'invalid_read_paths',
        `paths must contain 1 to ${String(ARTIFACT_QUOTAS.maxReadPaths)} project paths`,
        { count: paths.length, max: ARTIFACT_QUOTAS.maxReadPaths },
      )
    }
    const meta = this.readMetaUnlocked(id)
    const projectDir = join(this.instanceDir(id), 'project')
    const files: Record<string, string> = {}
    const missing: string[] = []
    for (const raw of paths) {
      const normalized = normalizeProjectPath(raw)
      const rel = normalized.slice('project/'.length)
      const abs = resolveConfinedPath(projectDir, rel)
      if (!existsSync(abs)) {
        missing.push(normalized)
        continue
      }
      const safeAbs = resolveConfinedPath(projectDir, rel, true)
      files[normalized] = readFileSync(safeAbs, 'utf8')
    }
    return { meta, files, missing }
  }

  readAllProjectFiles(id: string): { meta: ArtifactMeta; files: Map<string, string>; assets: ArtifactAssetEntry[] } {
    const meta = this.readMetaUnlocked(id)
    const dir = this.instanceDir(id)
    return {
      meta,
      files: this.readAllProjectTextUnlocked(id),
      assets: listBlobAssets(dir),
    }
  }

  readBlob(id: string, uri: string): { bytes: Buffer; mime: string } | null {
    const dir = this.instanceDir(id)
    return readBlobAssetBytes(dir, uri)
  }

  async uploadAsset(id: string, originalName: string, bytes: Uint8Array): Promise<ArtifactAssetEntry> {
    const safeId = assertValidArtifactUuid(id)
    return this.withLock(safeId, async () => {
      this.readMetaUnlocked(safeId)
      const dir = this.instanceDir(safeId)
      const current = measureDirectory(dir)
      if (current.bytes + bytes.byteLength > ARTIFACT_QUOTAS.maxInstanceBytes) {
        throw new ArtifactError('instance_quota_exceeded', 'Artifact instance storage quota (256 MiB) exceeded', {
          currentBytes: current.bytes,
          addedBytes: bytes.byteLength,
          maxBytes: ARTIFACT_QUOTAS.maxInstanceBytes,
        })
      }
      if (current.files + 1 > ARTIFACT_QUOTAS.maxInstanceFiles) {
        throw new ArtifactError('instance_file_limit_exceeded', 'Artifact instance file limit (512) exceeded', {
          currentFiles: current.files,
          maxFiles: ARTIFACT_QUOTAS.maxInstanceFiles,
        })
      }
      return storeBlobAsset(dir, originalName, bytes)
    })
  }

  async writePatch(input: WritePatchInput): Promise<WritePatchResult> {
    const safeId = assertValidArtifactUuid(input.id)
    return this.withLock(safeId, async () => {
      const meta = this.readMetaUnlocked(safeId)
      if (input.baseVersion !== meta.version) {
        const changed = this.changedPathsSince(safeId, input.baseVersion)
        throw new ArtifactError(
          'version_conflict',
          `Artifact was modified since version ${String(input.baseVersion)}. Read the changed files before retrying.`,
          {
            current_version: meta.version,
            changed_paths: changed,
          },
        )
      }

      const normalizedWrites = new Map<string, string>()
      let writeBytes = 0
      if (input.files) {
        for (const [rawPath, content] of Object.entries(input.files)) {
          if (typeof content !== 'string') {
            throw new ArtifactError('invalid_file_content', `Content for "${rawPath}" must be a UTF-8 string`, {
              path: rawPath,
            })
          }
          const normalized = normalizeProjectPath(rawPath)
          writeBytes += Buffer.byteLength(content, 'utf8')
          normalizedWrites.set(normalized, content)
        }
      }

      const normalizedRemoves = new Set<string>()
      for (const rawPath of input.remove ?? []) {
        const normalized = normalizeProjectPath(rawPath)
        if (!normalizedWrites.has(normalized)) {
          normalizedRemoves.add(normalized)
        }
      }

      const totalTouchedFiles = normalizedWrites.size + normalizedRemoves.size
      if (totalTouchedFiles > ARTIFACT_QUOTAS.maxWriteFiles) {
        throw new ArtifactError(
          'write_file_limit_exceeded',
          `Single write cannot touch more than ${String(ARTIFACT_QUOTAS.maxWriteFiles)} files`,
          { touched: totalTouchedFiles, maxFiles: ARTIFACT_QUOTAS.maxWriteFiles },
        )
      }
      if (writeBytes > ARTIFACT_QUOTAS.maxWriteBytes) {
        throw new ArtifactError(
          'write_quota_exceeded',
          `Single write payload exceeds ${String(ARTIFACT_QUOTAS.maxWriteBytes)} bytes`,
          { bytes: writeBytes, maxBytes: ARTIFACT_QUOTAS.maxWriteBytes },
        )
      }

      // 构建落盘后的完整内存视图，先校验配额与类型规则，任何失败都不污染磁盘。
      const dir = this.instanceDir(safeId)
      const projectDir = join(dir, 'project')
      const currentFiles = this.readAllProjectTextUnlocked(safeId)
      const nextFiles = new Map(currentFiles)
      for (const removePath of normalizedRemoves) {
        nextFiles.delete(removePath)
      }
      for (const [writePath, content] of normalizedWrites) {
        nextFiles.set(writePath, content)
      }

      const blobsUsage = measureDirectory(join(dir, 'blobs'))
      let nextProjectBytes = 0
      for (const content of nextFiles.values()) {
        nextProjectBytes += Buffer.byteLength(content, 'utf8')
      }
      const nextTotalBytes = blobsUsage.bytes + nextProjectBytes
      const nextTotalFiles = blobsUsage.files + nextFiles.size
      if (nextTotalBytes > ARTIFACT_QUOTAS.maxInstanceBytes) {
        throw new ArtifactError('instance_quota_exceeded', 'Artifact instance storage quota (256 MiB) exceeded', {
          totalBytes: nextTotalBytes,
          maxBytes: ARTIFACT_QUOTAS.maxInstanceBytes,
        })
      }
      if (nextTotalFiles > ARTIFACT_QUOTAS.maxInstanceFiles) {
        throw new ArtifactError('instance_file_limit_exceeded', 'Artifact instance file limit (512) exceeded', {
          totalFiles: nextTotalFiles,
          maxFiles: ARTIFACT_QUOTAS.maxInstanceFiles,
        })
      }

      const changedPaths = [...normalizedWrites.keys()].sort()
      const removedPaths = [...normalizedRemoves].sort()
      const def = this.registry.require(meta.type)
      const validation = await def.validateWrite({
        artifactId: safeId,
        strictness: def.strictness,
        nextFiles,
        changedPaths,
        removedPaths,
        hasBlobUri: (uri) => hasBlobUri(dir, uri),
      })
      if (!validation.ok) {
        throw new ArtifactError('validation_failed', 'Artifact write failed validation', {
          errors: validation.errors,
          warnings: validation.warnings,
        })
      }

      // 校验通过后执行原子落盘
      for (const [writePath, content] of normalizedWrites) {
        const rel = writePath.slice('project/'.length)
        const abs = resolveConfinedPath(projectDir, rel)
        writeFileAtomically(abs, content)
      }
      for (const removePath of normalizedRemoves) {
        const rel = removePath.slice('project/'.length)
        const abs = resolveConfinedPath(projectDir, rel)
        if (existsSync(abs)) {
          unlinkSync(abs)
        }
      }

      const nextTitle = input.title?.trim() || meta.title
      const nextMeta: ArtifactMeta = {
        ...meta,
        title: nextTitle,
        version: meta.version + 1,
        updatedAt: new Date().toISOString(),
      }
      this.writeMetaUnlocked(nextMeta)
      this.recordVersionChange(safeId, nextMeta.version, [...changedPaths, ...removedPaths])

      const slideCount = this.countItemsUnlocked(nextMeta, nextFiles)
      this.emit({
        kind: 'artifact/updated',
        artifact: nextMeta,
        changedPaths,
        removedPaths,
        slideCount,
      })

      return {
        meta: nextMeta,
        changedPaths,
        removedPaths,
        warnings: validation.warnings,
      }
    })
  }

  async rename(id: string, title: string): Promise<ArtifactMeta> {
    const safeId = assertValidArtifactUuid(id)
    const nextTitle = title.trim()
    if (!nextTitle) {
      throw new ArtifactError('invalid_title', 'Artifact title cannot be empty')
    }
    return this.withLock(safeId, async () => {
      const meta = this.readMetaUnlocked(safeId)
      const nextMeta: ArtifactMeta = {
        ...meta,
        title: nextTitle.slice(0, 120),
        updatedAt: new Date().toISOString(),
      }
      this.writeMetaUnlocked(nextMeta)
      const slideCount = this.countItemsUnlocked(nextMeta)
      this.emit({ kind: 'artifact/renamed', artifact: nextMeta, slideCount })
      return nextMeta
    })
  }

  async deleteArtifact(id: string): Promise<boolean> {
    const safeId = assertValidArtifactUuid(id)
    return this.withLock(safeId, async () => {
      const dir = this.instanceDir(safeId)
      if (!existsSync(dir)) return false
      let sessionId: string | undefined
      try {
        sessionId = this.readMetaUnlocked(safeId).sessionId
      } catch {}
      rmSync(dir, { recursive: true, force: true })
      this.versionHistory.delete(safeId)
      this.emit({ kind: 'artifact/deleted', artifactId: safeId, ...(sessionId ? { sessionId } : {}) })
      return true
    })
  }

  listBySession(sessionId: string): ArtifactSummary[] {
    if (!existsSync(this.rootDir)) return []
    const summaries: ArtifactSummary[] = []
    for (const entry of readdirSync(this.rootDir)) {
      if (!isValidArtifactUuid(entry)) continue
      try {
        const meta = this.readMetaUnlocked(entry)
        if (meta.sessionId !== sessionId) continue
        summaries.push({
          id: meta.id,
          type: meta.type,
          title: meta.title,
          version: meta.version,
          slideCount: this.countItemsUnlocked(meta),
          ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
          updatedAt: meta.updatedAt,
        })
      } catch {
        // 忽略损坏或正在清理的实例目录
      }
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  async deleteBySession(sessionId: string): Promise<number> {
    const linked = this.listBySession(sessionId)
    let deleted = 0
    for (const item of linked) {
      if (await this.deleteArtifact(item.id)) deleted += 1
    }
    return deleted
  }
}
