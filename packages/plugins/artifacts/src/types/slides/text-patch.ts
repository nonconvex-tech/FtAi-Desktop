import { ArtifactError } from '../../core/security.ts'

/** 与 `stage.js` 严格一致的静态文本可编辑标签白名单。 */
export const EDITABLE_TEXT_TAGS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'li',
  'td',
  'th',
  'blockquote',
  'figcaption',
  'span',
  'div',
])

/** 不可进入静态文本遍历的子树（演讲者备注、脚本、样式、矢量/画布等）。 */
export const SKIP_SUBTREE_TAGS = new Set([
  'aside',
  'script',
  'style',
  'svg',
  'canvas',
  'noscript',
  'template',
])

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])

const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title'])

const TEXT_PATH_PATTERN = /^\d+(?:\/\d+)*$/

interface ParsedElementNode {
  readonly tag: string
  readonly startOffset: number
  readonly contentStart: number
  contentEnd: number
  endOffset: number
  readonly children: ParsedElementNode[]
}

/** 将纯文本安全转义为 HTML 文本节点内容（不引入子标签，保证后续仍为可编辑纯文本叶子）。 */
export function escapeHtmlText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

/** 解码常见 HTML 实体用于比对前端传回的编辑前原文。 */
export function decodeBasicHtmlEntities(raw: string): string {
  return raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&amp;/gi, '&')
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/** 扫描开标签结尾 `>`，正确跳过单/双引号属性值内部出现的 `>`。 */
function findTagEnd(html: string, start: number): { readonly end: number; readonly selfClosing: boolean } {
  let quote: '"' | "'" | null = null
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i]!
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '>') {
      let prev = i - 1
      while (prev > start && /\s/.test(html[prev]!)) prev -= 1
      return { end: i, selfClosing: html[prev] === '/' }
    }
  }
  return { end: -1, selfClosing: false }
}

/**
 * 轻量精确偏移 HTML 元素树解析器：
 * - 完整保留每个元素的起止偏移与内容区间 `[contentStart, contentEnd]`；
 * - 正确跳过注释、引号内 `>`、自闭合/void 标签以及 `<script>`/`<style>` 原始文本区；
 * - 仅替换目标字符区间，确保幻灯片 HTML 其余字节（排版、样式、脚本）丝毫不动。
 */
function parseTopLevelNodes(html: string): ParsedElementNode[] {
  const roots: ParsedElementNode[] = []
  const stack: ParsedElementNode[] = []
  let i = 0

  while (i < html.length) {
    const lt = html.indexOf('<', i)
    if (lt === -1) break

    // HTML 注释
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4)
      i = end === -1 ? html.length : end + 3
      continue
    }

    // DOCTYPE / CDATA / 处理指令
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt + 2)
      i = end === -1 ? html.length : end + 1
      continue
    }

    // 闭合标签 </tag>
    if (html[lt + 1] === '/') {
      const closeMatch = /^<\/([A-Za-z][A-Za-z0-9:-]*)\s*>/.exec(html.slice(lt))
      if (!closeMatch) {
        i = lt + 2
        continue
      }
      const closeTag = closeMatch[1]!.toLowerCase()
      const closeEnd = lt + closeMatch[0].length
      for (let s = stack.length - 1; s >= 0; s -= 1) {
        if (stack[s]!.tag === closeTag) {
          // 自动闭合中途未关闭的内层标签，避免异常嵌套破坏主树
          for (let k = stack.length - 1; k > s; k -= 1) {
            const unclosed = stack.pop()!
            unclosed.contentEnd = lt
            unclosed.endOffset = lt
          }
          const matched = stack.pop()!
          matched.contentEnd = lt
          matched.endOffset = closeEnd
          break
        }
      }
      i = closeEnd
      continue
    }

    // 开标签 <tag ...>
    const openMatch = /^<([A-Za-z][A-Za-z0-9:-]*)(?=[\s/>]|$)/.exec(html.slice(lt))
    if (!openMatch) {
      i = lt + 1
      continue
    }
    const tag = openMatch[1]!.toLowerCase()
    const { end, selfClosing } = findTagEnd(html, lt + openMatch[0].length)
    if (end === -1) break

    const contentStart = end + 1
    const node: ParsedElementNode = {
      tag,
      startOffset: lt,
      contentStart,
      contentEnd: contentStart,
      endOffset: contentStart,
      children: [],
    }
    const parent = stack[stack.length - 1]
    if (parent) {
      parent.children.push(node)
    } else {
      roots.push(node)
    }

    if (selfClosing || VOID_TAGS.has(tag)) {
      i = contentStart
      continue
    }

    // <script>/<style>/<textarea>/<title> 内不解析子标签，直接扫描对应闭合标签
    if (RAW_TEXT_TAGS.has(tag)) {
      const closeRe = new RegExp(`</${tag}\\s*>`, 'gi')
      closeRe.lastIndex = contentStart
      const found = closeRe.exec(html)
      if (found) {
        node.contentEnd = found.index
        node.endOffset = found.index + found[0].length
        i = node.endOffset
      } else {
        node.contentEnd = html.length
        node.endOffset = html.length
        i = html.length
      }
      continue
    }

    stack.push(node)
    i = contentStart
  }

  while (stack.length > 0) {
    const unclosed = stack.pop()!
    unclosed.contentEnd = html.length
    unclosed.endOffset = html.length
  }

  return roots
}

