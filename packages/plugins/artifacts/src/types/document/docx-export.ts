import MarkdownIt from 'markdown-it'
import markdownItCjkFriendly from 'markdown-it-cjk-friendly'
import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  Footer,
  Header,
  HeadingLevel,
  ImageRun,
  LevelFormat,
  Packer,
  PageBreak,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  WidthType,
  type IParagraphOptions,
  type IRunOptions,
  type ISectionOptions,
  type ParagraphChild,
} from 'docx'
import type { ArtifactStore } from '../../core/store.ts'
import type {
  ArtifactDocxExport,
  DocumentTheme,
  DocumentVisualSnapshot,
} from '../../types.ts'
import { parseDocJson, resolveOrderedSections } from './schema.ts'

interface ThemePalette {
  readonly primary: string
  readonly heading: string
  readonly body: string
  readonly muted: string
  readonly border: string
  readonly tint: string
  readonly codeBg: string
  readonly bodyFont: string
  readonly headingFont: string
}

const THEME_PALETTES: Record<DocumentTheme, ThemePalette> = {
  research: {
    primary: '1D4ED8',
    heading: '0F172A',
    body: '1E293B',
    muted: '64748B',
    border: 'CBD5E1',
    tint: 'EFF6FF',
    codeBg: 'F1F5F9',
    bodyFont: 'Microsoft YaHei',
    headingFont: 'Microsoft YaHei',
  },
  business: {
    primary: '0F766E',
    heading: '111827',
    body: '1F2937',
    muted: '6B7280',
    border: 'D1D5DB',
    tint: 'F0FDFA',
    codeBg: 'F3F4F6',
    bodyFont: 'Microsoft YaHei',
    headingFont: 'Microsoft YaHei',
  },
  editorial: {
    primary: '9A3412',
    heading: '1C1917',
    body: '292524',
    muted: '78716C',
    border: 'D6D3D1',
    tint: 'FFF7ED',
    codeBg: 'F5F5F4',
    bodyFont: 'Georgia',
    headingFont: 'Georgia',
  },
  minimal: {
    primary: '334155',
    heading: '0F172A',
    body: '1E293B',
    muted: '64748B',
    border: 'E2E8F0',
    tint: 'F8FAFC',
    codeBg: 'F8FAFC',
    bodyFont: 'Microsoft YaHei',
    headingFont: 'Microsoft YaHei',
  },
}

const CALLOUT_COLORS: Record<string, { border: string; fill: string; label: string }> = {
  info: { border: '2563EB', fill: 'EFF6FF', label: 'INFO' },
  tip: { border: '059669', fill: 'ECFDF5', label: 'TIP' },
  warning: { border: 'D97706', fill: 'FFFBEB', label: 'WARNING' },
  danger: { border: 'DC2626', fill: 'FEF2F2', label: 'IMPORTANT' },
}

const PAGE_DIMENSIONS = {
  a4: { width: 11906, height: 16838, margin: 1440 },
  letter: { width: 12240, height: 15840, margin: 1440 },
} as const

const mdParser = new MarkdownIt({ html: true, linkify: true, typographer: false }).use(markdownItCjkFriendly)

type Token = ReturnType<typeof mdParser.parse>[number]
type DocxBlock = Paragraph | Table

/** 解析 `:::callout`、`:::kpi`、`<!-- pagebreak -->` 与普通 Markdown 片段，保持与浏览器运行时一致的语义块拆分。 */
type ParsedSegment =
  | { readonly kind: 'markdown'; readonly content: string }
  | { readonly kind: 'callout'; readonly variant: string; readonly title: string; readonly body: string }
  | { readonly kind: 'kpi'; readonly items: readonly { label: string; value: string; delta?: string }[] }
  | { readonly kind: 'pagebreak' }

function parseKpiItems(body: string): { label: string; value: string; delta?: string }[] {
  const trimmed = body.trim()
  if (!trimmed) return []
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (Array.isArray(parsed)) {
      return parsed
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => ({
          label: String(item.label ?? ''),
          value: String(item.value ?? ''),
          ...(item.delta !== undefined && String(item.delta).trim() ? { delta: String(item.delta).trim() } : {}),
        }))
        .filter((item) => item.label || item.value)
    }
  } catch {
    // 非 JSON 时按 `标签 | 数值 | 变化` 行语法解析
  }
  const items: { label: string; value: string; delta?: string }[] = []
  for (const rawLine of trimmed.split('\n')) {
    const line = rawLine.trim().replace(/^[-*]\s+/, '')
    if (!line) continue
    const parts = line.split('|').map((part) => part.trim())
    if (parts.length >= 2) {
      items.push({
        label: parts[0]!,
        value: parts[1]!,
        ...(parts[2] ? { delta: parts[2] } : {}),
      })
    }
  }
  return items
}

