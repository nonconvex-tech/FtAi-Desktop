/**
 * documents 工具的 Office 部分（DOCX、XLSX、PPTX），移植自旧版 Rust `ext/documents/src/tool.rs`。
 *
 * officecli 只在私有临时目录里的副本上跑：读、检查、截图与导出读副本；新建、整份替换、文本替换与批量修改改完副本后
 * 读回字节，由工具经沙箱围栏写回原处（tools.ts）。所以 officecli 碰不到用户的文件，也不需要进命令沙箱。
 * 批量命令里的外部素材先复制进副本旁的 `assets/`，命令里不许出现临时目录以外的主机绝对路径。
 * @module
 */
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, isAbsolute, join, relative } from 'node:path'
import { z } from 'zod'
import { DocumentError, EXTENSIONS, MAX_DOCUMENT_BYTES, messageOf, pageOutOfRangeError, type OfficeFormat } from './formats.ts'
import { failureMessage, runOfficecli, type OfficecliOutput } from './officecli.ts'
import { DEFAULT_VISUAL_PAGE_COUNT, type VisualDocument, type VisualPage } from './visual.ts'
import { captureHtmlWithEdge } from './edge-screenshot.ts'
import { slideSize, stripViewerChrome } from './slides.ts'
import { renderOfficeHtml } from './office-html.ts'

/** 一次批量修改最多几条命令、命令 JSON 最大多少，同旧版。 */
const MAX_BATCH_COMMANDS = 500
const MAX_BATCH_BYTES = 8 * 1024 * 1024
/** 批量修改允许的命令（官方 CLI 的其余命令如 open、watch、merge 不开放）。 */
const BATCH_COMMANDS: ReadonlySet<string> = new Set(['meta', 'add', 'set', 'remove', 'move', 'swap', 'get', 'query', 'raw-set', 'add-part'])
/** 这些字段是文档内的位置，不是文件路径，不查。 */
const LOCATION_FIELDS: ReadonlySet<string> = new Set(['path', 'parent', 'selector', 'path2', 'to', 'after', 'before', 'part'])

export type InspectMode = 'outline' | 'text' | 'annotated' | 'issues' | 'stats' | 'forms' | 'get' | 'query'
export type HelpOperation = 'add' | 'set' | 'get' | 'query' | 'remove'

/** 一份文档在私有临时目录里的副本。 */
export interface OfficeFile {
  readonly dir: string
  readonly path: string
}

/** 批量修改引用的外部素材：命令里写 `asset://<name>`。 */
export interface BatchAsset {
  readonly name: string
  /** 原路径，只用来取扩展名；内容由 `readAsset` 读。 */
  readonly path: string
}

export interface BatchOutcome {
  readonly bytes: Uint8Array
  readonly result: unknown
  readonly validation: unknown
}

function tempFailed(error: unknown): DocumentError {
  return new DocumentError('office_temp_failed', { message: messageOf(error) })
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined
}

function parseJson(stdout: string): unknown {
  try {
    return JSON.parse(stdout.trim()) as unknown
  } catch (error) {
    throw new DocumentError('office_engine_invalid_output', { message: messageOf(error) })
  }
}

/** Rust `str::lines`：按 `\n` 切、去掉行尾的 `\r`，末尾的换行不多出一行。 */
function lines(text: string): string[] {
  if (text === '') return []
  const parts = text.split('\n')
  if (parts.at(-1) === '') parts.pop()
  return parts.map(line => (line.endsWith('\r') ? line.slice(0, -1) : line))
}

/** 在私有临时目录里做完一件事，结束后整个删掉（同旧版的 TempDir）。 */
async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'ftai-documents-')).catch((error: unknown) => { throw tempFailed(error) })
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** 把字节写成临时目录里的一份副本再交给 `run`。 */
export async function withOfficeFile<T>(format: OfficeFormat, bytes: Uint8Array, run: (file: OfficeFile) => Promise<T>): Promise<T> {
  return await withTempDir(async (dir) => {
    const path = join(dir, `document.${EXTENSIONS[format]}`)
    await writeFile(path, bytes).catch((error: unknown) => { throw tempFailed(error) })
    return await run({ dir, path })
  })
}