function findRootSection(html: string): ParsedElementNode {
  const roots = parseTopLevelNodes(html)
  const sections = roots.filter((node) => node.tag === 'section')
  if (sections.length !== 1) {
    throw new ArtifactError('invalid_slide_structure', 'Slide HTML must contain exactly one top-level <section>')
  }
  return sections[0]!
}

/**
 * 按与 `stage.js` 同构的元素索引路径（如 `"0/2/1"`）精准回写单页幻灯片中的静态纯文本叶子节点：
 * - 拒绝修改 `<aside>`/`<script>`/`<style>`/`<svg>`/`<canvas>` 内节点；
 * - 拒绝修改非白名单标签或包含子元素的富文本节点，避免破坏内联标记；
 * - 若传入 `expectedText`，校验原文匹配防止脚本篡改 DOM 后误写错位。
 */
export function patchSlideStaticTextHtml(
  slideHtml: string,
  textPath: string,
  newText: string,
  expectedText?: string,
): string {
  if (!TEXT_PATH_PATTERN.test(textPath)) {
    throw new ArtifactError('invalid_text_path', `Invalid static text path: "${textPath}"`, { textPath })
  }
  if (typeof newText !== 'string') {
    throw new ArtifactError('invalid_text_value', 'New text must be a string')
  }

  const rootSection = findRootSection(slideHtml)
  const segments = textPath.split('/').map((seg) => Number.parseInt(seg, 10))
  let current: ParsedElementNode = rootSection
  for (const idx of segments) {
    if (SKIP_SUBTREE_TAGS.has(current.tag)) {
      throw new ArtifactError('text_node_not_editable', `Target path "${textPath}" is inside a non-editable subtree`)
    }
    const next = current.children[idx]
    if (!next) {
      throw new ArtifactError('text_node_not_found', `Static text node not found at path "${textPath}"`, { textPath })
    }
    current = next
  }

  if (SKIP_SUBTREE_TAGS.has(current.tag) || !EDITABLE_TEXT_TAGS.has(current.tag)) {
    throw new ArtifactError('text_node_not_editable', `Tag <${current.tag}> at "${textPath}" is not editable`, {
      tag: current.tag,
      textPath,
    })
  }
  if (current.children.length > 0) {
    throw new ArtifactError(
      'text_node_not_leaf',
      `Node at "${textPath}" contains child elements and cannot be plain-text patched`,
      { textPath },
    )
  }

  const rawInner = slideHtml.slice(current.contentStart, current.contentEnd)
  if (expectedText !== undefined) {
    const actualNorm = normalizeWhitespace(decodeBasicHtmlEntities(rawInner))
    const expectedNorm = normalizeWhitespace(expectedText)
    if (actualNorm !== expectedNorm) {
      throw new ArtifactError(
        'text_node_mismatch',
        'Slide content changed before your edit could be saved. Refresh and try again.',
        { textPath },
      )
    }
  }

  const escaped = escapeHtmlText(newText)
  return `${slideHtml.slice(0, current.contentStart)}${escaped}${slideHtml.slice(current.contentEnd)}`
}

/** 递归收集 `<section>` 内的所有 `<aside>` 节点（按文档顺序）。 */
function collectAsideNodes(node: ParsedElementNode, out: ParsedElementNode[]): void {
  for (const child of node.children) {
    if (child.tag === 'aside') {
      out.push(child)
    } else if (!RAW_TEXT_TAGS.has(child.tag)) {
      collectAsideNodes(child, out)
    }
  }
}

/**
 * 更新或写入单页幻灯片 `<section>` 内的 `<aside>` 演讲者纯文本备注：
 * - 若已有 `<aside>`，原地替换最后一个 `<aside>` 的内容（清空时移除该 `<aside>`）；
 * - 若尚无 `<aside>` 且新备注非空，则在 `</section>` 之前插入 `<aside>...</aside>`。
 */
export function patchSlideSpeakerNotesHtml(slideHtml: string, nextNotes: string): string {
  if (typeof nextNotes !== 'string') {
    throw new ArtifactError('invalid_notes_value', 'Speaker notes must be a string')
  }
  const rootSection = findRootSection(slideHtml)
  const asides: ParsedElementNode[] = []
  collectAsideNodes(rootSection, asides)

  const trimmed = nextNotes.trim()
  const target = asides[asides.length - 1]
  if (target) {
    if (!trimmed) {
      const before = slideHtml.slice(0, target.startOffset).replace(/[ \t]+$/, '')
      const after = slideHtml.slice(target.endOffset).replace(/^\r?\n/, '')
      return `${before}${after}`
    }
    return `${slideHtml.slice(0, target.contentStart)}${escapeHtmlText(trimmed)}${slideHtml.slice(target.contentEnd)}`
  }

  if (!trimmed) return slideHtml

  const insertion = `\n  <aside>${escapeHtmlText(trimmed)}</aside>\n`
  return `${slideHtml.slice(0, rootSection.contentEnd)}${insertion}${slideHtml.slice(rootSection.contentEnd)}`
}