function splitDocumentSegments(markdown: string): ParsedSegment[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const segments: ParsedSegment[] = []
  let buffer: string[] = []
  let inCodeFence = false
  let fenceChar = ''
  let fenceLen = 0

  const flushMarkdown = () => {
    if (buffer.length > 0) {
      segments.push({ kind: 'markdown', content: buffer.join('\n') })
      buffer = []
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const trimmed = line.trim()

    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)
    if (fenceMatch) {
      const marker = fenceMatch[1]!
      if (!inCodeFence) {
        inCodeFence = true
        fenceChar = marker[0]!
        fenceLen = marker.length
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && trimmed.slice(marker.length).trim() === '') {
        inCodeFence = false
      }
      buffer.push(line)
      continue
    }
    if (inCodeFence) {
      buffer.push(line)
      continue
    }

    if (/^<!--\s*pagebreak\s*-->$/i.test(trimmed)) {
      flushMarkdown()
      segments.push({ kind: 'pagebreak' })
      continue
    }

    const containerMatch = /^:::(\w+)(?:\[([^\]]+)\])?(?:\s+(.*))?$/.exec(trimmed)
    if (containerMatch && (containerMatch[1] === 'callout' || containerMatch[1] === 'kpi')) {
      const kind = containerMatch[1]
      const variant = (containerMatch[2] ?? 'info').trim().toLowerCase()
      const title = (containerMatch[3] ?? '').trim()
      const innerLines: string[] = []
      let closed = false
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j]!.trim() === ':::') {
          i = j
          closed = true
          break
        }
        innerLines.push(lines[j]!)
      }
      if (closed) {
        flushMarkdown()
        if (kind === 'callout') {
          segments.push({ kind: 'callout', variant, title, body: innerLines.join('\n').trim() })
        } else {
          const items = parseKpiItems(innerLines.join('\n'))
          if (items.length > 0) {
            segments.push({ kind: 'kpi', items })
          }
        }
        continue
      }
    }

    buffer.push(line)
  }

  flushMarkdown()
  return segments
}

function parseDataUrlImage(dataUrl: string): { type: 'png' | 'jpg' | 'gif' | 'bmp'; data: Buffer } | null {
  const match = /^data:image\/(png|jpeg|jpg|gif|bmp);base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl.trim())
  if (!match) return null
  const rawType = match[1]!.toLowerCase()
  const type = rawType === 'jpeg' ? 'jpg' : (rawType as 'png' | 'jpg' | 'gif' | 'bmp')
  return { type, data: Buffer.from(match[2]!, 'base64') }
}

function readBlobImage(
  store: ArtifactStore,
  artifactId: string,
  uri: string,
): { type: 'png' | 'jpg' | 'gif' | 'bmp'; data: Buffer } | null {
  const match = /^\/_blob\/([a-f0-9]{64}\.(png|jpg|jpeg|gif|bmp))$/i.exec(uri.trim())
  if (!match) return null
  try {
    const ext = match[2]!.toLowerCase()
    const blob = store.readBlob(artifactId, uri.trim())
    if (!blob) return null
    const type = ext === 'jpeg' ? 'jpg' : (ext as 'png' | 'jpg' | 'gif' | 'bmp')
    return { type, data: blob.bytes }
  } catch {
    return null
  }
}

/** 轻量读取 PNG / JPEG 头尺寸，避免插入 `.docx` 的图片发生拉伸变形。 */
function probeImageSize(data: Buffer, type: 'png' | 'jpg' | 'gif' | 'bmp'): { width: number; height: number } {
  if (type === 'png' && data.length >= 24 && data[0] === 0x89 && data[1] === 0x50) {
    const width = data.readUInt32BE(16)
    const height = data.readUInt32BE(20)
    if (width > 0 && height > 0) return { width, height }
  }
  if (type === 'gif' && data.length >= 10) {
    const width = data.readUInt16LE(6)
    const height = data.readUInt16LE(8)
    if (width > 0 && height > 0) return { width, height }
  }
  if (type === 'jpg' && data.length > 4 && data[0] === 0xff && data[1] === 0xd8) {
    let offset = 2
    while (offset + 9 < data.length) {
      if (data[offset] !== 0xff) break
      const marker = data[offset + 1]!
      const length = data.readUInt16BE(offset + 2)
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)) {
        const height = data.readUInt16BE(offset + 5)
        const width = data.readUInt16BE(offset + 7)
        if (width > 0 && height > 0) return { width, height }
        break
      }
      if (length < 2) break
      offset += 2 + length
    }
  }
  return { width: 560, height: 320 }
}

