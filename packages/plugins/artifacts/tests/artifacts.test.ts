import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { formatCommentsForChatDispatch } from '../src/client/comment-dispatch.ts'
import { ArtifactCommentStore } from '../src/core/comments.ts'
import { ArtifactTypeRegistry } from '../src/core/registry.ts'
import { ArtifactError } from '../src/core/security.ts'
import { ArtifactStore } from '../src/core/store.ts'
import { buildStandaloneSlidesHtml } from '../src/types/slides/html-export.ts'
import { slidesTypeDefinition } from '../src/types/slides/index.ts'
import { extractSpeakerNotes, parseDeckJson } from '../src/types/slides/schema.ts'
import { patchSlideSpeakerNotesHtml, patchSlideStaticTextHtml } from '../src/types/slides/text-patch.ts'
import type { ArtifactEvent } from '../src/types.ts'

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

const tempDirs: string[] = []

function createStore(): { store: ArtifactStore; registry: ArtifactTypeRegistry; rootDir: string } {
  const rootDir = mkdtempSync(join(tmpdir(), 'ftai-artifacts-test-'))
  tempDirs.push(rootDir)
  const registry = new ArtifactTypeRegistry()
  registry.register(slidesTypeDefinition)
  const store = new ArtifactStore(rootDir, registry)
  return { store, registry, rootDir }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('@ftai/plugin-artifacts core & slides', () => {
  it('按需读取 Slides SKILL.md 与 reference 文档并拦截路径穿越', () => {
    const { registry } = createStore()
    const skill = registry.describe('slides')
    expect(skill.type).toBe('slides')
    expect(skill.content).toContain('# Slides Artifact Guide')
    expect(skill.references).toEqual(['charts-and-media.md', 'craft.md'])

    const craft = registry.describe('slides', 'craft.md')
    expect(craft.content).toContain('1920×1080')

    expect(() => registry.describe('slides', '../SKILL.md')).toThrow(ArtifactError)
    expect(() => registry.describe('slides', 'missing.md')).toThrow(ArtifactError)
  })

  it('支持创建、增量写入、OCC 乐观锁冲突检测、重命名与会话清理', async () => {
    const { store } = createStore()
    const created = await store.create('slides', 'Q4 经营复盘', 'ses_01')
    expect(created.version).toBe(1)
    expect(created.sessionId).toBe('ses_01')

    const write1 = await store.writePatch({
      id: created.id,
      baseVersion: 1,
      files: {
        'project/deck.json': JSON.stringify({
          v: 1,
          title: 'Q4 经营复盘',
          aspect: '16:9',
          order: ['cover', 'summary'],
          cover: 'cover',
          sections: [{ id: 's1', title: '总览', start: 'cover' }],
        }),
        'project/deck.css': ':root { --bg: #f7f6f2; }',
        'project/slides/cover.html':
          '<section id="cover"><h1>Q4 复盘</h1><aside>开场致谢</aside></section>',
      },
    })
    expect(write1.meta.version).toBe(2)
    // summary 尚未写入，应给出 warning 但不阻止落盘
    expect(write1.warnings.some((w) => w.code === 'missing_ordered_slide')).toBe(true)

    // 传入过期 baseVersion=1 必须拒绝并返回 version_conflict + changed_paths
    await expect(
      store.writePatch({
        id: created.id,
        baseVersion: 1,
        files: {
          'project/slides/summary.html': '<section id="summary"><h2>Summary</h2></section>',
        },
      }),
    ).rejects.toMatchObject({
      code: 'version_conflict',
      details: {
        current_version: 2,
        changed_paths: ['project/deck.css', 'project/deck.json', 'project/slides/cover.html'],
      },
    })

    // 使用最新 version=2 补写第二页，warning 清零
    const write2 = await store.writePatch({
      id: created.id,
      baseVersion: 2,
      files: {
        'project/slides/summary.html':
          '<section id="summary"><h2>Highlights</h2><script src="/_vendor/echarts.min.js"></script><script>const x = 1;</script></section>',
      },
    })
    expect(write2.meta.version).toBe(3)
    expect(write2.warnings).toEqual([])

    // 重命名与按会话查询
    const renamed = await store.rename(created.id, 'Q4 最终版')
    expect(renamed.title).toBe('Q4 最终版')
    const listed = store.listBySession('ses_01')
    expect(listed).toHaveLength(1)
    expect(listed[0]?.slideCount).toBe(2)
    expect(listed[0]?.title).toBe('Q4 最终版')

    // 读取单页与演讲者备注提取
    const readRes = store.readFiles(created.id, ['project/slides/cover.html', 'project/missing.html'])
    expect(readRes.missing).toEqual(['project/missing.html'])
    expect(extractSpeakerNotes(readRes.files['project/slides/cover.html']!)).toBe('开场致谢')

    // 按会话删除联动
    const deletedCount = await store.deleteBySession('ses_01')
    expect(deletedCount).toBe(1)
    expect(store.listBySession('ses_01')).toEqual([])
  })

  it('拦截路径穿越、伪装扩展名资产、外链 URL、不存在的 blob 与非法根结构', async () => {
    const { store } = createStore()
    const created = await store.create('slides', 'Security Check')

    // 非法路径穿越
    await expect(
      store.writePatch({
        id: created.id,
        baseVersion: 1,
        files: { '../meta.json': '{}' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_path' })

    // 伪装 PNG 魔数拦截
    await expect(
      store.uploadAsset(created.id, 'fake.png', new Uint8Array([0x00, 0x01, 0x02, 0x03])),
    ).rejects.toMatchObject({ code: 'invalid_asset_magic' })

    // 正常 PNG 上传与 SHA-256 去重
    const asset1 = await store.uploadAsset(created.id, 'chart.png', PNG_BYTES)
    const asset2 = await store.uploadAsset(created.id, 'chart-copy.png', PNG_BYTES)
    expect(asset1.uri).toBe(asset2.uri)
    expect(asset1.uri).toMatch(/^\/_blob\/[a-f0-9]{64}\.png$/)

    // 外链图片拦截
    await expect(
      store.writePatch({
        id: created.id,
        baseVersion: 1,
        files: {
          'project/slides/bad.html':
            '<section id="bad"><img src="https://example.com/a.png" alt="x" /></section>',
        },
      }),
    ).rejects.toMatchObject({ code: 'validation_failed' })

    // 不存在的 blob 引用拦截
    await expect(
      store.writePatch({
        id: created.id,
        baseVersion: 1,
        files: {
          'project/slides/bad.html': `<section id="bad"><img src="/_blob/${'b'.repeat(64)}.png" alt="x" /></section>`,
        },
      }),
    ).rejects.toMatchObject({ code: 'validation_failed' })

    // 根 section id 与文件名不匹配拦截
    await expect(
      store.writePatch({
        id: created.id,
        baseVersion: 1,
        files: {
          'project/slides/cover.html': '<section id="wrong"><h1>Hi</h1></section>',
        },
      }),
    ).rejects.toMatchObject({ code: 'validation_failed' })

    // 合法引用已上传的 blob 放行，并能导出为包含 Base64 的单文件离线 HTML
    const ok = await store.writePatch({
      id: created.id,
      baseVersion: 1,
      files: {
        'project/deck.json': JSON.stringify({ v: 1, title: 'Offline Export', aspect: '4:3', order: ['cover'] }),
        'project/deck.css': 'section { background: #14181f; color: #f4f6fa; }',
        'project/slides/cover.html': `<section id="cover"><h1>Deck</h1><img src="${asset1.uri}" alt="img" /></section>`,
      },
    })
    expect(ok.meta.version).toBe(2)

    const exported = buildStandaloneSlidesHtml(store, created.id)
    expect(exported.title).toBe('Offline Export')
    expect(exported.html).toContain('width: 1440px')
    expect(exported.html).toContain('data:image/png;base64,')
    expect(exported.html).not.toContain(asset1.uri)
  })

  it('校验 deck.json 的 aspect、重复 ID 与非法字段', () => {
    const badAspect = parseDeckJson(JSON.stringify({ v: 1, aspect: '21:9', order: ['a'] }))
    expect(badAspect.ok).toBe(false)

    const dupOrder = parseDeckJson(JSON.stringify({ v: 1, order: ['a', 'a'] }))
    expect(dupOrder.ok).toBe(false)

    const valid = parseDeckJson(JSON.stringify({ v: 1, title: 'Valid', aspect: '16:9', order: ['cover'] }))
    expect(valid.ok).toBe(true)
  })

  it('通用批注存储：草稿暂存、批量/单条提交、隐藏未发草稿、AI 解决与 Reopen 闭环', async () => {
    const { store, rootDir } = createStore()
    const comments = new ArtifactCommentStore(store)
    const created = await store.create('slides', 'Q4 复盘', 'ses_c1')
    const events: ArtifactEvent[] = []
    store.subscribe((ev) => events.push(ev))

    // 创建 3 条批注（点选草稿、选区草稿、整页立即发送）
    const c1 = await comments.create(created.id, {
      anchor: {
        kind: 'point',
        slideId: 'cover',
        x: 420,
        y: 260,
        element: { tag: 'h1', selector: 'h1.title', excerpt: 'Q4 复盘', outerHtmlSnippet: '<h1 class="title">Q4 复盘</h1>' },
      },
      body: '标题更简洁一点',
      status: 'draft',
    })
    const c2 = await comments.create(created.id, {
      anchor: {
        kind: 'area',
        slideId: 'revenue',
        x: 100,
        y: 200,
        w: 800,
        h: 450,
        elements: [{ tag: 'canvas', selector: '#chart' }],
      },
      body: '把柱状图改成折线图',
      status: 'draft',
    })
    const c3 = await comments.create(created.id, {
      anchor: { kind: 'slide', slideId: 'plan' },
      body: '补充风险应对列',
      status: 'open',
    })

    expect([c1.number, c2.number, c3.number]).toEqual([1, 2, 3])
    expect(existsSync(join(rootDir, created.id, 'comments.json'))).toBe(true)
    // 批注文件不污染 project/ 列表
    expect(store.listFiles(created.id).files).toEqual([])

    // 模型侧视图（includeDrafts: false）严禁暴露未发草稿
    const modelOpen = comments.list(created.id, { status: 'open', includeDrafts: false })
    expect(modelOpen.map((c) => c.id)).toEqual([c3.id])
    const modelAll = comments.list(created.id, { status: 'all', includeDrafts: false })
    expect(modelAll.map((c) => c.id)).toEqual([c3.id])

    // AI 不能直接回复未提交的草稿
    await expect(
      comments.addReply(created.id, c1.id, { author: 'assistant', body: '已改', resolve: true }),
    ).rejects.toMatchObject({ code: 'comment_not_submitted' })

    // 编辑草稿正文，再一键批量提交草稿
    const edited = await comments.updateDraft(created.id, c1.id, '标题缩短到 10 字以内')
    expect(edited.messages[0]?.body).toBe('标题缩短到 10 字以内')
    const submitted = await comments.submitDrafts(created.id)
    expect(submitted.map((c) => c.number)).toEqual([1, 2])
    expect(submitted.every((c) => c.status === 'open')).toBe(true)

    // AI 追问（resolve: false）保持 open；AI 修改后回复（resolve: true）置为 resolved 并记录版本号
    const ask = await comments.addReply(created.id, c1.id, {
      author: 'assistant',
      body: '是否保留“2026”年份前缀？',
      resolve: false,
    })
    expect(ask.thread.status).toBe('open')

    await store.writePatch({
      id: created.id,
      baseVersion: 1,
      files: { 'project/slides/cover.html': '<section id="cover"><h1>2026 Q4 复盘</h1></section>' },
    })
    const resolved = await comments.addReply(created.id, c1.id, {
      author: 'assistant',
      body: '已将封面标题精简为“2026 Q4 复盘”。',
      resolve: true,
    })
    expect(resolved.thread.status).toBe('resolved')
    expect(resolved.thread.messages.at(-1)?.resolvedAtVersion).toBe(2)

    // 用户在已解决线程追问自动 Reopen 为 open
    const reopened = await comments.addReply(created.id, c1.id, {
      author: 'user',
      body: '字号再放大一号',
    })
    expect(reopened.thread.status).toBe('open')

    // 派发格式化同时含人类可读摘要与结构化定位信息
    const dispatchMsg = formatCommentsForChatDispatch({
      artifactId: created.id,
      artifactTitle: 'Q4 复盘',
      slides: [
        { id: 'cover', exists: true, notes: '' },
        { id: 'revenue', exists: true, notes: '' },
      ],
      threads: [reopened.thread, c2],
      isZh: true,
    })
    expect(dispatchMsg).toContain(`artifact_id=${created.id}`)
    expect(dispatchMsg).toContain(`comment_id=${c1.id}`)
    expect(dispatchMsg).toContain('第 1 页 (cover)')
    expect(dispatchMsg).toContain('artifact_comment_reply')

    // 删除单条批注并确认事件流已收到更新通知
    expect(await comments.delete(created.id, c3.id)).toBe(true)
    expect(events.some((ev) => ev.kind === 'artifact/comments-changed' && ev.artifactId === created.id)).toBe(true)
  })

  it('静态文本精准回写、演讲者备注编辑与 OCC 并发冲突联动', async () => {
    const { store } = createStore()
    const created = await store.create('slides', 'Inline Edit Deck')
    const initialSlide = [
      '<section id="cover">',
      '  <style>.hero > h1 { color: #111; }</style>',
      '  <!-- 顶部标题块 -->',
      '  <div class="hero">',
      '    <h1>旧标题 &amp; 副题</h1>',
      '    <p>第一段说明文字</p>',
      '    <p>包含 <strong>加粗</strong> 的富文本</p>',
      '    <svg viewBox="0 0 10 10"><text>SVG文字</text></svg>',
      '  </div>',
      '  <script>if (1 < 2) { const fake = "<div>ignore</div>"; }</script>',
      '  <aside>原始演讲者备注</aside>',
      '</section>',
    ].join('\n')

    const w1 = await store.writePatch({
      id: created.id,
      baseVersion: 1,
      files: {
        'project/deck.json': JSON.stringify({ v: 1, title: 'Inline Edit Deck', aspect: '16:9', order: ['cover'] }),
        'project/slides/cover.html': initialSlide,
      },
    })
    expect(w1.meta.version).toBe(2)

    // 路径 "1/0" 指向 <div class="hero">（索引 1，因为索引 0 是 <style>）下的 <h1>（索引 0）
    const patchedH1 = patchSlideStaticTextHtml(initialSlide, '1/0', '新标题 <A&B>', '旧标题 & 副题')
    expect(patchedH1).toContain('<h1>新标题 &lt;A&amp;B&gt;</h1>')
    // 其余样式、脚本、注释、备注必须逐字节保留
    expect(patchedH1).toContain('<style>.hero > h1 { color: #111; }</style>')
    expect(patchedH1).toContain('if (1 < 2) { const fake = "<div>ignore</div>"; }')
    expect(patchedH1).toContain('<aside>原始演讲者备注</aside>')

    // 原文不匹配必须拒绝，避免误写错位
    expect(() => patchSlideStaticTextHtml(initialSlide, '1/0', '覆盖', '错误的原文')).toThrow(ArtifactError)

    // 含子元素的富文本节点（1/2）与 SVG 子树（1/3/0）必须拒绝
    expect(() => patchSlideStaticTextHtml(initialSlide, '1/2', '破坏富文本')).toThrow(ArtifactError)
    expect(() => patchSlideStaticTextHtml(initialSlide, '1/3/0', '改SVG')).toThrow(ArtifactError)

    // 模拟用户保存静态文本写入，递增版本到 3
    const userEdit = await store.writePatch({
      id: created.id,
      baseVersion: 2,
      files: { 'project/slides/cover.html': patchedH1 },
    })
    expect(userEdit.meta.version).toBe(3)

    // 模型若仍持有旧 version=2 尝试写入，必须触发 OCC version_conflict 保护用户编辑不被静默覆盖
    await expect(
      store.writePatch({
        id: created.id,
        baseVersion: 2,
        files: { 'project/slides/cover.html': '<section id="cover"><h1>AI Stale Write</h1></section>' },
      }),
    ).rejects.toMatchObject({
      code: 'version_conflict',
      details: { current_version: 3, changed_paths: ['project/slides/cover.html'] },
    })

    // 演讲者备注回写：更新 -> 清空 -> 重新插入
    const updatedNotes = patchSlideSpeakerNotesHtml(patchedH1, '第一句\n第二句 <重点>')
    expect(extractSpeakerNotes(updatedNotes)).toBe('第一句\n第二句 <重点>')
    const clearedNotes = patchSlideSpeakerNotesHtml(updatedNotes, '   ')
    expect(clearedNotes).not.toContain('<aside>')
    const reinsertedNotes = patchSlideSpeakerNotesHtml(clearedNotes, '重新补充备注')
    expect(extractSpeakerNotes(reinsertedNotes)).toBe('重新补充备注')
  })
})
