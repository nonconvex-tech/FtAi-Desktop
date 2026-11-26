// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { createMarkdown } from '@/composables/react/markdown'
import { createMessages } from '@/i18n/react'
import { excelNumber, readTable, tableFileName, tableHeading, tableSheet, tableToCsv, tableToHtml, tableToMarkdown, tableToXlsx, type TableData } from '@/lib/table-export'

/** 按真实的渲染规则出 HTML，再挂进文档：读表格走的就是界面上的 DOM。 */
async function rendered(source: string) {
  const messages = createMessages('zh-CN'), nodes = await createMarkdown(messages.t).render(source, { readImage: vi.fn(async () => undefined) })
  messages.dispose()
  const root = document.createElement('div')
  root.innerHTML = nodes.map(node => node.type === 'stock-card' ? '' : node.html).join('')
  return root
}

it('读出看得到的文字：整格加粗才算加粗，对齐取自表格，链接只留文字，批注编号不算，短行补空', async () => {
  const root = await rendered('**表格二：齐备度**\n\n| 组件 | 版本 | 判定 |\n|:--|:-:|--:|\n| **algo_b** 🎯 | v3.0.14 | ✅ **已齐备**（说明） |\n| [ufes](https://example.test) | **v3** |\n')
  const marker = document.createElement('span'); marker.setAttribute('data-chat-annotation-marker', 'a'); marker.textContent = '1'
  root.querySelector('tbody td')!.append(marker)
  const table = readTable(root.querySelector('table')!)
  expect(table).toEqual([
    [{ text: '组件', bold: false, align: 'left' }, { text: '版本', bold: false, align: 'center' }, { text: '判定', bold: false, align: 'right' }],
    [{ text: 'algo_b 🎯', bold: false, align: 'left' }, { text: 'v3.0.14', bold: false, align: 'center' }, { text: '✅ 已齐备（说明）', bold: false, align: 'right' }],
    [{ text: 'ufes', bold: false, align: 'left' }, { text: 'v3', bold: true, align: 'center' }, { text: '', bold: false, align: 'right' }],
  ])
  expect(tableHeading(root.querySelector('[data-table-block]')!)).toBe('表格二：齐备度')
})

it('标题只认紧邻上方的标题或整段加粗的段落', async () => {
  expect(tableHeading((await rendered('## 汇总\n\n| A |\n| - |\n| 1 |')).querySelector('[data-table-block]')!)).toBe('汇总')
  expect(tableHeading((await rendered('部分**加粗**\n\n| A |\n| - |\n| 1 |')).querySelector('[data-table-block]')!)).toBe('')
  expect(tableHeading((await rendered('| A |\n| - |\n| 1 |')).querySelector('[data-table-block]')!)).toBe('')
})

const cell = (text: string, patch: Partial<TableData[number][number]> = {}) => ({ text, bold: false, ...patch })

it('CSV 带 BOM 与 CRLF，按 RFC 4180 转义；公式开头加前缀，纯数字不加', () => {
  const csv = tableToCsv([[cell('名称'), cell('说明')], [cell('=SUM(A1)'), cell('a,"b"')], [cell('-3.21%'), cell('@user')], [cell('+1,234.5'), cell('- 列表')]])
  expect(csv).toBe('﻿名称,说明\r\n\'=SUM(A1),"a,""b"""\r\n-3.21%,\'@user\r\n"+1,234.5",\'- 列表\r\n')
})

it('复制用的 Markdown 与 HTML 保留对齐，转义竖线与 HTML 字符', () => {
  const table = [[cell('A', { align: 'center' as const }), cell('B')], [cell('x|y', { bold: true, align: 'center' as const }), cell('<b>')]]
  expect(tableToMarkdown(table)).toBe('| A | B |\n| :---: | --- |\n| x\\|y | <b> |')
  expect(tableToHtml(table)).toBe('<table><thead><tr><th style="text-align:center">A</th><th>B</th></tr></thead><tbody><tr><td style="text-align:center"><b>x|y</b></td><td>&lt;b&gt;</td></tr></tbody></table>')
})

it('Excel 数值：纯数字、千分位、百分比写成数值并沿用原样的格式；代码、超长数字、带单位的保持文本', () => {
  expect(excelNumber('42')).toEqual({ value: 42, format: '0' })
  expect(excelNumber('-1,234.50')).toEqual({ value: -1234.5, format: '#,##0.00' })
  expect(excelNumber('1.1%')).toEqual({ value: 0.011, format: '0.0%' })
  expect(excelNumber('+12.5%')).toEqual({ value: 0.125, format: '+0.0%;-0.0%;0.0%' })
  expect(excelNumber('0.5')).toEqual({ value: 0.5, format: '0.0' })
  for (const text of ['000001', '1234567890123456', '12.3亿', '$100', '2026-11-09', 'v3', '1,23', '']) expect(excelNumber(text)).toBeNull()
})

it('Excel 表头加粗加底色，整格加粗保留，列宽按中文双宽估算并限制在 8～50', () => {
  const { data, columns } = tableSheet([[cell('名称'), cell('Value', { align: 'right' as const })], [cell('很长'.repeat(30), { bold: true }), cell('1,000', { align: 'right' as const })]])
  expect(data[0]?.[0]).toMatchObject({ value: '名称', type: String, fontWeight: 'bold', backgroundColor: '#F2F2F2', borderStyle: 'thin', wrap: true })
  expect(data[1]?.[0]).toMatchObject({ type: String, fontWeight: 'bold' })
  expect(data[1]?.[1]).toMatchObject({ value: 1000, type: Number, format: '#,##0', align: 'right' })
  expect(columns).toEqual([{ width: 50 }, { width: 8 }])
})

it('Excel 文件是 zip 包', async () => {
  const bytes = await tableToXlsx([[cell('A')], [cell('1')]])
  expect([...bytes.subarray(0, 2)]).toEqual([0x50, 0x4b])
})

it('文件名取第一个清理后不为空的标题，去掉非法字符与首尾的点，最长 60 个字符', () => {
  const now = new Date(2026, 10, 9, 8, 5, 3)
  expect(tableFileName(['表格二：19 个组件 / 齐备度?', '会话'], 'csv', now)).toBe('表格二：19 个组件 齐备度_2026-11-09_08-05-03.csv')
  expect(tableFileName(['  ..  ', '<会话>.'], 'xlsx', now)).toBe('会话_2026-11-09_08-05-03.xlsx')
  expect(tableFileName(['长'.repeat(80)], 'csv', now)).toBe(`${'长'.repeat(60)}_2026-11-09_08-05-03.csv`)
})

it('表格卡片不改变正文的文字，表格前后的引用与批注偏移不变', async () => {
  const messages = createMessages('zh-CN'), parser = createMarkdown(messages.t), source = '前文\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n后文'
  const text = async (tableActions: boolean) => {
    const root = document.createElement('div')
    root.innerHTML = (await parser.render(source, { tableActions, readImage: vi.fn(async () => undefined) })).map(node => node.type === 'stock-card' ? '' : node.html).join('')
    return root.textContent
  }
  expect(await text(true)).toBe(await text(false))
  messages.dispose()
})