function fitImageDimensions(width: number, height: number, maxWidth = 560, maxHeight = 420): { width: number; height: number } {
  const safeW = Math.max(1, width)
  const safeH = Math.max(1, height)
  const scale = Math.min(1, maxWidth / safeW, maxHeight / safeH)
  return {
    width: Math.max(40, Math.round(safeW * scale)),
    height: Math.max(30, Math.round(safeH * scale)),
  }
}

interface CompileContext {
  readonly store: ArtifactStore
  readonly artifactId: string
  readonly palette: ThemePalette
  readonly contentWidthDxa: number
  readonly visualSnapshots: Readonly<Record<string, DocumentVisualSnapshot>>
  visualSeq: number
}

function buildInlineRuns(
  children: readonly Token[] | null,
  ctx: CompileContext,
  baseStyle: Partial<IRunOptions> = {},
): ParagraphChild[] {
  if (!children || children.length === 0) return []
  const out: ParagraphChild[] = []
  let bold = Boolean(baseStyle.bold)
  let italics = Boolean(baseStyle.italics)
  let strike = Boolean(baseStyle.strike)
  let linkHref: string | null = null
  let linkRuns: TextRun[] = []

  const pushChild = (child: ParagraphChild) => {
    if (linkHref !== null && child instanceof TextRun) {
      linkRuns.push(child)
    } else {
      out.push(child)
    }
  }

  for (const tok of children) {
    switch (tok.type) {
      case 'strong_open':
        bold = true
        break
      case 'strong_close':
        bold = Boolean(baseStyle.bold)
        break
      case 'em_open':
        italics = true
        break
      case 'em_close':
        italics = Boolean(baseStyle.italics)
        break
      case 's_open':
        strike = true
        break
      case 's_close':
        strike = Boolean(baseStyle.strike)
        break
      case 'link_open': {
        const rawHref = tok.attrGet('href')
        const href = rawHref === null ? '' : String(rawHref)
        if (href && /^(?:https?:|mailto:)/i.test(href)) {
          linkHref = href
          linkRuns = []
        }
        break
      }
      case 'link_close': {
        if (linkHref !== null) {
          if (linkRuns.length > 0) {
            out.push(new ExternalHyperlink({ link: linkHref, children: linkRuns }))
          }
          linkHref = null
          linkRuns = []
        }
        break
      }
      case 'code_inline':
        pushChild(
          new TextRun({
            ...baseStyle,
            text: tok.content,
            font: 'Consolas',
            size: (baseStyle.size as number | undefined) ?? 20,
            color: ctx.palette.primary,
            shading: { type: ShadingType.CLEAR, color: 'auto', fill: ctx.palette.codeBg },
            bold,
            italics,
            strike,
          }),
        )
        break
      case 'softbreak':
        pushChild(new TextRun({ ...baseStyle, text: ' ', bold, italics, strike }))
        break
      case 'hardbreak':
        pushChild(new TextRun({ ...baseStyle, break: 1 }))
        break
      case 'image': {
        const rawSrc = tok.attrGet('src')
        const src = rawSrc === null ? '' : String(rawSrc)
        const rawAlt = tok.attrGet('alt')
        const alt = tok.content || (rawAlt === null ? '' : String(rawAlt)) || 'Image'
        const img = readBlobImage(ctx.store, ctx.artifactId, src)
        if (img) {
          const natural = probeImageSize(img.data, img.type)
          const fitted = fitImageDimensions(natural.width, natural.height, 540, 380)
          out.push(
            new ImageRun({
              type: img.type,
              data: img.data,
              transformation: fitted,
            }),
          )
        } else {
          pushChild(
            new TextRun({
              ...baseStyle,
              text: `[${alt}]`,
              italics: true,
              color: ctx.palette.muted,
            }),
          )
        }
        break
      }
      case 'text':
      case 'html_inline': {
        const text = tok.type === 'html_inline' ? tok.content.replace(/<[^>]+>/g, '') : tok.content
        if (!text) break
        pushChild(
          new TextRun({
            ...baseStyle,
            text,
            font: (baseStyle.font as string | undefined) ?? ctx.palette.bodyFont,
            size: (baseStyle.size as number | undefined) ?? 22,
            color: linkHref !== null ? ctx.palette.primary : ((baseStyle.color as string | undefined) ?? ctx.palette.body),
            ...(linkHref !== null ? { style: 'Hyperlink' } : {}),
            bold,
            italics,
            strike,
          }),
        )
        break
      }
      default:
        if (tok.content) {
          pushChild(
            new TextRun({
              ...baseStyle,
              text: tok.content,
              font: (baseStyle.font as string | undefined) ?? ctx.palette.bodyFont,
              size: (baseStyle.size as number | undefined) ?? 22,
              color: (baseStyle.color as string | undefined) ?? ctx.palette.body,
              bold,
              italics,
              strike,
            }),
          )
        }
        break
    }
  }
  return out
}

