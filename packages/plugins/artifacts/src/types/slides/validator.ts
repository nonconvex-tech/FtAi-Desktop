import type { ValidateWriteContext, ValidationIssue, ValidationResult } from '../../core/registry.ts'
import { parseDeckJson, slideIdFromProjectPath } from './schema.ts'

const EXTERNAL_RESOURCE_ATTR_PATTERN =
  /<(img|script|link|iframe|source|video|audio)\b[^>]*\b(?:src|href)\s*=\s*["']\s*(https?:\/\/[^"'\s>]+)/gi

const EXTERNAL_CSS_URL_PATTERN =
  /@import\s+(?:url\s*\(\s*)?["']?\s*(https?:\/\/[^"'\s)]+)|url\s*\(\s*["']?\s*(https?:\/\/[^"'\s)]+)/gi

const BLOB_SRC_PATTERN = /\bsrc\s*=\s*["'](\/_blob\/[^"'\s>]+)["']/gi

const TOP_LEVEL_SECTION_OPEN_PATTERN = /<section\b([^>]*)>/gi

/** 检查是否误把整份 HTML 文档壳子写入单页幻灯片。 */
const FORBIDDEN_DOCUMENT_SHELL_PATTERN = /<!doctype\b|<html\b|<head\b|<body\b/i

function extractIdAttribute(attrs: string): string | null {
  const match = /\bid\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs)
  return match ? (match[1] ?? match[2] ?? null) : null
}

/** 剥离 HTML 注释与 script/style 正文，避免脚本字符串里的 `<section>` 误触发根结构检查。 */
function stripNonMarkupBlocks(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
}

/** 计算顶层 `<section>` 数量（允许内部嵌套 `<section>`，但文档根必须唯一且无多余兄弟 `<section>`）。 */
function inspectRootSections(html: string): { rootCount: number; firstId: string | null } {
  const cleaned = stripNonMarkupBlocks(html)
  const tokenPattern = /<\/?section\b([^>]*)>/gi
  let depth = 0
  let rootCount = 0
  let firstId: string | null = null
  for (const match of cleaned.matchAll(tokenPattern)) {
    const token = match[0]!
    if (token.startsWith('</')) {
      depth = Math.max(0, depth - 1)
    } else {
      if (depth === 0) {
        rootCount += 1
        if (rootCount === 1) {
          firstId = extractIdAttribute(match[1] ?? '')
        }
      }
      depth += 1
    }
  }
  return { rootCount, firstId }
}

/**
 * Slides 极简底线校验器（`strictness: 'open'`）：
 * - 不做 CSS 属性白名单、不限制元素数量、不禁止 `<script>`/`<canvas>`/`<svg>`；
 * - 仅拦截必然导致结构崩溃、安全逃逸或 CSP 裂图的 4 类硬错误，同时对流式首包未写完的 `order` 给 warning 提醒；
 * - 预留 `strictness: 'constrained'` 扩展口子，后续可按评测数据无痛叠加收敛规则。
 */
export function validateSlidesWrite(ctx: ValidateWriteContext): ValidationResult {
  const errors: ValidationIssue[] = []
  const warnings: ValidationIssue[] = []

  // 1. 校验 project/deck.json（若存在）
  const deckRaw = ctx.nextFiles.get('project/deck.json')
  let parsedOrder: readonly string[] = []
  if (deckRaw !== undefined) {
    const parsed = parseDeckJson(deckRaw)
    if (!parsed.ok) {
      for (const message of parsed.errors) {
        errors.push({
          severity: 'error',
          code: 'invalid_deck_json',
          path: 'project/deck.json',
          message,
        })
      }
    } else {
      parsedOrder = parsed.deck.order
    }
  }

  // 2. 检查 deck.css 外链（防 CSP 阻断字体/样式表导致渲染失效）
  const deckCss = ctx.nextFiles.get('project/deck.css')
  if (deckCss !== undefined) {
    for (const match of deckCss.matchAll(EXTERNAL_CSS_URL_PATTERN)) {
      const url = match[1] ?? match[2] ?? ''
      errors.push({
        severity: 'error',
        code: 'external_url_forbidden',
        path: 'project/deck.css',
        message: `External URL "${url}" is blocked by the offline sandbox CSP. Use local CSS, /_fonts/, or /_blob/ assets instead.`,
      })
    }
  }

  // 3. 逐页检查本次修改或已存在的 slide 文件
  const existingSlideIds = new Set<string>()
  for (const [path, content] of ctx.nextFiles) {
    if (path.startsWith('project/slides/')) {
      const slideId = slideIdFromProjectPath(path)
      if (!slideId) {
        errors.push({
          severity: 'error',
          code: 'invalid_slide_filename',
          path,
          message: `Slide file must be named project/slides/<id>.html where <id> matches ^[A-Za-z0-9_-]{1,64}$`,
        })
        continue
      }
      existingSlideIds.add(slideId)

      if (FORBIDDEN_DOCUMENT_SHELL_PATTERN.test(stripNonMarkupBlocks(content))) {
        errors.push({
          severity: 'error',
          code: 'slide_document_shell_forbidden',
          path,
          message: `Slide "${path}" must be a single <section id="${slideId}"> fragment without <!doctype>, <html>, <head>, or <body>.`,
        })
      }

      const { rootCount, firstId } = inspectRootSections(content)
      if (rootCount !== 1) {
        errors.push({
          severity: 'error',
          code: 'invalid_slide_root',
          path,
          message: `Slide "${path}" must contain exactly one top-level <section id="${slideId}"> element (found ${String(rootCount)}).`,
        })
      } else if (firstId !== slideId) {
        errors.push({
          severity: 'error',
          code: 'slide_id_mismatch',
          path,
          message: `Root <section> id (${JSON.stringify(firstId)}) must match filename slide id "${slideId}".`,
        })
      }

      // 检查外链资源（HTML 属性 & 内联 CSS）
      const markupOnly = content.replace(/<!--[\s\S]*?-->/g, '')
      for (const match of markupOnly.matchAll(EXTERNAL_RESOURCE_ATTR_PATTERN)) {
        const tag = match[1]
        const url = match[2]
        errors.push({
          severity: 'error',
          code: 'external_url_forbidden',
          path,
          message: `External URL "${url}" on <${tag}> is blocked by offline sandbox CSP. Upload assets via artifact_upload_asset or use /_vendor/ libraries.`,
        })
      }
      for (const match of markupOnly.matchAll(EXTERNAL_CSS_URL_PATTERN)) {
        const url = match[1] ?? match[2] ?? ''
        errors.push({
          severity: 'error',
          code: 'external_url_forbidden',
          path,
          message: `External CSS URL "${url}" is blocked by offline sandbox CSP.`,
        })
      }

      // 检查引用的 /_blob/... 是否真实存在
      for (const match of markupOnly.matchAll(BLOB_SRC_PATTERN)) {
        const uri = match[1]!
        if (!ctx.hasBlobUri(uri)) {
          errors.push({
            severity: 'error',
            code: 'missing_blob_asset',
            path,
            message: `Referenced asset "${uri}" does not exist. Upload it first with artifact_upload_asset.`,
          })
        }
      }
    }
  }

  // 4. warning：order 引用了尚未写入的 slide 文件（流式写入首包常见，允许落盘并提醒模型后续补齐）
  for (const id of parsedOrder) {
    if (!existingSlideIds.has(id)) {
      warnings.push({
        severity: 'warning',
        code: 'missing_ordered_slide',
        path: `project/slides/${id}.html`,
        message: `Slide "${id}" is listed in deck.json order but project/slides/${id}.html has not been written yet.`,
      })
    }
  }

  // 避免 lint 报未使用常量（保留显式引用便于后续 constrained 模式扩展）
  void TOP_LEVEL_SECTION_OPEN_PATTERN

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  }
}
