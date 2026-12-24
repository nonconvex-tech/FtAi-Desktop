import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import type { Skill } from '@/types'
import { serializeSkillEditorToken } from '@/lib/markdown-links'
import { toChatSkill } from '@/lib/skill-presentation'
import { createMessageReference } from '@/lib/chat-reference'
import {
  effectiveDataSelections,
  sourceSelection,
  dataMentions,
} from '@/stores/react/composer-data'
import type { DataSourceSummary } from '@/services/data-sources.service'
import {
  applicationFixture,
  deferred,
  hostSession,
} from './helpers/react-application'

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
const applications: ReturnType<typeof createApplication>[] = []
afterEach(() => {
  applications.splice(0).forEach((app) => app.dispose())
  vi.useRealTimers()
  vi.restoreAllMocks()
})
async function fixture() {
  const f = applicationFixture()
  f.events.sessions.subscribe.mockImplementationOnce((handler) => {
    f.events.sessions.handlers.add(handler)
    handler({
      ready: true,
      sessions: [hostSession('a'), hostSession('b')],
      sideChats: [],
    })
    return () => {
      f.events.sessions.handlers.delete(handler)
    }
  })
  const app = createApplication(f.services)
  applications.push(app)
  await app.ready
  f.events.models.emit({
    providers: [
      {
        name: 'p',
        displayName: 'P',
        models: [
          { id: 'm', name: 'M', reasoningEfforts: ['high'] },
          { id: 'plain', name: 'Plain', reasoningEfforts: [] },
        ],
      },
    ],
    defaultSelection: { providerName: 'p', model: 'm' },
  })
  f.events.sessions.emit({
    ready: true,
    sessions: [hostSession('a'), hostSession('b')],
    sideChats: [],
  })
  app.workspace.selectSession('a')
  return { ...f, app, composer: app.composer, workspace: app.workspace }
}
const skill = (path: string) =>
  ({
    id: path,
    name: path,
    configName: path,
    path,
    enabled: true,
    description: path,
    scope: 'repo',
  }) as Skill