function headingLevelFor(tag: string): (typeof HeadingLevel)[keyof typeof HeadingLevel] {
  switch (tag) {
    case 'h1':
      return HeadingLevel.HEADING_1
    case 'h2':
      return HeadingLevel.HEADING_2
    case 'h3':
      return HeadingLevel.HEADING_3
    case 'h4':
      return HeadingLevel.HEADING_4
    case 'h5':
      return HeadingLevel.HEADING_5
    default:
      return HeadingLevel.HEADING_6
  }
}

function headingSizeHalfPt(tag: string): number {
  switch (tag) {
    case 'h1':
      return 36
    case 'h2':
      return 30
    case 'h3':
      return 26
    case 'h4':
      return 23
    default:
      return 22
  }
}

function buildVisualBlock(
  lang: string,
  code: string,
  sectionId: string,
  ctx: CompileContext,
): DocxBlock[] {
  const key = `${sectionId}:${String(ctx.visualSeq)}`
  ctx.visualSeq += 1
  const snapshot = ctx.visualSnapshots[key]
  if (snapshot) {
    const parsed = parseDataUrlImage(snapshot.dataUrl)
    if (parsed) {
      const fitted = fitImageDimensions(snapshot.width || 800, snapshot.height || 420, 560, 420)
      return [
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 140, after: 140 },
          children: [
            new ImageRun({
              type: parsed.type,
              data: parsed.data,
              transformation: fitted,
            }),
          ],
        }),
      ]
    }
  }
  // 未捕获实时截图（如无头/单测环境）时回退为带标题的规范摘要框，保证导出永不失败
  const label = lang === 'echarts' ? 'Chart (ECharts)' : 'Diagram (Mermaid)'
  return buildCodeBlock(`[${label}]\n${code.trim().slice(0, 600)}`, ctx)
}

function buildCodeBlock(code: string, ctx: CompileContext): Paragraph[] {
  const lines = code.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
  const runs: ParagraphChild[] = []
  lines.forEach((line, idx) => {
    runs.push(
      new TextRun({
        text: line || ' ',
        font: 'Consolas',
        size: 18,
        color: ctx.palette.body,
        ...(idx > 0 ? { break: 1 } : {}),
      }),
    )
  })
  return [
    new Paragraph({
      spacing: { before: 120, after: 160, line: 276 },
      shading: { type: ShadingType.CLEAR, color: 'auto', fill: ctx.palette.codeBg },
      border: {
        top: { style: BorderStyle.SINGLE, size: 4, color: ctx.palette.border, space: 6 },
        bottom: { style: BorderStyle.SINGLE, size: 4, color: ctx.palette.border, space: 6 },
        left: { style: BorderStyle.SINGLE, size: 4, color: ctx.palette.border, space: 8 },
        right: { style: BorderStyle.SINGLE, size: 4, color: ctx.palette.border, space: 8 },
      },
      children: runs,
    }),
  ]
}

function buildCalloutBlock(variant: string, title: string, body: string, ctx: CompileContext): DocxBlock[] {
  const style = CALLOUT_COLORS[variant] ?? CALLOUT_COLORS.info!
  const children: ParagraphChild[] = []
  const headingText = title || style.label
  children.push(
    new TextRun({
      text: headingText,
      bold: true,
      font: ctx.palette.headingFont,
      size: 21,
      color: style.border,
    }),
  )
  const bodyLines = body.split('\n').filter((line) => line.trim() !== '')
  for (const line of bodyLines) {
    const inlineTokens = mdParser.parseInline(line, {})
    children.push(new TextRun({ break: 1 }))
    children.push(...buildInlineRuns(inlineTokens[0]?.children ?? null, ctx, { size: 21 }))
  }
  return [
    new Paragraph({
      spacing: { before: 140, after: 160, line: 300 },
      indent: { left: 160, right: 120 },
      shading: { type: ShadingType.CLEAR, color: 'auto', fill: style.fill },
      border: {
        left: { style: BorderStyle.SINGLE, size: 18, color: style.border, space: 10 },
        top: { style: BorderStyle.SINGLE, size: 2, color: style.fill, space: 6 },
        bottom: { style: BorderStyle.SINGLE, size: 2, color: style.fill, space: 6 },
        right: { style: BorderStyle.SINGLE, size: 2, color: style.fill, space: 6 },
      },
      children,
    }),
  ]
}

