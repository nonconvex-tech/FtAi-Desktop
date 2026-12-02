import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ArtifactTypeRegistry } from '../src/core/registry.ts'
import { ArtifactError } from '../src/core/security.ts'
import { ArtifactStore } from '../src/core/store.ts'
import { slidesTypeDefinition } from '../src/types/slides/index.ts'
import { extractSpeakerNotes, parseDeckJson } from '../src/types/slides/schema.ts'
import { patchSlideSpeakerNotesHtml, patchSlideStaticTextHtml } from '../src/types/slides/text-patch.ts'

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

  it('校验 deck.json 的 aspect、重复 ID 与非法字段', () => {
    const badAspect = parseDeckJson(JSON.stringify({ v: 1, aspect: '21:9', order: ['a'] }))
    expect(badAspect.ok).toBe(false)

    const dupOrder = parseDeckJson(JSON.stringify({ v: 1, order: ['a', 'a'] }))
    expect(dupOrder.ok).toBe(false)

    const valid = parseDeckJson(JSON.stringify({ v: 1, title: 'Valid', aspect: '16:9', order: ['cover'] }))
    expect(valid.ok).toBe(true)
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