it('输入与附件保持原会话，文件选择迟到后合并到 A 的新附件，规范路径去重', async () => {
  const f = await fixture(),
    chosen = deferred<string[]>()
  f.services.composer.attachments.chooseFiles.mockImplementationOnce(
    () => chosen.promise,
  )
  f.services.composer.attachments.inspectPaths.mockImplementation(async () => ({
    attachments: [
      {
        id: 'new',
        path: '/tmp/a',
        canonicalPath: '/real/a',
        name: 'a',
        kind: 'file',
        createdAt: 1,
      },
    ],
    directoryCount: 0,
    unavailableCount: 0,
  }))
  f.composer.setText('a', 'A')
  f.composer.setText('b', 'B')
  const picking = f.composer.chooseAttachments('a')
  f.workspace.selectSession('b')
  f.workspace.updateLocal('a', {
    draftAttachments: [
      {
        id: 'existing',
        path: '/alias/a',
        canonicalPath: '/real/a',
        name: 'a',
        kind: 'file',
        createdAt: 0,
      },
    ],
  })
  chosen.resolve(['/tmp/a'])
  await picking
  expect(
    f.workspace.drafts.get('a').draftAttachments?.map((item) => item.id),
  ).toEqual(['existing'])
  expect(f.workspace.drafts.get('a').draft).toBe('A')
  expect(f.workspace.drafts.get('b').draft).toBe('B')
  expect(f.workspace.drafts.get('b').draftAttachments).toBeUndefined()
})
it('卸载后的文件选择和目录响应不写回，重复激活只接一份目录订阅', async () => {
  const f = await fixture(),
    chosen = deferred<string[]>(),
    packs = deferred<never[]>()
  f.services.composer.attachments.chooseFiles.mockImplementationOnce(
    () => chosen.promise,
  )
  f.services.composer.packs.list.mockImplementationOnce(() => packs.promise)
  f.composer.activate('a')
  f.composer.activate('a')
  f.composer.activate('b')
  const picking = f.composer.chooseAttachments('a'),
    state = f.composer.store.getState()
  expect(f.services.composer.packs.onChanged).toHaveBeenCalledTimes(1)
  expect(f.services.composer.mcp.onEvent).toHaveBeenCalledTimes(1)
  f.app.dispose()
  chosen.resolve(['/tmp/a'])
  packs.resolve([])
  await picking
  await Promise.resolve()
  expect(f.services.composer.attachments.inspectPaths).not.toHaveBeenCalled()
  expect(f.composer.store.getState()).toBe(state)
})
it('Skill 按会话/cwd 丢弃旧请求，移除 token 同步清结构化 Skill；旧 pill 草稿只补一次', async () => {
  const f = await fixture(),
    old = deferred<Skill[]>()
  f.services.composer.chat.listSkills
    .mockImplementationOnce(() => old.promise)
    .mockResolvedValueOnce([skill('/new')])
  const first = f.composer.loadSkills('a', '/old'),
    second = f.composer.loadSkills('a', '/new')
  await second
  old.resolve([skill('/old')])
  await first
  expect(f.composer.store.getState().skills.get('a')).toMatchObject({
    cwd: '/new',
    items: [{ path: '/new' }],
  })
  f.workspace.updateLocal('a', {
    draft: 'body',
    draftSkills: [
      { id: 'legacy', name: 'Legacy', displayName: 'Legacy', path: '/legacy' },
    ],
  })
  f.composer.activate('a')
  const value = f.workspace.drafts.get('a').draft
  f.composer.activate('a')
  expect(f.workspace.drafts.get('a').draft).toBe(value)
  expect(value).toContain(serializeSkillEditorToken('Legacy', '/legacy'))
  f.composer.setText('a', 'removed')
  expect(f.workspace.drafts.get('a').draftSkills).toEqual([])
})
it('翻历史重建仍启用的 Skill，缺失 chip 剥除；提交按出现顺序保留重复注入', async () => {
  const f = await fixture(),
    first = skill('/one'),
    second = skill('/two')
  const text =
    serializeSkillEditorToken('One', '/one') +
    serializeSkillEditorToken('Missing', '/missing')
  f.services.composer.chat.listSkills.mockResolvedValueOnce([first])
  await f.composer.loadSkills('a', '/repo')
  f.workspace.updateLocal('a', { promptHistory: [text] })
  f.composer.recall('a', 'up')
  expect(f.workspace.drafts.get('a').draft).not.toContain('/missing')
  expect(f.workspace.drafts.get('a').draftSkills?.map((item) => item.path)).toEqual(['/one'])
  f.composer.setText(
    'a',
    serializeSkillEditorToken('Two', '/two') +
      serializeSkillEditorToken('One', '/one') +
      serializeSkillEditorToken('Two', '/two'),
    [toChatSkill(first, (key) => key), toChatSkill(second, (key) => key)],
  )
  expect(
    f.composer.capture('a')?.payload.skills.map((item) => item.path),
  ).toEqual(['/two', '/one', '/two'])
  expect(f.composer.capture('a')?.payload.content).toBe('/two /one /two')

  // 句中紧邻中文时按原位生成带空格边界的手势；粘贴已启用 Skill token 自动补齐 draftSkills。
  f.services.composer.chat.listSkills.mockResolvedValueOnce([
    { id: '/skills/video/SKILL.md', name: 'finance-motion-video', configName: 'finance-motion-video', path: '/skills/video/SKILL.md', enabled: true, description: 'video', scope: 'user' } as Skill,
  ])
  await f.composer.loadSkills('a', '/repo')
  const pasted = `帮我用${serializeSkillEditorToken('finance-motion-video', '/skills/video/SKILL.md')}生成视频`
  f.composer.setText('a', pasted)
  expect(f.workspace.drafts.get('a').draftSkills?.map((item) => item.name)).toEqual(['finance-motion-video'])
  expect(f.composer.capture('a')?.payload.content).toBe('帮我用 /finance-motion-video 生成视频')
})
it('翻历史时切走对话再回来，仍能翻回没写完的原稿；接着改写就以改写的为准', async () => {
  const f = await fixture(), draft = () => f.workspace.drafts.get('a').draft
  f.workspace.updateLocal('a', { promptHistory: ['第二句', '第一句'] })
  f.composer.setText('a', '没写完的')
  expect(f.composer.recall('a', 'down')).toBeNull()
  expect(f.composer.recall('a', 'up')).toBe(3)
  expect(draft()).toBe('第二句')
  f.workspace.selectSession('b')
  expect(f.composer.recall('b', 'down')).toBeNull()
  f.workspace.selectSession('a')
  f.composer.recall('a', 'up')
  f.composer.recall('a', 'up')
  expect(draft()).toBe('第一句')
  f.composer.recall('a', 'down')
  f.composer.recall('a', 'down')
  expect(draft()).toBe('没写完的')
  expect(f.composer.recall('a', 'down')).toBeNull()

  f.composer.recall('a', 'up')
  f.composer.setText('a', '第二句，改过')
  expect(f.composer.recall('a', 'down')).toBeNull()
  expect(draft()).toBe('第二句，改过')

  // 原稿碰巧和最近一条一样，翻回来之后也算翻完
  f.composer.setText('a', '第二句')
  f.composer.recall('a', 'up')
  f.composer.recall('a', 'down')
  expect(f.composer.recall('a', 'down')).toBeNull()
})
it('打字不换引用数组：只看引用的消息列表与批注不会被每次按键唤醒', async () => {
  const f = await fixture(),
    reference = createMessageReference({ messageId: 'm', role: 'assistant', content: 'quote' })
  f.composer.addReference('a', reference)
  const before = f.composer.draft('a')!.draftReferences
  f.composer.setText('a', 'typing')
  expect(f.composer.draft('a')!.draftReferences).toBe(before)
  f.workspace.updateLocal('a', { promptHistory: ['earlier'] })
  f.composer.recall('a', 'up')
  f.composer.removeReferences('a', [reference.id])
  f.composer.recall('a', 'down')
  expect(f.composer.draft('a')!.draft).toBe('typing')
})
it('提交快照深拷贝引用锚点及附件，切模型/权限不改已捕获输入，真实提交门禁保持关闭', async () => {
  const f = await fixture(),
    reference = createMessageReference({
      messageId: 'm',
      role: 'assistant',
      content: 'snapshot',
      selection: { segmentId: 'seg', start: 0, end: 8 },
    })
  f.composer.setText('a', 'initial')
  f.composer.addReference('a', reference)
  const snapshot = f.composer.capture('a')!
  f.composer.commentReference('a', reference.id, 'new')
  f.composer.setText('a', 'later')
  await f.workspace.selectModel('a', { providerName: 'p', model: 'plain' })
  await f.workspace.setPermission('a', 'full')
  expect(snapshot.payload.content).toBe('initial')
  expect(snapshot.payload.references[0]?.comment).toBeUndefined()
  expect(snapshot.config).toMatchObject({
    providerName: 'p',
    model: 'm',
    permissionMode: 'autoReview',
  })
  expect(await f.composer.requestSubmit('a')).toBe(false)
  expect(f.workspace.drafts.get('a').draft).toBe('later')
})
it('普通清理保留待接受的 Review 评论，队列成功按捕获 ID 清理，切会话不清新会话', async () => {
  const f = await fixture(),
    review = {
      origin: 'file' as const,
      path: '/a.ts',
      side: 'right' as const,
      startLine: 1,
      endLine: 1,
      comment: 'one',
      snapshot: 'code',
      sourceIdentity: 's',
      scopeId: 'file:/a.ts',
      contextIdentity: 'ctx',
    }
  const one = f.composer.addReviewComment('a', review)!
  expect(f.composer.addReviewComment('a', review)).toBeNull()
  f.composer.setText('a', 'draft')
  const snapshot = f.composer.capture('a')!
  f.composer.clearTransferred(snapshot, false)
  expect(f.workspace.drafts.get('a').draft).toBe('')
  expect(
    f.workspace.drafts.get('a').draftReviewComments?.map((item) => item.id),
  ).toEqual([one.id])
  const two = f.composer.addReviewComment('a', {
    ...review,
    startLine: 2,
    endLine: 2,
  })!
  f.composer.clearTransferred(snapshot, true)
  expect(
    f.workspace.drafts.get('a').draftReviewComments?.map((item) => item.id),
  ).toEqual([two.id])
  f.composer.setText('b', 'keep')
  f.workspace.selectSession('b')
  expect(f.composer.clearTransferred(snapshot, false)).toBe(true)
  expect(f.workspace.drafts.get('b').draft).toBe('keep')
})
it('Goal 成功只清捕获的正文；等待中继续输入或切到 B 时保留后续内容', async () => {
  const f = await fixture()
  f.composer.setGoal('a', true)
  f.composer.setText('a', 'objective')
  const snapshot = f.composer.capture('a')!
  f.composer.setText('a', 'next objective')
  f.composer.setText('b', 'B')
  f.workspace.selectSession('b')
  f.composer.acceptGoal(snapshot)
  expect(f.workspace.drafts.get('a')).toMatchObject({
    draft: 'next objective',
    promptHistory: ['objective'],
  })
  expect(f.workspace.drafts.get('a').draftGoal).toBeUndefined()
  expect(f.workspace.drafts.get('b').draft).toBe('B')
})
it('独立的文件搜索取消 token 不互相影响，旧查询晚到不覆盖新候选', async () => {
  const f = await fixture(),
    one = deferred<never[]>(),
    lookup = f.composer.createPathLookup(),
    other = f.composer.createPathLookup()
  f.services.composer.files.search.mockImplementationOnce(() => one.promise)
  const old = lookup.search('/root', 'OldCase')
  await lookup.search('/root', 'NewCase')
  await other.search('/other', 'other')
  one.resolve([])
  expect(await old).toBeNull()
  expect(
    f.services.composer.files.search.mock.calls.map((call) => call.slice(0, 2)),
  ).toEqual([
    ['/root', 'OldCase'],
    ['/root', 'NewCase'],
    ['/other', 'other'],
  ])
  const tokens = f.services.composer.files.search.mock.calls.map(
    (call) => call[2],
  )
  expect(new Set(tokens).size).toBe(3)
  expect(f.services.composer.files.cancelSearch).toHaveBeenCalledWith(tokens[0])
  expect(await lookup.search('/root', '../escape/')).toEqual([])
})
it('销毁前未到节流时点的最终草稿仍按序写出，不持久化 pending 和侧聊，失败可显式重试', async () => {
  const f = await fixture()
  f.composer.setText('a', 'last edit')
  f.app.dispose()
  await f.workspace.flushLocal()
  const latest = f.services.foundation.persistence.set.mock.calls
    .filter((call) => call[0] === 'session:local-state')
    .at(-1)?.[1]
  expect(latest).toMatchObject({ a: { draft: 'last edit' } })
  expect(f.composer.setText('a', 'late')).toBe(false)
})
it('数据菜单与提及尊重设置页启停，整源/部分分类取交集，顶层条目不越出允许范围', () => {
  const source = {
    id: 'data',
    supported: true,
    categories: [
      { id: 'a', title: 'Alpha', itemCount: 1 },
      { id: 'b', title: 'Beta', itemCount: 1 },
    ],
    totalItemCount: 3,
  } as DataSourceSummary
  const enablement = { data: { enabled: true, disabledCategoryIds: ['b'] } }
  expect(sourceSelection(source, enablement)).toEqual({
    sourceId: 'data',
    categoryIds: ['a'],
  })
  expect(
    effectiveDataSelections([source], enablement, [{ sourceId: 'data' }]),
  ).toEqual([{ sourceId: 'data', categoryIds: ['a'] }])
  const entries = dataMentions(
    [source],
    enablement,
    {
      data: {
        roots: [
          { kind: 'item', id: 'top', title: 'match top' },
          {
            kind: 'category',
            id: 'b',
            title: 'Beta',
            children: [{ kind: 'item', id: 'hidden', title: 'match hidden' }],
          },
          {
            kind: 'category',
            id: 'a',
            title: 'Alpha',
            children: [{ kind: 'item', id: 'visible', title: 'match visible' }],
          },
        ],
      },
    },
    'match',
    () => 'Data',
    (key) => key,
  )
  expect(entries.map((entry) => entry.nodeId)).toEqual(['visible'])
})