function buildKpiTable(items: readonly { label: string; value: string; delta?: string }[], ctx: CompileContext): Table {
  const cols = Math.min(4, Math.max(1, items.length))
  const colWidth = Math.floor(ctx.contentWidthDxa / cols)
  const columnWidths = Array.from({ length: cols }, (_, idx) =>
    idx === cols - 1 ? ctx.contentWidthDxa - colWidth * (cols - 1) : colWidth,
  )

  const rows: TableRow[] = []
  for (let start = 0; start < items.length; start += cols) {
    const slice = items.slice(start, start + cols)
    const cells = columnWidths.map((width, idx) => {
      const item = slice[idx]
      const cellParagraphs: Paragraph[] = item
        ? [
            new Paragraph({
              spacing: { before: 40, after: 40 },
              children: [
                new TextRun({
                  text: item.label,
                  font: ctx.palette.bodyFont,
                  size: 18,
                  color: ctx.palette.muted,
                }),
              ],
            }),
            new Paragraph({
              spacing: { before: 20, after: item.delta ? 20 : 40 },
              children: [
                new TextRun({
                  text: item.value,
                  font: ctx.palette.headingFont,
                  size: 32,
                  bold: true,
                  color: ctx.palette.primary,
                }),
              ],
            }),
            ...(item.delta
              ? [
                  new Paragraph({
                    spacing: { before: 0, after: 40 },
                    children: [
                      new TextRun({
                        text: item.delta,
                        font: ctx.palette.bodyFont,
                        size: 18,
                        color: ctx.palette.muted,
                      }),
                    ],
                  }),
                ]
              : []),
          ]
        : [new Paragraph({ children: [] })]

      return new TableCell({
        width: { size: width, type: WidthType.DXA },
        shading: { type: ShadingType.CLEAR, color: 'auto', fill: item ? ctx.palette.tint : 'FFFFFF' },
        margins: { top: 120, bottom: 120, left: 160, right: 160 },
        borders: {
          top: { style: BorderStyle.SINGLE, size: 4, color: ctx.palette.border },
          bottom: { style: BorderStyle.SINGLE, size: 4, color: ctx.palette.border },
          left: { style: BorderStyle.SINGLE, size: 4, color: ctx.palette.border },
          right: { style: BorderStyle.SINGLE, size: 4, color: ctx.palette.border },
        },
        children: cellParagraphs,
      })
    })
    rows.push(new TableRow({ cantSplit: true, children: cells }))
  }

  return new Table({
    width: { size: ctx.contentWidthDxa, type: WidthType.DXA },
    columnWidths,
    layout: TableLayoutType.FIXED,
    rows,
  })
}