async function readOfficeFile(file: OfficeFile): Promise<Uint8Array> {
  const bytes = await readFile(file.path).catch((error: unknown) => { throw tempFailed(error) })
  if (bytes.length > MAX_DOCUMENT_BYTES) throw new DocumentError('document_too_large', { sizeBytes: bytes.length, maxBytes: MAX_DOCUMENT_BYTES })
  return bytes
}

/** 随包的 officecli。起不来、超时、超限时报 `office_engine_failed`；工具调用中止时原样抛出中止原因。 */
export class OfficeEngine {
  constructor(private readonly binary: string) {}

  async run(args: readonly string[], signal: AbortSignal): Promise<OfficecliOutput> {
    try {
      return await runOfficecli(this.binary, args, signal)
    } catch (error) {
      if (signal.aborted) throw error
      throw new DocumentError('office_engine_failed', { message: messageOf(error) })
    }
  }

  /** 要 JSON 结果的命令：非零退出或结果里 `success: false` 都算失败，同旧版。 */
  async json(args: readonly string[], signal: AbortSignal): Promise<unknown> {
    const output = await this.run(args, signal)
    const result = parseJson(output.stdout)
    if (!output.success || field(result, 'success') === false) {
      throw new DocumentError('office_engine_failed', { message: failureMessage(output), result })
    }
    return result
  }

  /** OpenXML 校验：结果（含错误条目）原样返回，只有输出不是 JSON 时失败，同旧版。 */
  async validate(path: string, signal: AbortSignal): Promise<unknown> {
    return parseJson((await this.run(['validate', path, '--json'], signal)).stdout)
  }

  /** 批量命令写进副本旁的文件经 `--input` 交给 officecli（旧版经 stdin，效果相同）。 */
  async batch(file: OfficeFile, commands: readonly unknown[], signal: AbortSignal): Promise<unknown> {
    const input = join(file.dir, `commands-${randomUUID()}.json`)
    await writeFile(input, JSON.stringify(commands)).catch((error: unknown) => { throw tempFailed(error) })
    try {
      return await this.json(['batch', file.path, '--input', input, '--json'], signal)
    } finally {
      await rm(input, { force: true })
    }
  }
}

/** 校验结果里的错误条数（`/data/count`），读不到当 0，同旧版。 */
export function validationErrorCount(validation: unknown): number {
  const count = field(field(validation, 'data'), 'count')
  return typeof count === 'number' ? count : 0
}

// ── 新建 ──────────────────────────────────────────────────────────────────

/**
 * 新建文档的主题字体，按宿主平台取值。officecli 建空文档时只按系统语言选「Windows 上的那一套」（中文固定 Calibri + 等线，
 * docx 的 docDefaults 还带 Times New Roman），这些字体在 macOS 上都没有，新建的文档一打开就是替换字形，而且主题在新建时就写进文件，
 * 之后的元素都继承它。Windows 上引擎默认值本来就对，返回 undefined。
 */
export function hostThemeFonts(platform: NodeJS.Platform): { latin: string; eastAsian: string } | undefined {
  if (platform === 'win32') return undefined
  // macOS 系统自带，PingFang SC 覆盖简繁中文
  if (platform === 'darwin') return { latin: 'Helvetica Neue', eastAsian: 'PingFang SC' }
  return { latin: 'DejaVu Sans', eastAsian: 'Noto Sans CJK SC' }
}

/** 把主题（与 docx 的 docDefaults）的字体改成宿主平台装了的。尽力而为：失败只是字体退回引擎默认，不报错。 */
async function rethemeToHostFonts(engine: OfficeEngine, format: OfficeFormat, path: string, signal: AbortSignal): Promise<void> {
  const fonts = hostThemeFonts(process.platform)
  if (fonts === undefined) return
  const edits: [part: string, xpath: string, attribute: string][] = []
  for (const scheme of ['majorFont', 'minorFont']) {
    edits.push(['/theme', `//a:fontScheme/a:${scheme}/a:latin`, `typeface=${fonts.latin}`])
    edits.push(['/theme', `//a:fontScheme/a:${scheme}/a:ea`, `typeface=${fonts.eastAsian}`])
  }
  if (format === 'docx') {
    // docx 的正文默认字体不走主题，另存在 styles 的 docDefaults 里
    for (const attribute of ['w:ascii', 'w:hAnsi']) edits.push(['/styles', '//w:docDefaults//w:rFonts', `${attribute}=${fonts.latin}`])
    edits.push(['/styles', '//w:docDefaults//w:rFonts', `w:eastAsia=${fonts.eastAsian}`])
  }
  for (const [part, xpath, attribute] of edits) {
    try {
      await engine.json(['raw-set', path, part, '--xpath', xpath, '--action', 'setattr', '--xml', attribute, '--json'], signal)
    } catch (error) {
      if (signal.aborted) throw error
    }
  }
}

