import type { ValidateWriteContext, ValidationIssue, ValidationResult } from '../../core/registry.ts'
import { parseDocJson, SECTION_ID_PATTERN } from './schema.ts'

const EXTERNAL_SUBRESOURCE_HTML_PATTERN =
  /<(?:img|script|iframe|video|audio|source|link)\b[^>]*\b(?:src|href)\s*=\s*["']\s*(?:https?:|\/\/)/i
const EXTERNAL_MARKDOWN_IMAGE_PATTERN = /!\[[^\]]*\]\(\s*(?:https?:|\/\/)/i
const EXTERNAL_CSS_URL_PATTERN = /(?:@import\s+(?:url\()?["']?\s*(?:https?:|\/\/)|url\(\s*["']?\s*(?:https?:|\/\/))/i
const BLOB_URI_PATTERN = /\/_blob\/[a-f0-9]{64}\.[a-z0-9]+/gi

/** 提取 ```echarts 代码块以便在落盘前做轻量的 JSON 合法性提醒（仅 warning，不阻塞流式写入）。 */
function validateEchartsBlocks(markdown: string, path: string, warnings: ValidationIssue[]): void {
  const re = /```echarts\s*\n([\s\S]*?)```/gi
  let match: RegExpExecArray | null
  let index = 0
  while ((match = re.exec(markdown)) !== null) {
    index += 1
    const raw = match[1]!.trim()
    if (!raw) {
      warnings.push({
        severity: 'warning',
        code: 'empty_echarts_block',
        path,
        message: `ECharts block #${String(index)} in ${path} is empty.`,
      })
      continue
    }
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        warnings.push({
          severity: 'warning',
          code: 'invalid_echarts_option',
          path,
          message: `ECharts block #${String(index)} in ${path} must be a JSON object option.`,
        })
      }
    } catch (error) {
      warnings.push({
        severity: 'warning',
        code: 'invalid_echarts_json',
        path,
        message: `ECharts block #${String(index)} in ${path} has invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
}

/**
 * Document 写入前底线校验器：
 * - 校验 `project/doc.json` 结构与章节 ID 合法性；
 * - 校验 `/_blob/` 资产引用均存在，并阻断公网图片/脚本/样式外链（保留普通 Markdown 文字超链接）；
 * - 对空章节、未建章节与非法 ECharts JSON 返回 warning，不阻断增量流式交付。
 */
export function validateDocumentWrite(ctx: ValidateWriteContext): ValidationResult {
  const errors: ValidationIssue[] = []
  const warnings: ValidationIssue[] = []

  const docRaw = ctx.nextFiles.get('project/doc.json')
  let parsedOrder: readonly string[] = []
  if (docRaw !== undefined) {
    const parsed = parseDocJson(docRaw)
    if (!parsed.ok) {
      errors.push({
        severity: 'error',
        code: 'invalid_doc_json',
        path: 'project/doc.json',
        message: parsed.error,
      })
    } else {
      parsedOrder = parsed.doc.order
      if (parsed.doc.order.length === 0) {
        warnings.push({
          severity: 'warning',
          code: 'empty_doc_order',
          path: 'project/doc.json',
          message: 'project/doc.json has an empty "order" array; add section IDs as you write them.',
        })
      }
    }
  } else if (ctx.nextFiles.size > 0) {
    warnings.push({
      severity: 'warning',
      code: 'missing_doc_json',
      path: 'project/doc.json',
      message: 'project/doc.json is not present yet; write it so section order, paper size, and theme take effect.',
    })
  }

  for (const path of ctx.changedPaths) {
    const content = ctx.nextFiles.get(path)
    if (content === undefined) continue

    if (path.startsWith('project/sections/')) {
      const match = /^project\/sections\/([^/]+)\.md$/.exec(path)
      if (!match || !SECTION_ID_PATTERN.test(match[1]!)) {
        errors.push({
          severity: 'error',
          code: 'invalid_section_filename',
          path,
          message: `Section file must match project/sections/<id>.md where <id> matches ${SECTION_ID_PATTERN.source}.`,
        })
        continue
      }
      if (EXTERNAL_MARKDOWN_IMAGE_PATTERN.test(content) || EXTERNAL_SUBRESOURCE_HTML_PATTERN.test(content)) {
        errors.push({
          severity: 'error',
          code: 'external_resource_forbidden',
          path,
          message:
            'External http(s):// images, scripts, or stylesheets are blocked by the offline sandbox. Use artifact_upload_asset (/_blob/...) or built-in ```echarts / ```mermaid blocks instead.',
        })
      }
      validateEchartsBlocks(content, path, warnings)
      if (content.trim().length === 0) {
        warnings.push({
          severity: 'warning',
          code: 'empty_section',
          path,
          message: `Section file "${path}" is empty.`,
        })
      }
    } else if (path === 'project/doc.css') {
      if (EXTERNAL_CSS_URL_PATTERN.test(content)) {
        errors.push({
          severity: 'error',
          code: 'external_resource_forbidden',
          path,
          message: 'External http(s):// URLs in project/doc.css are blocked by the offline sandbox.',
        })
      }
    }

    // 校验所有引用的 `/_blob/` 资产均真实存在于资产库
    const blobMatches = content.match(BLOB_URI_PATTERN) ?? []
    for (const uri of new Set(blobMatches)) {
      if (!ctx.hasBlobUri(uri)) {
        errors.push({
          severity: 'error',
          code: 'missing_blob_asset',
          path,
          message: `Referenced asset "${uri}" does not exist. Upload it first via artifact_upload_asset.`,
        })
      }
    }
  }

  for (const sectionId of parsedOrder) {
    const expectedPath = `project/sections/${sectionId}.md`
    if (!ctx.nextFiles.has(expectedPath)) {
      warnings.push({
        severity: 'warning',
        code: 'missing_section_file',
        path: expectedPath,
        message: `Section "${sectionId}" is listed in doc.json order but ${expectedPath} has not been written yet.`,
      })
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  }
}
