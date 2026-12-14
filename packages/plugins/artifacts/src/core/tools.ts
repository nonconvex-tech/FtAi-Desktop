import type { Context } from 'cordis'
import { defineTool, type ToolDefinition, type ToolExecution } from '@ftai/plugin-sdk/host'
import type { ArtifactCommentStore } from './comments.ts'
import type { ArtifactTypeRegistry } from './registry.ts'
import { ARTIFACT_QUOTAS, ArtifactError, UNTRUSTED_ARTIFACT_DATA_NOTE } from './security.ts'
import { linkArtifactToSession } from './session-link.ts'
import type { ArtifactStore } from './store.ts'

export const ARTIFACT_TOOLS = {
  describe: 'artifact_describe',
  create: 'artifact_create',
  listFiles: 'artifact_list_files',
  read: 'artifact_read',
  write: 'artifact_write',
  uploadAsset: 'artifact_upload_asset',
  commentsList: 'artifact_comments_list',
  commentReply: 'artifact_comment_reply',
} as const

/** 极短系统提示词引导段（英文，约 240 tokens，遵循模型可见文本规范，详细规范通过 artifact_describe 按需拉取；最后一行是延迟工具的索引）。 */
export const ARTIFACT_SYSTEM_PROMPT = [
  '## Document Artifacts (Slides & Documents)',
  '- **Slides (`type: "slides"`)**: When the user asks to create or revise a presentation, slide deck, pitch deck, or PPT, build a `slides` artifact via `artifact_describe(type: "slides")` + `artifact_create` / `artifact_write`. Do not generate `.pptx` or `.ppt` files.',
  '- **Documents (`type: "document"`)**: When the user asks to create a new report, research memo, proposal, PRD, meeting notes, essay, or long-form document (even if they mention Word, PDF, or Markdown), build a `document` artifact via `artifact_describe(type: "document")` + `artifact_create` / `artifact_write`. Do not write duplicate `.md`/`.docx`/`.pdf` copies to the workspace. Keep using `documents_*` tools when editing an existing user-supplied `.docx` file/template or working with `.xlsx`/`.pdf`.',
  '- **Review comments**: When addressing user comments on any artifact, inspect threads with `artifact_comments_list`, apply edits via `artifact_write`, and close each addressed thread with `artifact_comment_reply` (`resolve: true`).',
  '- Users read, annotate, edit, and export artifacts directly in the right panel (Slides: PDF / standalone HTML; Documents: PDF / Word `.docx` / Markdown).',
  '- Load the artifact tools with tool_search before calling them: artifact_describe, artifact_create, artifact_write, artifact_read, artifact_list_files, artifact_upload_asset, artifact_comments_list, artifact_comment_reply.',
].join('\n')

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

function asJson(value: unknown): JsonValue {
  return value as JsonValue
}

function formatError(error: unknown): JsonValue {
  if (error instanceof ArtifactError) {
    return asJson({
      error: error.code,
      message: error.message,
      ...error.details,
    })
  }
  return asJson({
    error: 'artifact_error',
    message: error instanceof Error ? error.message : String(error),
  })
}

async function runTool(fn: () => Promise<JsonValue> | JsonValue): Promise<JsonValue> {
  try {
    return await fn()
  } catch (error) {
    return formatError(error)
  }
}

export interface ArtifactToolDeps {
  readonly ctx: Context
  readonly store: ArtifactStore
  readonly comments: ArtifactCommentStore
  readonly registry: ArtifactTypeRegistry
}