const Workbook = z.strictObject({
  sheets: z.array(z.strictObject({ name: z.string(), rows: z.array(z.array(z.unknown())) })),
})
const Presentation = z.strictObject({
  title: z.string().nullish(),
  slides: z.array(z.strictObject({ title: z.string(), bullets: z.array(z.string()).optional() })),
})
export type WorkbookContent = z.infer<typeof Workbook>
export type PresentationContent = z.infer<typeof Presentation>

function parsedJson(content: string): { ok: true; value: unknown } | { ok: false; message: string } {
  try {
    return { ok: true, value: JSON.parse(content) as unknown }
  } catch (error) {
    return { ok: false, message: messageOf(error) }
  }
}

/**
 * XLSX 的新建内容：Skill 给的 `{"sheets":[{"name","rows"}]}`（序列化成字符串）；不是以 `{` 开头的内容按制表符分隔的纯文本，
 * 落在 Sheet1。以 `{` 开头却不合规时报错，不按文本处理，同旧版。
 * @throws DocumentError `workbook_requires_sheet`、`invalid_workbook_content`。
 */
export function parseWorkbookContent(content: string): WorkbookContent {
  const json = parsedJson(content)
  const parsed = json.ok ? Workbook.safeParse(json.value) : undefined
  if (parsed?.success === true) {
    if (parsed.data.sheets.length === 0) throw new DocumentError('workbook_requires_sheet')
    return parsed.data
  }
  if (content.trimStart().startsWith('{')) {
    throw new DocumentError('invalid_workbook_content', { message: json.ok ? (parsed?.error.message ?? '') : json.message })
  }
  return { sheets: [{ name: 'Sheet1', rows: lines(content).map(line => line.split('\t')) }] }
}

/** 0 起的行列号换成 A1 形式的单元格引用。 */
export function cellRef(row: number, column: number): string {
  let rest = column + 1
  let letters = ''
  while (rest > 0) {
    const remainder = (rest - 1) % 26
    letters = String.fromCharCode(65 + remainder) + letters
    rest = Math.floor((rest - 1) / 26)
  }
  return `${letters}${String(row + 1)}`
}

/** 新建工作簿的命令：第一张改名、其余新增，逐格写值；以 `=` 开头的字符串写成公式，空值跳过。 */
export function spreadsheetSeedCommands(content: WorkbookContent): unknown[] {
  const commands: unknown[] = []
  content.sheets.forEach((sheet, sheetIndex) => {
    if (sheetIndex === 0) {
      if (sheet.name !== 'Sheet1') commands.push({ command: 'set', path: '/Sheet1', props: { name: sheet.name } })
    } else {
      commands.push({ command: 'add', parent: '/', type: 'sheet', props: { name: sheet.name } })
    }
    sheet.rows.forEach((row, rowIndex) => {
      row.forEach((cell, columnIndex) => {
        if (cell === null) return
        const props = typeof cell === 'string' && cell.startsWith('=') ? { formula: cell.replace(/^=+/u, '') } : { value: cell }
        commands.push({ command: 'set', path: `/${sheet.name}/${cellRef(rowIndex, columnIndex)}`, props })
      })
    })
  })
  return commands
}

/**
 * PPTX 的新建内容：Skill 给的 `{"title","slides":[{"title","bullets"}]}`（序列化成字符串）；纯文本以 `---` 分页，
 * 每页第一行是标题、其余是要点，没有内容时给一页「Slide 1」。以 `{` 开头却不合规时报错，同旧版。
 * @throws DocumentError `presentation_requires_slide`、`invalid_presentation_content`。
 */
