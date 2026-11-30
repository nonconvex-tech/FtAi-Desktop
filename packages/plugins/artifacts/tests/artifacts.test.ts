import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ArtifactTypeRegistry } from '../src/core/registry.ts'
import { ArtifactError } from '../src/core/security.ts'
import { ArtifactStore } from '../src/core/store.ts'
import { buildStandaloneSlidesHtml } from '../src/types/slides/html-export.ts'
import { slidesTypeDefinition } from '../src/types/slides/index.ts'
import { extractSpeakerNotes, parseDeckJson } from '../src/types/slides/schema.ts'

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
})