function compileMarkdownTokens(
  tokens: readonly Token[],
  sectionId: string,
  ctx: CompileContext,
): DocxBlock[] {
  const blocks: DocxBlock[] = []
  const listStack: ('bullet' | 'ordered')[] = []
  let quoteDepth = 0

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!

    if (tok.type === 'heading_open') {
      const inline = tokens[i + 1]
      const runs = buildInlineRuns(inline?.children ?? null, ctx, {
        font: ctx.palette.headingFont,
        size: headingSizeHalfPt(tok.tag),
        bold: true,
        color: tok.tag === 'h1' || tok.tag === 'h2' ? ctx.palette.heading : ctx.palette.primary,
      })
      blocks.push(
        new Paragraph({
          heading: headingLevelFor(tok.tag),
          keepNext: true,
          spacing: {
            before: tok.tag === 'h1' ? 320 : tok.tag === 'h2' ? 260 : 200,
            after: 120,
          },
          ...(tok.tag === 'h1'
            ? {
                border: {
                  bottom: { style: BorderStyle.SINGLE, size: 6, color: ctx.palette.border, space: 4 },
                },
              }
            : {}),
          children: runs,
        }),
      )
      i += 2 // 跳过 inline 与 heading_close
      continue
    }

    if (tok.type === 'bullet_list_open') {
      listStack.push('bullet')
      continue
    }
    if (tok.type === 'ordered_list_open') {
      listStack.push('ordered')
      continue
    }
    if (tok.type === 'bullet_list_close' || tok.type === 'ordered_list_close') {
      listStack.pop()
      continue
    }
    if (tok.type === 'blockquote_open') {
      quoteDepth += 1
      continue
    }
    if (tok.type === 'blockquote_close') {
      quoteDepth = Math.max(0, quoteDepth - 1)
      continue
    }

    if (tok.type === 'paragraph_open') {
      const inline = tokens[i + 1]
      const runs = buildInlineRuns(inline?.children ?? null, ctx, quoteDepth > 0 ? { color: ctx.palette.muted } : {})
      const opts: IParagraphOptions = {
        spacing: {
          before: listStack.length > 0 ? 40 : 60,
          after: listStack.length > 0 ? 80 : 140,
          line: 320,
        },
        children: runs,
        ...(listStack.length > 0
          ? {
              numbering: {
                reference: listStack[listStack.length - 1] === 'ordered' ? 'ftai-ordered' : 'ftai-bullet',
                level: Math.min(4, listStack.length - 1),
              },
            }
          : {}),
        ...(quoteDepth > 0
          ? {
              indent: { left: 280 * quoteDepth },
              border: {
                left: { style: BorderStyle.SINGLE, size: 12, color: ctx.palette.border, space: 10 },
              },
            }
          : {}),
      }
      blocks.push(new Paragraph(opts))
      i += 2
      continue
    }

    if (tok.type === 'fence' || tok.type === 'code_block') {
      const lang = tok.info.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
      if (lang === 'echarts' || lang === 'mermaid') {
        blocks.push(...buildVisualBlock(lang, tok.content, sectionId, ctx))
      } else {
        blocks.push(...buildCodeBlock(tok.content, ctx))
      }
      continue
    }

    if (tok.type === 'hr') {
      blocks.push(
        new Paragraph({
          spacing: { before: 160, after: 160 },
          border: {
            bottom: { style: BorderStyle.SINGLE, size: 6, color: ctx.palette.border, space: 1 },
          },
          children: [],
        }),
      )
      continue
    }

    if (tok.type === 'table_open') {
      const parsedRows: { isHeader: boolean; cells: { align?: string; tokens: readonly Token[] | null }[] }[] = []
      let inHead = false
      let currentRow: { align?: string; tokens: readonly Token[] | null }[] = []

      for (let j = i + 1; j < tokens.length; j += 1) {
        const sub = tokens[j]!
        if (sub.type === 'table_close') {
          i = j
          break
        }
        if (sub.type === 'thead_open') inHead = true
        else if (sub.type === 'thead_close') inHead = false
        else if (sub.type === 'tr_open') currentRow = []
        else if (sub.type === 'tr_close') {
          if (currentRow.length > 0) parsedRows.push({ isHeader: inHead, cells: currentRow })
        } else if (sub.type === 'th_open' || sub.type === 'td_open') {
          const rawStyle = sub.attrGet('style')
          const style = rawStyle === null ? '' : String(rawStyle)
          const align = /text-align:\s*right/i.test(style)
            ? 'right'
            : /text-align:\s*center/i.test(style)
              ? 'center'
              : 'left'
          const cellInline = tokens[j + 1]
          currentRow.push({ align, tokens: cellInline?.type === 'inline' ? cellInline.children : null })
        }
      }

      if (parsedRows.length > 0) {
        const colCount = Math.max(...parsedRows.map((row) => row.cells.length))
        const colWidth = Math.floor(ctx.contentWidthDxa / Math.max(1, colCount))
        const columnWidths = Array.from({ length: colCount }, (_, idx) =>
          idx === colCount - 1 ? ctx.contentWidthDxa - colWidth * (colCount - 1) : colWidth,
        )

        const docxRows = parsedRows.map((row, rowIdx) => {
          const cells = columnWidths.map((width, colIdx) => {
            const cell = row.cells[colIdx]
            const alignment =
              cell?.align === 'right'
                ? AlignmentType.RIGHT
                : cell?.align === 'center'
                  ? AlignmentType.CENTER
                  : AlignmentType.LEFT
            const fill = row.isHeader
              ? ctx.palette.tint
              : rowIdx % 2 === 0
                ? 'FAFAFA'
                : 'FFFFFF'
            return new TableCell({
              width: { size: width, type: WidthType.DXA },
              shading: { type: ShadingType.CLEAR, color: 'auto', fill },
              margins: { top: 80, bottom: 80, left: 120, right: 120 },
              borders: {
                top: { style: BorderStyle.SINGLE, size: 4, color: ctx.palette.border },
                bottom: {
                  style: BorderStyle.SINGLE,
                  size: row.isHeader ? 8 : 4,
                  color: row.isHeader ? ctx.palette.primary : ctx.palette.border,
                },
                left: { style: BorderStyle.SINGLE, size: 2, color: ctx.palette.border },
                right: { style: BorderStyle.SINGLE, size: 2, color: ctx.palette.border },
              },
              children: [
                new Paragraph({
                  alignment,
                  spacing: { before: 20, after: 20, line: 260 },
                  children: buildInlineRuns(cell?.tokens ?? null, ctx, {
                    size: 20,
                    ...(row.isHeader ? { bold: true, color: ctx.palette.heading } : {}),
                  }),
                }),
              ],
            })
          })
          return new TableRow({
            tableHeader: row.isHeader,
            cantSplit: true,
            children: cells,
          })
        })

        blocks.push(
          new Table({
            width: { size: ctx.contentWidthDxa, type: WidthType.DXA },
            columnWidths,
            layout: TableLayoutType.FIXED,
            rows: docxRows,
          }),
          new Paragraph({ spacing: { before: 0, after: 100 }, children: [] }),
        )
      }
      continue
    }
  }

  return blocks
}