export function parsePresentationContent(content: string): PresentationContent {
  const json = parsedJson(content)
  const parsed = json.ok ? Presentation.safeParse(json.value) : undefined
  if (parsed?.success === true) {
    if (parsed.data.slides.length === 0) throw new DocumentError('presentation_requires_slide')
    return parsed.data
  }
  if (content.trimStart().startsWith('{')) {
    throw new DocumentError('invalid_presentation_content', { message: json.ok ? (parsed?.error.message ?? '') : json.message })
  }
  const slides: string[][] = []
  let current: string[] = []
  for (const line of lines(content)) {
    if (line.trim() === '---') {
      if (current.length > 0) slides.push(current)
      current = []
    } else if (line.trim() !== '') {
      current.push(line.trim())
    }
  }
  if (current.length > 0) slides.push(current)
  if (slides.length === 0) slides.push(['Slide 1'])
  return { slides: slides.map(([title = '', ...bullets]) => ({ title, bullets })) }
}

/** 新建演示文稿的命令：每页一张空白版式，标题与要点各一个文本框（版式取值同旧版）。 */
export function presentationSeedCommands(content: PresentationContent): unknown[] {
  const commands: unknown[] = []
  content.slides.forEach((slide, index) => {
    const parent = `/slide[${String(index + 1)}]`
    commands.push({ command: 'add', parent: '/', type: 'slide', props: { layout: 'blank', background: 'FFFFFF' } })
    commands.push({
      command: 'add', parent, type: 'shape',
      props: { text: slide.title, x: '0.8in', y: '0.5in', width: '11.7in', height: '0.8in', size: '32pt', bold: true, color: '1F2937', line: 'none', fill: 'none' },
    })
    const bullets = slide.bullets ?? []
    if (bullets.length > 0) {
      commands.push({
        command: 'add', parent, type: 'shape',
        props: { text: bullets.map(bullet => `• ${bullet}`).join('\n'), x: '0.9in', y: '1.6in', width: '11.4in', height: '5.2in', size: '20pt', color: '374151', line: 'none', fill: 'none' },
      })
    }
  })
  return commands
}

/** 新建内容换成写入命令：DOCX 每行一段，XLSX、PPTX 见上面。 */
function seedCommands(format: OfficeFormat, content: string): unknown[] {
  if (format === 'docx') return lines(content).map(line => ({ command: 'add', parent: '/body', type: 'paragraph', props: { text: line } }))
  return format === 'xlsx' ? spreadsheetSeedCommands(parseWorkbookContent(content)) : presentationSeedCommands(parsePresentationContent(content))
}

/**
 * 按内容新建一份 Office 文档：空文档、改主题字体、写入内容，校验有错误时不交出。
 * @throws DocumentError 内容不合规、引擎失败或 `office_validation_failed`。
 */
export async function encodeOffice(engine: OfficeEngine, format: OfficeFormat, content: string, signal: AbortSignal): Promise<Uint8Array> {
  const commands = seedCommands(format, content)
  return await withTempDir(async (dir) => {
    const file = { dir, path: join(dir, `document.${EXTENSIONS[format]}`) }
    await engine.json(['create', file.path, '--json'], signal)
    await rethemeToHostFonts(engine, format, file.path, signal)
    if (commands.length > 0) await engine.batch(file, commands, signal)
    const validation = await engine.validate(file.path, signal)
    if (validationErrorCount(validation) > 0) throw new DocumentError('office_validation_failed', { validation })
    return await readOfficeFile(file)
  })
}

// ── 读取与检查 ────────────────────────────────────────────────────────────

/** DOCX 段落查询的结果只留位置、类型与文字（引擎的结果带大量格式字段）。 */
export function compactOfficeQuery(result: unknown): { count: number; elements: unknown[] } {
  const results = field(field(result, 'data'), 'results')
  const elements = (Array.isArray(results) ? results : []).map(element => ({
    path: field(element, 'path') ?? null,
    type: field(element, 'type') ?? null,
    text: field(element, 'text') ?? null,
  }))
  return { count: elements.length, elements }
}

