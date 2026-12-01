import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { formatCommentsForChatDispatch } from '../src/client/comment-dispatch.ts'
import { ArtifactCommentStore } from '../src/core/comments.ts'
import { ArtifactTypeRegistry } from '../src/core/registry.ts'
import { ArtifactStore } from '../src/core/store.ts'
import { buildDocumentDocx } from '../src/types/document/docx-export.ts'
import { documentTypeDefinition } from '../src/types/document/index.ts'
import { buildCombinedDocumentMarkdown } from '../src/types/document/markdown-export.ts'
import {
  countDocumentWords,
  extractHeadingsFromMarkdown,
  parseDocJson,
  resolveOrderedSections,
} from '../src/types/document/schema.ts'
import { patchDocumentBlockMarkdown } from '../src/types/document/text-patch.ts'

const tempDirs: string[] = []

function createFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ftai-doc-artifact-'))
  tempDirs.push(dir)
  const registry = new ArtifactTypeRegistry()
  registry.register(documentTypeDefinition)
  const store = new ArtifactStore(dir, registry)
  const comments = new ArtifactCommentStore(store)
  return { dir, registry, store, comments }
}

// 1x1 PNG 像素（最小合法 PNG，用于验证图片与图表快照嵌入）
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU9sAAAAASUVORK5CYII='

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Document Artifact', () => {
  it('解析 doc.json、提取大纲标题并准确统计中英文混排字数', () => {
    const parsed = parseDocJson(
      JSON.stringify({
        title: '2026 Q4 云业务经营分析报告',
        subtitle: '财务复盘与规划',
        author: '战略部',
        date: '2026-12-01',
        theme: 'business',
        paper: 'a4',
        cover: true,
        order: ['summary', 'financials'],
      }),
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.doc.theme).toBe('business')
    expect(parsed.doc.cover).toBe(true)
    expect(parsed.doc.toc).toBe(true)

    const md = [
      '## 核心结论',
      '',
      '全年营收达到 7.17 亿元（+38.2% YoY），Q4 单季收入 2.45 亿元。',
      '',
      '```echarts',
      '{ "title": { "text": "# Not a heading" } }',
      '```',
      '',
      '### 关键驱动因素',
      '- AI 产品线持续放量',
    ].join('\n')

    const headings = extractHeadingsFromMarkdown('summary', md)
    expect(headings.map((h) => ({ level: h.level, text: h.text }))).toEqual([
      { level: 2, text: '核心结论' },
      { level: 3, text: '关键驱动因素' },
    ])
    expect(countDocumentWords(md)).toBeGreaterThan(20)
  })

  it('写入校验允许正常外链文字、拦截公网图片外链与缺失 blob，并提示非法 ECharts JSON', async () => {
    const { store } = createFixture()
    const meta = await store.create('document', '研报草稿', 'ses_doc_1')

    // 公网图片外链必须被拒绝
    await expect(
      store.writePatch({
        id: meta.id,
        baseVersion: 1,
        files: {
          'project/doc.json': JSON.stringify({ title: '研报', order: ['s1'] }),
          'project/sections/s1.md': '## 概览\n\n![chart](https://example.com/chart.png)\n',
        },
      }),
    ).rejects.toMatchObject({ code: 'validation_failed' })

    // 正常 Markdown 超链接允许通过；非法 ECharts JSON 仅给 warning 不阻塞落盘
    const res = await store.writePatch({
      id: meta.id,
      baseVersion: 1,
      files: {
        'project/doc.json': JSON.stringify({ title: '研报', order: ['s1'] }),
        'project/sections/s1.md': [
          '## 概览',
          '',
          '参考 [官网公告](https://example.com/news)。',
          '',
          '```echarts',
          '{ bad json',
          '```',
        ].join('\n'),
      },
    })
    expect(res.meta.version).toBe(2)
    expect(res.warnings.some((w) => w.code === 'invalid_echarts_json')).toBe(true)
  })

  it('块级就地编辑按行范围精准替换且校验原文防并发覆盖', () => {
    const original = [
      '## 核心结论',
      '',
      '全年营收达到 7.17 亿元。',
      '',
      '```echarts',
      '{"series": []}',
      '```',
      '',
    ].join('\n')

    const patched = patchDocumentBlockMarkdown(
      original,
      2,
      3,
      '全年营收达到 **7.25 亿元**。',
      '全年营收达到 7.17 亿元。',
    )
    expect(patched).toContain('全年营收达到 **7.25 亿元**。')
    expect(patched).toContain('```echarts\n{"series": []}\n```')

    // 原文不匹配时拒绝覆盖
    expect(() =>
      patchDocumentBlockMarkdown(original, 2, 3, '新内容', '已过期的旧句子'),
    ).toThrow(/changed before your edit/i)
  })

  it('支持 text-quote 划词批注、section 批注及派发给 AI 的结构化文案', async () => {
    const { store, comments } = createFixture()
    const meta = await store.create('document', 'Q4 复盘报告', 'ses_doc_2')
    await store.writePatch({
      id: meta.id,
      baseVersion: 1,
      files: {
        'project/doc.json': JSON.stringify({ title: 'Q4 复盘报告', order: ['summary'] }),
        'project/sections/summary.md': '## 核心结论\n\n全年毛利率为 41.5%，创近三年新高。\n',
      },
    })

    const draft = await comments.create(meta.id, {
      anchor: {
        kind: 'text-quote',
        sectionId: 'summary',
        exact: '毛利率为 41.5%',
        prefix: '全年',
        suffix: '，创近三年新高',
        blockIndex: 1,
      },
      body: '请补充同比去年提升幅度',
      status: 'draft',
    })
    // 草稿不暴露给模型
    expect(comments.list(meta.id, { includeDrafts: false })).toEqual([])

    const submitted = await comments.submitDrafts(meta.id, [draft.id])
    expect(submitted).toHaveLength(1)
    expect(submitted[0]!.status).toBe('open')

    const { files } = store.readAllProjectFiles(meta.id)
    const sections = resolveOrderedSections(
      { v: 1, title: 'Q4 复盘报告', theme: 'research', paper: 'a4', toc: true, cover: false, pageNumbers: true, order: ['summary'] },
      files,
    )
    const dispatchText = formatCommentsForChatDispatch({
      artifactId: meta.id,
      artifactTitle: 'Q4 复盘报告',
      artifactType: 'document',
      sections,
      threads: submitted,
      isZh: true,
    })
    expect(dispatchText).toContain('文档《Q4 复盘报告》')
    expect(dispatchText).toContain('划词「毛利率为 41.5%」')
    expect(dispatchText).toContain('section=summary kind=text-quote')
    expect(dispatchText).toContain('artifact_comment_reply')
  })

  it('确定性导出合并 Markdown 与规范 Word (.docx) 文件（含表格、KPI、Callout、图片与图表快照）', async () => {
    const { store } = createFixture()
    const meta = await store.create('document', '云业务年度报告', 'ses_doc_3')
    const blob = await store.uploadAsset(meta.id, 'logo.png', Buffer.from(TINY_PNG_BASE64, 'base64'))

    await store.writePatch({
      id: meta.id,
      baseVersion: 1,
      files: {
        'project/doc.json': JSON.stringify({
          title: '云业务年度报告',
          subtitle: '2026 年度复盘',
          author: '投研团队',
          date: '2026-12-01',
          theme: 'research',
          paper: 'a4',
          toc: true,
          cover: true,
          pageNumbers: true,
          order: ['summary', 'details'],
        }),
        'project/sections/summary.md': [
          '## 执行摘要',
          '',
          ':::kpi',
          '全年营收 | 7.17 亿元 | +38.2% YoY',
          '毛利率 | 41.5% | +2.1pp',
          ':::',
          '',
          ':::callout[tip] 核心判断',
          '企业级 AI 订阅已成为增长主引擎。',
          ':::',
          '',
          `![示意图](${blob.uri})`,
        ].join('\n'),
        'project/sections/details.md': [
          '## 季度拆解',
          '',
          '| 季度 | 收入（亿） | 环比 |',
          '|---|---:|---:|',
          '| Q1 | 1.20 | +12.0% |',
          '| Q4 | 2.45 | +26.3% |',
          '',
          '```echarts',
          '{"xAxis":{"type":"category","data":["Q1","Q4"]},"yAxis":{"type":"value"},"series":[{"type":"bar","data":[1.2,2.45]}]}',
          '```',
          '',
          '<!-- pagebreak -->',
          '',
          '### 行动计划',
          '1. 扩展行业大客户',
          '2. 深化渠道生态',
        ].join('\n'),
      },
    })

    const mdExport = buildCombinedDocumentMarkdown(store, meta.id)
    expect(mdExport.title).toBe('云业务年度报告')
    expect(mdExport.markdown).toContain('# 云业务年度报告')
    expect(mdExport.markdown).toContain('## 执行摘要')
    expect(mdExport.markdown).toContain('## 季度拆解')

    const docxExport = await buildDocumentDocx(store, meta.id, {
      'details:0': {
        dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`,
        width: 640,
        height: 360,
      },
    })
    expect(docxExport.title).toBe('云业务年度报告')
    const buf = Buffer.from(docxExport.base64, 'base64')
    // 合法 OOXML 必须是 PK Zip 包并包含 word/document.xml 与 word/media/
    expect(buf[0]).toBe(0x50)
    expect(buf[1]).toBe(0x4b)
    expect(buf.toString('latin1')).toContain('word/document.xml')
    expect(buf.toString('latin1')).toContain('word/media/')
  })
})
