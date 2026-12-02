/**
 * Office 部分：新建内容的解析与写入命令、批量命令与素材路径的检查（纯函数，用例照旧版 Rust 测试）。
 */
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  cellRef, parsePresentationContent, parseWorkbookContent, presentationSeedCommands, rewriteAssetTokens, spreadsheetSeedCommands,
  validateBatchCommands, validateBatchPaths,
} from '../src/office.ts'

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

})