/** 文本读取：DOCX 给段落（含表格里的文字），XLSX、PPTX 给引擎的文本视图；都是缩进两格的 JSON 文本。 */
export async function decodeOffice(engine: OfficeEngine, format: OfficeFormat, bytes: Uint8Array, signal: AbortSignal): Promise<string> {
  return await withOfficeFile(format, bytes, async (file) => {
    const result = format === 'docx'
      ? compactOfficeQuery(await engine.json(['query', file.path, 'paragraph', '--json'], signal))
      : await engine.json(['view', file.path, 'text', '--json'], signal)
    return JSON.stringify(result, null, 2)
  })
}

/**
 * 结构检查：`get` 按 DOM path、`query` 按元素名，其余是引擎的视图。
 * @throws DocumentError `inspect_target_required`（get、query 没给 target）或引擎失败。
 */
export async function inspectOffice(engine: OfficeEngine, format: OfficeFormat, bytes: Uint8Array, mode: InspectMode, target: string | undefined, signal: AbortSignal): Promise<unknown> {
  if ((mode === 'get' || mode === 'query') && target === undefined) throw new DocumentError('inspect_target_required', { mode })
  return await withOfficeFile(format, bytes, async (file) => {
    const command = mode === 'get' || mode === 'query' ? [mode, file.path, target as string] : ['view', file.path, mode]
    return await engine.json([...command, '--json'], signal)
  })
}

/** OpenXML 校验，不改文件。 */
export async function validateOffice(engine: OfficeEngine, format: OfficeFormat, bytes: Uint8Array, signal: AbortSignal): Promise<unknown> {
  return await withOfficeFile(format, bytes, async file => await engine.validate(file.path, signal))
}

// ── 修改 ──────────────────────────────────────────────────────────────────

/** 改完副本后校验错误不许变多：引擎能写出结构有问题的文件，不能把它写回用户那里。 */
async function guardedChange(engine: OfficeEngine, file: OfficeFile, change: () => Promise<unknown>, signal: AbortSignal): Promise<{ result: unknown; validation: unknown }> {
  const before = await engine.validate(file.path, signal)
  const result = await change()
  const after = await engine.validate(file.path, signal)
  if (validationErrorCount(after) > validationErrorCount(before)) throw new DocumentError('office_validation_regressed', { before, after })
  return { result, validation: after }
}

/**
 * 全文查找替换，按查找串排序依次替换（旧版的 BTreeMap 顺序）。
 * @throws DocumentError `empty_replacements`、`office_validation_regressed` 或引擎失败。
 */
export async function replaceOfficeText(engine: OfficeEngine, format: OfficeFormat, bytes: Uint8Array, replacements: Readonly<Record<string, string>>, signal: AbortSignal): Promise<Uint8Array> {
  const finds = Object.keys(replacements).sort()
  if (finds.length === 0) throw new DocumentError('empty_replacements')
  const commands = finds.map(find => ({ command: 'set', path: '/', props: { find, replace: replacements[find] } }))
  return await withOfficeFile(format, bytes, async (file) => {
    await guardedChange(engine, file, () => engine.batch(file, commands, signal), signal)
    return await readOfficeFile(file)
  })
}

/**
 * 批量命令的形状：1 到 500 条，每条是带裸命令名的对象，命令名在允许的范围内。
 * @throws DocumentError `invalid_office_batch`、`office_command_not_allowed`。
 */
export function validateBatchCommands(commands: readonly unknown[]): void {
  if (commands.length === 0 || commands.length > MAX_BATCH_COMMANDS) throw new DocumentError('invalid_office_batch', { maxCommands: MAX_BATCH_COMMANDS })
  commands.forEach((command, index) => {
    const name = field(command, 'command')
    if (typeof name !== 'string') throw new DocumentError('invalid_office_batch', { index, message: 'missing command' })
    if (!BATCH_COMMANDS.has(name)) throw new DocumentError('office_command_not_allowed', { index, command: name })
  })
}

/** 素材名只许 ASCII 字母、数字、`-` 与 `_`，不超过 64 个字符。 */
function validAssetName(name: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/u.test(name)
}