/**
 * 将托管的 Document 产物确定性编译为规范 `.docx`（Word 2007+ OOXML）：
 * - 支持 A4 / Letter 纸张、4 套主题配色、封面页、目录摘要、页眉标题与页脚页码；
 * - 支持标题大纲、富文本段落、多级列表、双 DXA 宽表格、Callout、KPI 指标卡、本地 `/_blob/` 图片及 ECharts/Mermaid 高清截图嵌入。
 */
export async function buildDocumentDocx(
  store: ArtifactStore,
  artifactId: string,
  visualSnapshots: Readonly<Record<string, DocumentVisualSnapshot>> = {},
): Promise<ArtifactDocxExport> {
  const { meta, files } = store.readAllProjectFiles(artifactId)
  const docRaw = files.get('project/doc.json')
  const parsed = docRaw ? parseDocJson(docRaw) : null
  const doc = parsed?.ok ? parsed.doc : null
  const sections = resolveOrderedSections(doc, files).filter((section) => section.exists)

  const title = doc?.title || meta.title
  const paper = doc?.paper ?? 'a4'
  const theme = doc?.theme ?? 'research'
  const palette = THEME_PALETTES[theme]
  const pageDims = PAGE_DIMENSIONS[paper]
  const contentWidthDxa = pageDims.width - pageDims.margin * 2

  const ctx: CompileContext = {
    store,
    artifactId,
    palette,
    contentWidthDxa,
    visualSnapshots,
    visualSeq: 0,
  }

  const children: DocxBlock[] = []

  // 1. 封面页或页首标题块
  if (doc?.cover) {
    children.push(
      new Paragraph({ spacing: { before: 2400, after: 200 }, children: [] }),
      new Paragraph({
        spacing: { before: 0, after: 160 },
        border: { bottom: { style: BorderStyle.SINGLE, size: 18, color: palette.primary, space: 12 } },
        children: [
          new TextRun({
            text: title,
            font: palette.headingFont,
            size: 56,
            bold: true,
            color: palette.heading,
          }),
        ],
      }),
    )
    if (doc.subtitle) {
      children.push(
        new Paragraph({
          spacing: { before: 200, after: 400 },
          children: [
            new TextRun({
              text: doc.subtitle,
              font: palette.bodyFont,
              size: 28,
              color: palette.muted,
            }),
          ],
        }),
      )
    }
    const metaLine = [doc.author, doc.date].filter(Boolean).join('   |   ')
    if (metaLine) {
      children.push(
        new Paragraph({
          spacing: { before: 1200, after: 120 },
          children: [
            new TextRun({
              text: metaLine,
              font: palette.bodyFont,
              size: 22,
              color: palette.muted,
            }),
          ],
        }),
      )
    }
    children.push(new Paragraph({ children: [new PageBreak()] }))
  } else {
    const firstMd = sections[0]?.markdown.trimStart() ?? ''
    if (!/^#\s+/.test(firstMd)) {
      children.push(
        new Paragraph({
          heading: HeadingLevel.TITLE,
          spacing: { before: 0, after: 120 },
          children: [
            new TextRun({
              text: title,
              font: palette.headingFont,
              size: 44,
              bold: true,
              color: palette.heading,
            }),
          ],
        }),
      )
      if (doc?.subtitle) {
        children.push(
          new Paragraph({
            spacing: { before: 0, after: 100 },
            children: [
              new TextRun({
                text: doc.subtitle,
                font: palette.bodyFont,
                size: 24,
                color: palette.muted,
              }),
            ],
          }),
        )
      }
      const metaLine = [doc?.author, doc?.date].filter(Boolean).join(' · ')
      if (metaLine) {
        children.push(
          new Paragraph({
            spacing: { before: 0, after: 240 },
            border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: palette.border, space: 8 } },
            children: [
              new TextRun({
                text: metaLine,
                font: palette.bodyFont,
                size: 19,
                color: palette.muted,
              }),
            ],
          }),
        )
      }
    }
  }

  // 2. 可选静态目录摘要（无需在 Word/WPS 中手动右键“更新域”即可直接呈现）
  const allHeadings = sections.flatMap((section) => section.headings).filter((h) => h.level <= 3)
  if (doc?.toc && allHeadings.length >= 2) {
    children.push(
      new Paragraph({
        keepNext: true,
        spacing: { before: 120, after: 100 },
        children: [
          new TextRun({
            text: /[\u4e00-\u9fff]/.test(title) ? '目录' : 'Contents',
            font: palette.headingFont,
            size: 26,
            bold: true,
            color: palette.primary,
          }),
        ],
      }),
    )
    for (const heading of allHeadings) {
      children.push(
        new Paragraph({
          spacing: { before: 20, after: 40 },
          indent: { left: (heading.level - 1) * 280 },
          children: [
            new TextRun({
              text: heading.text,
              font: palette.bodyFont,
              size: heading.level === 1 ? 21 : 20,
              bold: heading.level === 1,
              color: heading.level === 1 ? palette.heading : palette.muted,
            }),
          ],
        }),
      )
    }
    children.push(
      new Paragraph({
        spacing: { before: 80, after: 200 },
        border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: palette.border, space: 1 } },
        children: [],
      }),
    )
  }

  // 3. 编译各章节正文
  for (const section of sections) {
    ctx.visualSeq = 0
    const segments = splitDocumentSegments(section.markdown)
    for (const segment of segments) {
      if (segment.kind === 'pagebreak') {
        children.push(new Paragraph({ children: [new PageBreak()] }))
      } else if (segment.kind === 'callout') {
        children.push(...buildCalloutBlock(segment.variant, segment.title, segment.body, ctx))
      } else if (segment.kind === 'kpi') {
        children.push(
          buildKpiTable(segment.items, ctx),
          new Paragraph({ spacing: { before: 0, after: 120 }, children: [] }),
        )
      } else {
        const tokens = mdParser.parse(segment.content, {})
        children.push(...compileMarkdownTokens(tokens, section.id, ctx))
      }
    }
  }

  if (children.length === 0) {
    children.push(new Paragraph({ children: [new TextRun({ text: title, font: palette.bodyFont, size: 22 })] }))
  }

  const headerObj = new Header({
    children: [
      new Paragraph({
        alignment: AlignmentType.RIGHT,
        children: [
          new TextRun({
            text: title,
            font: palette.bodyFont,
            size: 17,
            color: palette.muted,
          }),
        ],
      }),
    ],
  })

  const footerObj = new Footer({
    children: [
      new Paragraph({
        alignment: AlignmentType.CENTER,
        children: [
          new TextRun({ children: [PageNumber.CURRENT], font: palette.bodyFont, size: 18, color: palette.muted }),
          new TextRun({ text: ' / ', font: palette.bodyFont, size: 18, color: palette.muted }),
          new TextRun({ children: [PageNumber.TOTAL_PAGES], font: palette.bodyFont, size: 18, color: palette.muted }),
        ],
      }),
    ],
  })

  const sectionConfig: ISectionOptions = {
    properties: {
      page: {
        size: { width: pageDims.width, height: pageDims.height },
        margin: {
          top: pageDims.margin,
          bottom: pageDims.margin,
          left: pageDims.margin,
          right: pageDims.margin,
        },
      },
      titlePage: Boolean(doc?.cover),
    },
    ...(doc?.pageNumbers !== false ? { headers: { default: headerObj }, footers: { default: footerObj } } : {}),
    children,
  }

  const wordDoc = new Document({
    title,
    creator: doc?.author ?? 'FtAi Desktop',
    numbering: {
      config: [
        {
          reference: 'ftai-bullet',
          levels: [0, 1, 2, 3, 4].map((level) => ({
            level,
            format: LevelFormat.BULLET,
            text: level % 2 === 0 ? '\u2022' : '\u25E6',
            alignment: AlignmentType.LEFT,
            style: {
              paragraph: {
                indent: { left: 420 + level * 360, hanging: 240 },
              },
            },
          })),
        },
        {
          reference: 'ftai-ordered',
          levels: [0, 1, 2, 3, 4].map((level) => ({
            level,
            format: LevelFormat.DECIMAL,
            text: `%${String(level + 1)}.`,
            alignment: AlignmentType.LEFT,
            style: {
              paragraph: {
                indent: { left: 420 + level * 360, hanging: 240 },
              },
            },
          })),
        },
      ],
    },
    sections: [sectionConfig],
  })

  const buffer = await Packer.toBuffer(wordDoc)
  return {
    title,
    base64: buffer.toString('base64'),
  }
}