it('销毁时已接受但尚未开始的本机快照继续按序落盘，最后一次选择与正文不会被旧写入覆盖', async () => {
  const f = await fixture(),
    slow = deferred<void>()
  await f.workspace.flushLocal()
  f.services.foundation.persistence.set.mockImplementationOnce(
    () => slow.promise,
  )
  f.composer.setText('a', 'one')
  const first = f.workspace.flushLocal()
  await Promise.resolve()
  f.composer.setText('a', 'two')
  const second = f.workspace.flushLocal()
  f.workspace.selectSession('b')
  await f.workspace.setPermission('b', 'full')
  f.app.dispose()
  slow.resolve()
  await Promise.all([first, second, f.workspace.flushLocal()])
  const calls = f.services.foundation.persistence.set.mock.calls
  expect(
    calls.filter((call) => call[0] === 'session:local-state').at(-1)?.[1],
  ).toMatchObject({ a: { draft: 'two' } })
  expect(
    calls.filter((call) => call[0] === 'session:current-id').at(-1)?.[1],
  ).toBe('b')
  expect(
    calls.filter((call) => call[0] === 'session:permission-mode').at(-1)?.[1],
  ).toBe('full')
})

it('数据目录失败不清空已经读到的能力包和 MCP，失败状态可重试', async () => {
  const f = await fixture()
  f.services.composer.packs.list.mockResolvedValue([
    { id: 'proof', name: 'proof', enabled: true },
  ] as never[])
  f.services.composer.data.list.mockRejectedValueOnce(new Error('offline'))
  await f.composer.refresh()
  expect(f.composer.store.getState()).toMatchObject({
    packs: [{ id: 'proof' }],
    failed: true,
  })
  await f.composer.refresh()
  expect(f.composer.store.getState().failed).toBe(false)
})
it('连续设置均失败时恢复最后已确认值，不退回前一个失败的乐观值', async () => {
  const f = await fixture(),
    first = deferred<void>()
  f.services.session.setWebSearchEnabled
    .mockImplementationOnce(() => first.promise)
    .mockRejectedValueOnce(new Error('second failed'))
  const one = f.workspace.setWebSearch('a', false),
    two = f.workspace.setWebSearch('a', false)
  first.reject(new Error('first failed'))
  expect(await one).toBe(false)
  expect(await two).toBe(false)
  expect(f.workspace.getSession('a')?.webSearchEnabled).toBe(true)
  expect(f.workspace.store.getState().updatingSettings.size).toBe(0)
})
it('应用销毁中止自有文件搜索，迟到结果无效；快速评论升级保留同一编辑请求身份', async () => {
  const f = await fixture(),
    pending = deferred<never[]>(),
    lookup = f.composer.createPathLookup()
  f.services.composer.files.search.mockImplementationOnce(() => pending.promise)
  const result = lookup.search('/root', 'query')
  const reference = createMessageReference({
    messageId: 'm',
    role: 'assistant',
    content: 'quote',
  })
  f.composer.addReference('a', reference)
  f.composer.editAnnotation('a', reference.id, true)
  const token = f.composer.annotation.getState().request!.token
  f.composer.expandAnnotation()
  expect(f.composer.annotation.getState().request).toMatchObject({
    token,
    quick: false,
  })
  f.app.dispose()
  pending.resolve([])
  expect(await result).toBeNull()
  expect(f.services.composer.files.cancelSearch).toHaveBeenCalledTimes(1)
})