/** 素材文件的扩展名照原路径（只收 1 到 12 位字母数字），引擎靠它认格式。 */
function assetExtension(path: string): string {
  const extension = extname(path).slice(1)
  return /^[A-Za-z0-9]{1,12}$/u.test(extension) ? `.${extension}` : ''
}

/**
 * 把命令里的 `asset://<name>` 换成复制进临时目录的路径；名字长的先换，免得 `logo` 吃掉 `logo-dark` 的前缀。
 * @returns 新的值，原值不变。
 */
export function rewriteAssetTokens(value: unknown, assets: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') {
    const names = [...assets.keys()].sort((a, b) => b.length - a.length)
    return names.reduce((text, name) => text.replaceAll(`asset://${name}`, assets.get(name) as string), value)
  }
  if (Array.isArray(value)) return value.map(item => rewriteAssetTokens(item, assets))
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewriteAssetTokens(item, assets)]))
  }
  return value
}

/** 是否像一个主机绝对路径：Windows 上 `isAbsolute` 不认 `/Users/...`，模型仍可能这样写，一并当绝对路径。 */
function looksLikeAbsoluteHostPath(path: string): boolean {
  return isAbsolute(path) || path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:[\\/]/u.test(path)
}

/** 属性值里引用临时目录以外的主机文件（可带 `image:` 等前缀）。 */
export function isDisallowedFileReference(value: string, tempRoot: string): boolean {
  const prefix = ['image:', 'video:', 'audio:', 'file:'].find(candidate => value.startsWith(candidate))
  const path = prefix === undefined ? value : value.slice(prefix.length)
  if (!looksLikeAbsoluteHostPath(path)) return false
  const inside = relative(tempRoot, path)
  return inside.startsWith('..') || isAbsolute(inside)
}

function checkPropertyPaths(value: unknown, tempRoot: string): void {
  if (typeof value === 'string') {
    // 换完还剩 `asset://` 说明引用了没声明的素材
    if (value.includes('asset://') || isDisallowedFileReference(value, tempRoot)) throw new DocumentError('office_external_path_not_allowed', { value })
  } else if (Array.isArray(value)) {
    for (const item of value) checkPropertyPaths(item, tempRoot)
  } else if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) checkPropertyPaths(item, tempRoot)
  }
}

/**
 * 命令里除文档内位置以外的字段不许引用临时目录以外的主机文件：外部素材必须经 `assets` 声明，
 * 否则模型可以借图片属性把沙箱外的任意文件嵌进文档。
 * @throws DocumentError `invalid_office_batch`、`office_external_path_not_allowed`。
 */
export function validateBatchPaths(commands: readonly unknown[], tempRoot: string): void {
  for (const command of commands) {
    if (typeof command !== 'object' || command === null || Array.isArray(command)) throw new DocumentError('invalid_office_batch')
    for (const [key, value] of Object.entries(command)) {
      if (!LOCATION_FIELDS.has(key)) checkPropertyPaths(value, tempRoot)
    }
  }
}

/**
 * 批量修改：先查命令与素材，在副本上执行，校验错误不许变多。
 * @param readAsset - 读一个素材（工具经 `ctx.fs` 读，路径规则与沙箱同读取）。
 * @throws DocumentError 命令或素材不合规、`office_batch_too_large`、`office_validation_regressed` 或引擎失败。
 */