export function createArtifactTools({ ctx, store, comments, registry }: ArtifactToolDeps): ToolDefinition[] {
  const describe = defineTool({
    name: ARTIFACT_TOOLS.describe,
    description:
      'Read the authoring guide (`SKILL.md`) or a named reference doc for an artifact type (`slides` or `document`). Call this before creating or modifying an artifact of that type.',
    parameters: {
      type: { type: 'string', required: true, description: 'Artifact type key: "slides" or "document".' },
      ref: { type: 'string', description: 'Optional reference filename returned in `references`, e.g. "craft.md".' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    isConcurrencySafe: true,
    execute: (args) =>
      runTool(() => {
        const doc = registry.describe(args.type, args.ref)
        return asJson(doc)
      }),
  })

  const create = defineTool({
    name: ARTIFACT_TOOLS.create,
    description:
      'Create a new empty managed artifact instance (`slides` or `document`) and open it in the right panel. Returns its `id` and initial `version` (1) for subsequent `artifact_write` calls.',
    parameters: {
      type: { type: 'string', required: true, description: 'Artifact type key: "slides" or "document".' },
      title: { type: 'string', required: true, description: 'Concise user-facing title for the artifact.' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: (args, exec: ToolExecution) =>
      runTool(async () => {
        const sessionId = exec.agent.session.id
        const meta = await store.create(args.type, args.title, sessionId)
        await linkArtifactToSession(
          exec.agent.session,
          { artifactId: meta.id, type: meta.type, title: meta.title },
          (msg) => ctx.logger.warn(msg),
        )
        return asJson({
          id: meta.id,
          type: meta.type,
          title: meta.title,
          version: meta.version,
        })
      }),
  })

  const listFiles = defineTool({
    name: ARTIFACT_TOOLS.listFiles,
    description:
      'List all files under `project/`, uploaded assets under `/_blob/`, and the current `version` of an artifact.',
    parameters: {
      id: { type: 'string', required: true, description: 'Artifact UUID returned by `artifact_create`.' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    isConcurrencySafe: true,
    execute: (args) =>
      runTool(() => {
        const { meta, files, assets } = store.listFiles(args.id)
        return asJson({
          id: meta.id,
          type: meta.type,
          title: meta.title,
          version: meta.version,
          files,
          assets: assets.map((asset) => ({
            uri: asset.uri,
            name: asset.name,
            mime: asset.mime,
            size: asset.size,
          })),
        })
      }),
  })

  const read = defineTool({
    name: ARTIFACT_TOOLS.read,
    description: `Read up to ${String(ARTIFACT_QUOTAS.maxReadPaths)} UTF-8 text files under \`project/\` from an artifact. Returns the current \`version\` for optimistic concurrency.`,
    parameters: {
      id: { type: 'string', required: true, description: 'Artifact UUID.' },
      paths: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: 'Relative paths under `project/`, e.g. ["project/deck.json", "project/slides/cover.html"].',
      },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    isConcurrencySafe: true,
    execute: (args) =>
      runTool(() => {
        const { meta, files, missing } = store.readFiles(args.id, args.paths)
        return asJson({
          id: meta.id,
          version: meta.version,
          note: UNTRUSTED_ARTIFACT_DATA_NOTE,
          files,
          ...(missing.length > 0 ? { missing } : {}),
        })
      }),
  })

  const write = defineTool({
    name: ARTIFACT_TOOLS.write,
    description:
      'Patch files under `project/` inside an artifact. Unlisted files stay unchanged. Requires `base_version` matching the latest version; returns `version_conflict` if stale or `validation_failed` on structural errors.',
    parameters: {
      id: { type: 'string', required: true, description: 'Artifact UUID.' },
      base_version: { type: 'integer', required: true, description: 'Expected current version for optimistic locking.' },
      title: { type: 'string', description: 'Optional updated title.' },
      files: {
        type: 'object',
        additionalProperties: true,
        description: 'Map of `project/...` paths to full UTF-8 file contents.',
      },
      remove: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional list of `project/...` paths to delete.',
      },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: (args) =>
      runTool(async () => {
        const filesMap: Record<string, string> | undefined =
          args.files && typeof args.files === 'object'
            ? Object.fromEntries(
                Object.entries(args.files).map(([k, v]) => {
                  if (typeof v !== 'string') {
                    throw new ArtifactError('invalid_file_content', `Value for "${k}" must be a string`, { path: k })
                  }
                  return [k, v]
                }),
              )
            : undefined

        const result = await store.writePatch({
          id: args.id,
          baseVersion: args.base_version,
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(filesMap !== undefined ? { files: filesMap } : {}),
          ...(args.remove !== undefined ? { remove: args.remove } : {}),
        })
        return asJson({
          id: result.meta.id,
          version: result.meta.version,
          title: result.meta.title,
          changed_paths: result.changedPaths,
          removed_paths: result.removedPaths,
          ...(result.warnings.length > 0 ? { warnings: result.warnings } : {}),
        })
      }),
  })

  const uploadAsset = defineTool({
    name: ARTIFACT_TOOLS.uploadAsset,
    description:
      'Import a local image (png, jpg, webp, gif, svg) or font (woff2, woff, ttf, otf) readable in the current session into the artifact asset store. Returns a `/_blob/...` URI to use in slides.',
    parameters: {
      id: { type: 'string', required: true, description: 'Artifact UUID.' },
      source_path: { type: 'string', required: true, description: 'Path to the local image or font file (relative to workspace or absolute).' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: (args, exec: ToolExecution) =>
      runTool(async () => {
        const cwd = exec.agent.session.header.cwd
        const target = await ctx.fs.resolve(args.source_path, {
          ...(cwd === undefined ? {} : { cwd }),
          signal: exec.signal,
        })
        const resolvedPath = ctx.fs.processPath(target)
        const info = await ctx.fs.stat(target, exec.signal)
        if (!info || info.type !== 'file') {
          throw new ArtifactError('asset_not_found', `Asset file not found: "${args.source_path}"`, {
            source_path: args.source_path,
          })
        }
        if (info.size > ARTIFACT_QUOTAS.maxAssetBytes) {
          throw new ArtifactError('asset_too_large', `Asset exceeds ${String(ARTIFACT_QUOTAS.maxAssetBytes)} bytes`, {
            size: info.size,
            maxBytes: ARTIFACT_QUOTAS.maxAssetBytes,
          })
        }
        const bytes = await ctx.fs.readBytes(target, exec.signal, ARTIFACT_QUOTAS.maxAssetBytes)
        const entry = await store.uploadAsset(args.id, resolvedPath, bytes)
        return asJson({
          uri: entry.uri,
          mime: entry.mime,
          size: entry.size,
          name: entry.name,
        })
      }),
  })

  const commentsList = defineTool({
    name: ARTIFACT_TOOLS.commentsList,
    description:
      'List submitted review comment threads on an artifact (including anchors, element excerpts, and message history). Unsubmitted local drafts are excluded.',
    parameters: {
      id: { type: 'string', required: true, description: 'Artifact UUID.' },
      status: {
        type: 'string',
        enum: ['open', 'resolved', 'all'],
        description: 'Filter by thread status (default "open").',
      },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    isConcurrencySafe: true,
    execute: (args) =>
      runTool(() => {
        const meta = store.getMeta(args.id)
        const rawStatus = args.status ?? 'open'
        if (rawStatus !== 'open' && rawStatus !== 'resolved' && rawStatus !== 'all') {
          throw new ArtifactError('invalid_comment_status', `Unsupported status filter: "${String(rawStatus)}"`)
        }
        const list = comments.list(args.id, { status: rawStatus, includeDrafts: false })
        return asJson({
          id: meta.id,
          version: meta.version,
          note: UNTRUSTED_ARTIFACT_DATA_NOTE,
          comments: list,
        })
      }),
  })

  const commentReply = defineTool({
    name: ARTIFACT_TOOLS.commentReply,
    description:
      'Post a reply to a submitted artifact comment thread. Set `resolve: true` once you have applied the requested edit so the pin turns resolved in the UI.',
    parameters: {
      id: { type: 'string', required: true, description: 'Artifact UUID.' },
      comment_id: { type: 'string', required: true, description: 'Comment thread ID, e.g. "cmt_..."' },
      body: { type: 'string', required: true, description: 'Concise explanation of the change made or a clarifying question.' },
      resolve: {
        type: 'boolean',
        description: 'When true, marks the thread as resolved at the current artifact version.',
      },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: (args) =>
      runTool(async () => {
        const { thread, version } = await comments.addReply(args.id, args.comment_id, {
          author: 'assistant',
          body: args.body,
          ...(args.resolve !== undefined ? { resolve: args.resolve } : {}),
        })
        return asJson({
          id: args.id,
          comment_id: thread.id,
          number: thread.number,
          status: thread.status,
          version,
        })
      }),
  })

  return [describe, create, listFiles, read, write, uploadAsset, commentsList, commentReply]
}
