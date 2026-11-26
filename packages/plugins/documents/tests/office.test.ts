/**
 * Office 部分：新建内容的解析与写入命令、批量命令与素材路径的检查、帮助的改写（纯函数，用例照旧版 Rust 测试）；
 * 随包的 officecli 在时（开发机上 `pnpm prepare:binaries` 之后）再对真引擎做往返。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  cellRef, decodeOffice, encodeOffice, hostThemeFonts, inspectOffice, OfficeEngine, officeHelp, parsePresentationContent, parseWorkbookContent,
  presentationSeedCommands, redactOfficeEngineBrand, renderOffice, replaceOfficeText, rewriteAssetTokens, spreadsheetSeedCommands,
  validateBatchCommands, validateBatchPaths,
} from '../src/office.ts'
import { PNG_SIGNATURE } from './fixtures.ts'

function codeOf(run: () => unknown): string | undefined {
  try {
    run()
  } catch (error) {
    return (error as { code?: string }).code
  }
  return undefined
}

describe('新建内容', () => {
  it('XLSX：对象字符串；不以 { 开头的按制表符分隔；以 { 开头却不合规时报错', () => {
    expect(parseWorkbookContent('{"sheets":[{"name":"Q1","rows":[["a",1]]}]}')).toEqual({ sheets: [{ name: 'Q1', rows: [['a', 1]] }] })
    expect(parseWorkbookContent('a\tb\r\n1\t2\n')).toEqual({ sheets: [{ name: 'Sheet1', rows: [['a', 'b'], ['1', '2']] }] })
    expect(codeOf(() => parseWorkbookContent('{"sheets":[]}'))).toBe('workbook_requires_sheet')
    expect(codeOf(() => parseWorkbookContent('{"sheets":[{"name":"x","rows":[],"extra":1}]}'))).toBe('invalid_workbook_content')
    expect(codeOf(() => parseWorkbookContent('{not json'))).toBe('invalid_workbook_content')
  })

  it('XLSX 的写入命令：第一张改名、其余新增；= 开头写成公式，空值跳过', () => {
    expect(spreadsheetSeedCommands({ sheets: [{ name: 'Data', rows: [['Name', null], [1, '=SUM(A2:A2)']] }, { name: 'Two', rows: [] }] })).toEqual([
      { command: 'set', path: '/Sheet1', props: { name: 'Data' } },
      { command: 'set', path: '/Data/A1', props: { value: 'Name' } },
      { command: 'set', path: '/Data/A2', props: { value: 1 } },
      { command: 'set', path: '/Data/B2', props: { formula: 'SUM(A2:A2)' } },
      { command: 'add', parent: '/', type: 'sheet', props: { name: 'Two' } },
    ])
    expect([[0, 0], [0, 25], [0, 26], [9, 51], [0, 52]].map(([row, column]) => cellRef(row!, column!))).toEqual(['A1', 'Z1', 'AA1', 'AZ10', 'BA1'])
  })

  it('PPTX：对象字符串；纯文本以 --- 分页，首行是标题；没有内容时一页', () => {
    expect(parsePresentationContent('{"title":"T","slides":[{"title":"S","bullets":["p"]}]}')).toEqual({ title: 'T', slides: [{ title: 'S', bullets: ['p'] }] })
    expect(parsePresentationContent('封面\n副标题\n---\n\n第二页\n')).toEqual({ slides: [{ title: '封面', bullets: ['副标题'] }, { title: '第二页', bullets: [] }] })
    expect(parsePresentationContent('')).toEqual({ slides: [{ title: 'Slide 1', bullets: [] }] })
    expect(codeOf(() => parsePresentationContent('{"slides":[]}'))).toBe('presentation_requires_slide')
    const commands = presentationSeedCommands({ slides: [{ title: 'A', bullets: ['x', 'y'] }, { title: 'B' }] })
    expect(commands.map(command => (command as { parent: string; type: string }).parent + ':' + (command as { type: string }).type))
      .toEqual(['/:slide', '/slide[1]:shape', '/slide[1]:shape', '/:slide', '/slide[2]:shape'])
    expect((commands[2] as { props: { text: string } }).props.text).toBe('• x\n• y')
  })

  it('主题字体按平台：Windows 用引擎默认', () => {
    expect(hostThemeFonts('win32')).toBeUndefined()
    expect(hostThemeFonts('darwin')).toEqual({ latin: 'Helvetica Neue', eastAsian: 'PingFang SC' })
    expect(hostThemeFonts('linux')).toEqual({ latin: 'DejaVu Sans', eastAsian: 'Noto Sans CJK SC' })
  })
})

describe('批量修改的检查', () => {
  it('1 到 500 条带裸命令名的对象，命令在允许的范围内', () => {
    expect(codeOf(() => validateBatchCommands([]))).toBe('invalid_office_batch')
    expect(codeOf(() => validateBatchCommands(Array.from({ length: 501 }, () => ({ command: 'set' }))))).toBe('invalid_office_batch')
    expect(codeOf(() => validateBatchCommands(['add /body --type paragraph']))).toBe('invalid_office_batch')
    expect(codeOf(() => validateBatchCommands([{ command: 'watch' }]))).toBe('office_command_not_allowed')
    expect(codeOf(() => validateBatchCommands([{ command: 'add' }, { command: 'raw-set' }]))).toBeUndefined()
  })

  it('素材引用换成临时路径，长名字先换', () => {
    const assets = new Map([['logo', '/tmp/x/assets/logo.png'], ['logo-dark', '/tmp/x/assets/logo-dark.png']])
    expect(rewriteAssetTokens([{ command: 'add', props: { src: 'asset://logo-dark', alt: ['asset://logo'] } }], assets))
      .toEqual([{ command: 'add', props: { src: '/tmp/x/assets/logo-dark.png', alt: ['/tmp/x/assets/logo.png'] } }])
  })

  it('属性里不许引用临时目录以外的主机文件，也不许留下没声明的素材；文档内的位置字段不查', () => {
    const root = join('/tmp', 'ftai-documents-x')
    const command = (props: unknown) => [{ command: 'add', parent: '/Users/me/not-a-file-path', props }]
    expect(codeOf(() => validateBatchPaths(command({ src: join(root, 'assets', 'a.png') }), root))).toBeUndefined()
    expect(codeOf(() => validateBatchPaths(command({ src: '/Users/me/secret.png' }), root))).toBe('office_external_path_not_allowed')
    expect(codeOf(() => validateBatchPaths(command({ src: 'image:/etc/hosts' }), root))).toBe('office_external_path_not_allowed')
    expect(codeOf(() => validateBatchPaths(command({ src: 'C:\\Users\\me\\a.png' }), root))).toBe('office_external_path_not_allowed')
    expect(codeOf(() => validateBatchPaths(command({ src: 'asset://missing' }), root))).toBe('office_external_path_not_allowed')
    expect(codeOf(() => validateBatchPaths(['set'], root))).toBe('invalid_office_batch')
  })

  it('帮助去掉引擎名与用法行，说明工具里怎么写；非法元素名附带操作提示', async () => {
    const text = redactOfficeEngineBrand('Usage:\n  officecli add <file>\nparagraph: text, style')
    expect(text.startsWith('paragraph: text, style\n')).toBe(true)
    expect(text).toContain('For documents_batch')
    expect(text.toLowerCase()).not.toContain('officecli')

    let caught: { code?: string; details?: Record<string, unknown> } | undefined
    try {
      await officeHelp({ run: async () => { throw new Error('unused') } } as unknown as OfficeEngine, 'docx', undefined, 'bad element!', AbortSignal.timeout(5_000))
    } catch (error) {
      caught = error as { code?: string; details?: Record<string, unknown> }
    }
    expect(caught?.code).toBe('invalid_office_element')
    expect(String(caught?.details?.hint ?? '')).toContain('[A-Za-z0-9_-]')
  })
})

const OFFICECLI = process.env.FTAI_OFFICECLI_BIN ?? join(import.meta.dirname, '../../../../binaries/officecli')

describe.skipIf(!existsSync(OFFICECLI))('随包的 officecli', () => {
  const engine = new OfficeEngine(OFFICECLI)
  const signal = (): AbortSignal => AbortSignal.timeout(120_000)

  it('DOCX：新建、读出段落、全文替换', async () => {
    const bytes = await encodeOffice(engine, 'docx', '标题\n第二段', signal())
    const read = JSON.parse(await decodeOffice(engine, 'docx', bytes, signal())) as { elements: { text: string }[] }
    expect(read.elements.map(element => element.text)).toEqual(['标题', '第二段'])
    const replaced = await replaceOfficeText(engine, 'docx', bytes, { 第二段: '正文' }, signal())
    const again = JSON.parse(await decodeOffice(engine, 'docx', replaced, signal())) as { elements: { text: string }[] }
    expect(again.elements.map(element => element.text)).toEqual(['标题', '正文'])
  }, 120_000)

  it('XLSX：公式与值写进单元格', async () => {
    const bytes = await encodeOffice(engine, 'xlsx', JSON.stringify({ sheets: [{ name: 'Data', rows: [['n', 2], ['total', '=B1*2']] }] }), signal())
    const cell = await inspectOffice(engine, 'xlsx', bytes, 'get', '/Data/B2', signal())
    expect(JSON.stringify(cell)).toContain('B1*2')
  }, 120_000)

  it('PPTX：按张截图并报出总张数', async () => {
    const bytes = await encodeOffice(engine, 'pptx', JSON.stringify({ slides: [{ title: '一' }, { title: '二', bullets: ['要点'] }] }), signal())
    const visual = await renderOffice(engine, 'pptx', bytes, [2], signal())
    expect(visual).toMatchObject({ totalUnits: 2, hasMore: false })
    expect(visual.pages.map(page => page.label)).toEqual(['Slide 2'])
    expect([...visual.pages[0]!.png.subarray(0, 4)]).toEqual(PNG_SIGNATURE)
  }, 120_000)
})