export async function batchOffice(
  engine: OfficeEngine,
  format: OfficeFormat,
  bytes: Uint8Array,
  commands: readonly unknown[],
  assets: readonly BatchAsset[],
  readAsset: (path: string) => Promise<Uint8Array>,
  signal: AbortSignal,
): Promise<BatchOutcome> {
  validateBatchCommands(commands)
  return await withOfficeFile(format, bytes, async (file) => {
    const materialized = new Map<string, string>()
    let totalBytes = 0
    for (const asset of assets) {
      if (!validAssetName(asset.name) || materialized.has(asset.name)) throw new DocumentError('invalid_office_asset', { name: asset.name })
      const content = await readAsset(asset.path)
      totalBytes += content.length
      if (totalBytes > MAX_DOCUMENT_BYTES) throw new DocumentError('office_assets_too_large', { maxBytes: MAX_DOCUMENT_BYTES })
      const directory = join(file.dir, 'assets')
      const destination = join(directory, `${asset.name}${assetExtension(asset.path)}`)
      await mkdir(directory, { recursive: true }).catch((error: unknown) => { throw tempFailed(error) })
      await writeFile(destination, content).catch((error: unknown) => { throw tempFailed(error) })
      materialized.set(asset.name, destination)
    }
    const rewritten = rewriteAssetTokens(commands, materialized) as unknown[]
    validateBatchPaths(rewritten, file.dir)
    if (Buffer.byteLength(JSON.stringify(rewritten)) > MAX_BATCH_BYTES) throw new DocumentError('office_batch_too_large', { maxBytes: MAX_BATCH_BYTES })
    const { result, validation } = await guardedChange(engine, file, () => engine.batch(file, rewritten, signal), signal)
    return { bytes: await readOfficeFile(file), result, validation }
  })
}

// ── 截图、导出与帮助 ──────────────────────────────────────────────────────

const UNIT_LABELS: Readonly<Record<OfficeFormat, string>> = { docx: 'Page', xlsx: 'Sheet', pptx: 'Slide' }

/** 截一页（工作表、幻灯片）；引擎在 stderr 报总页数，部分 DOCX 渲染器不报。 */
async function renderOfficePage(engine: OfficeEngine, format: OfficeFormat, file: OfficeFile, page: number, signal: AbortSignal): Promise<{ page: VisualPage; total: number | undefined }> {
  if (process.platform === 'win32' && format === 'pptx') return await renderWindowsPptxPage(engine, file, page, signal)
  const output = join(file.dir, `page-${String(page)}.png`)
  const result = await engine.run(['view', file.path, 'screenshot', '--page', String(page), '--out', output, '--json'], signal)
  if (!result.success) throw new DocumentError('office_render_failed', { message: failureMessage(result), page })
  const png = await readFile(output).catch((error: unknown) => { throw new DocumentError('office_render_failed', { message: messageOf(error), page }) })
  const reported = /^\s*\[pages\] total=(\d+)\s*$/mu.exec(result.stderr)?.[1]
  return { page: { number: page, label: `${UNIT_LABELS[format]} ${String(page)}`, png }, total: reported === undefined ? undefined : Number(reported) }
}

/** Windows 的 PPTX 仍由 OfficeCLI 排版，只由应用接管 Edge 截图的等待和临时资源生命周期。 */
async function renderWindowsPptxPage(engine: OfficeEngine, file: OfficeFile, page: number, signal: AbortSignal): Promise<{ page: VisualPage; total: number }> {
  const stats = await engine.json(['view', file.path, 'stats', '--json'], signal)
  const total = field(field(stats, 'data'), 'slides')
  if (typeof total !== 'number' || !Number.isInteger(total) || total < 1) throw new DocumentError('office_render_failed', { page, message: 'invalid slide count' })
  if (page < 1 || page > total) throw pageOutOfRangeError(total)
  const raw = await engine.run(['raw', file.path, '/presentation'], signal)
  const size = raw.success ? slideSize(raw.stdout) : undefined
  if (!size) throw new DocumentError('office_render_failed', { page, message: 'invalid slide size' })
  const html = await engine.run(['view', file.path, 'html', '--page', String(page)], signal)
  if (!html.success || !html.stdout.includes('<html')) throw new DocumentError('office_render_failed', { page, message: failureMessage(html) })
  // 与 OfficeCLI 的截图上限一致，点换成 96dpi 像素，保持长宽比。
  const scale = Math.min(4 / 3, 1920 / Math.max(size.widthPt, size.heightPt))
  try {
    const png = await captureHtmlWithEdge(stripViewerChrome(html.stdout), Math.round(size.widthPt * scale), Math.round(size.heightPt * scale), signal)
    return { page: { number: page, label: `Slide ${String(page)}`, png }, total }
  } catch (error) {
    if (signal.aborted) throw signal.reason
    throw new DocumentError('office_render_failed', { page, message: messageOf(error) })
  }
}

/**
 * 视觉读取：先截第一张要的页拿到总页数，没指定页码时给前 8 页；总页数不知道时只给首页（不生成一串空白图），同旧版。
 * @throws DocumentError `invalid_document_pages`（页码超出）、`office_render_failed` 或引擎失败。
 */
export async function renderOffice(engine: OfficeEngine, format: OfficeFormat, bytes: Uint8Array, requested: readonly number[] | undefined, signal: AbortSignal): Promise<VisualDocument> {
  return await withOfficeFile(format, bytes, async (file) => {
    if (process.platform === 'win32' && (format === 'docx' || format === 'xlsx')) {
      // HTML 只导出一次，浏览器内完成整篇分页或切换工作表，避免逐页进程误计总页数、串页。
      const html = await engine.run(['view', file.path, 'html'], signal)
      if (!html.success || !html.stdout.includes('<html')) throw new DocumentError('office_render_failed', { message: failureMessage(html) })
      try {
        return await renderOfficeHtml(html.stdout, format, requested, signal)
      } catch (error) {
        if (signal.aborted || error instanceof DocumentError) throw error
        throw new DocumentError('office_render_failed', { message: messageOf(error) })
      }
    }
    const firstPage = requested?.[0] ?? 1
    const first = await renderOfficePage(engine, format, file, firstPage, signal)
    const total = first.total
    const selected = [...new Set(requested ?? Array.from({ length: Math.min(total ?? 1, DEFAULT_VISUAL_PAGE_COUNT) }, (_, index) => index + 1))].sort((a, b) => a - b)
    if (total !== undefined && selected.some(page => page > total)) throw pageOutOfRangeError(total)
    const pages: VisualPage[] = []
    for (const page of selected) pages.push(page === firstPage ? first.page : (await renderOfficePage(engine, format, file, page, signal)).page)
    return { pages, totalUnits: total, hasMore: requested === undefined && (total === undefined || total > pages.length) }
  })
}

/**
 * 导出 HTML（convert 的 Office → HTML）。
 * @throws DocumentError `office_export_failed` 或引擎失败。
 */
export async function exportOfficeHtml(engine: OfficeEngine, format: OfficeFormat, bytes: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
  return await withOfficeFile(format, bytes, async (file) => {
    const output = join(file.dir, 'export.html')
    const result = await engine.run(['view', file.path, 'html', '--out', output, '--json'], signal)
    if (!result.success) throw new DocumentError('office_export_failed', { message: failureMessage(result) })
    return await readFile(output).catch((error: unknown) => { throw new DocumentError('office_export_failed', { message: messageOf(error) }) })
  })
}

/**
 * 去掉帮助里引擎的名字与用法行，再说明怎么把 CLI 写法换成工具参数：模型照抄 CLI 字符串是旧版最常见的错用。
 */
export function redactOfficeEngineBrand(text: string): string {
  const kept = text.split('\n').filter(line => line.trim() !== 'Usage:' && !line.toLowerCase().includes('officecli')).join('\n')
  return `${kept}

For documents_batch, translate CLI examples such as \`add /body --type paragraph --prop text="Hi"\` into \`{"command":"add","parent":"/body","type":"paragraph","props":{"text":"Hi"}}\`. Use documents_inspect for get/query (target is an element name like "paragraph" or "table-cell", not an XPath).`
}

/**
 * 元素与操作的 schema 帮助。
 * @throws DocumentError `invalid_office_element`（元素名只许字母数字、`-`、`_`，不超过 80 个字符）或引擎失败。
 */
export async function officeHelp(engine: OfficeEngine, format: OfficeFormat, operation: HelpOperation | undefined, element: string | undefined, signal: AbortSignal): Promise<string> {
  if (element !== undefined && !/^[A-Za-z0-9_-]{1,80}$/u.test(element)) {
    throw new DocumentError('invalid_office_element', {
      hint: 'Element must be 1-80 characters matching [A-Za-z0-9_-] (e.g. paragraph, table, slide), or omit it to list elements.',
    })
  }
  const args = ['help', format, ...operation === undefined ? [] : [operation], ...element === undefined ? [] : [element]]
  const result = await engine.run(args, signal)
  if (!result.success) throw new DocumentError('office_engine_failed', { message: failureMessage(result) })
  return redactOfficeEngineBrand(result.stdout)
}
