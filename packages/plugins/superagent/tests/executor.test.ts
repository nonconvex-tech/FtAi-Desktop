import { describe, expect, it } from 'vitest'
import { type Store } from '../src/store.ts'
import { askedByUser, logLine, outboundGuard, readScopeGuard, replyOptions } from '../src/tools.ts'
import type { SessionEvent } from '@ftai/plugin-sdk/host'
import { RESUME_INPUT } from '../src/prompts.ts'
import { interruptedOnStart } from '../src/executor.ts'
import type { Ticket, Trigger } from '../src/types.ts'
import { memoryStore } from './memory-store.ts'
import { snapshot } from '../src/snapshot.ts'

const trigger = (id: string, extra: Partial<Trigger> = {}): Trigger => ({
  id, source: 'git', thread: 'git:h:p#1', at: 1, author: '李四', title: 'p #1', text: '登录报错', url: null, kind: 'assigned', priority: 'high', threadIsTask: true,
  status: 'routed', ticketIds: ['t1'], rejectedBy: [], ...extra,
})
const ticket = (id: string, extra: Partial<Ticket> = {}): Ticket => ({
  id, title: '修复登录', status: 'queued', createdAt: 0, updatedAt: 0, endedAt: null, triggerIds: [], threads: [], judgment: '要修',
  repo: null, sessionId: null, worktree: null, reportedAt: null, inbox: [], ...extra,
})

async function seed(store: Store, tickets: Ticket[], triggers: Trigger[] = []) {
  for (const item of triggers) await store.table('triggers').put(item.id, item)
  for (const item of tickets) await store.table('tickets').put(item.id, item)
}

describe('对外写入的关口', () => {
  it('用户没要求时拒绝推送与写托管平台，放行只读、本地提交与纯本地文件工具；用户要求了就放行', async () => {
    const guard = (args: unknown, tool: string, asked = false) => outboundGuard(args, tool, async () => asked)
    for (const command of ['git push origin HEAD', 'git -C /r push', 'git -C "/my repo" -c a=b push', 'glab mr create --fill', 'glab -R ft/app mr create --fill', 'glab issue note 3 -m hi',
      'glab api -X POST projects/1/notes', 'glab api --method=POST projects/1/notes', 'glab api projects/1/notes -f body=hi', 'glab api projects/1/notes --raw-field=body=hi',
      'curl -X PUT https://g/api/v4/projects/1', 'curl --request=POST https://g/api/v4/projects/1',
      'gh pr create --fill', 'gh -R o/r pr create --fill', 'gh issue comment 3 -b hi', 'gh pr review 7 --approve', 'gh api -X PATCH repos/o/r/issues/1', 'gh api --method=PATCH repos/o/r/issues/1',
      'gh api repos/o/r/issues/1/comments -f body=hi', 'gh api repos/o/r/issues/1/comments --field=body=hi',
      'curl https://api.github.com/repos/o/r/issues -X POST', 'curl -d \'{}\' https://ghe/api/v3/repos/o/r/issues']) {
      expect(await guard({ command }, 'bash'), command).toBeTruthy()
      expect(await guard({ command }, 'bash', true), command).toBeUndefined()
    }
    for (const command of ['git fetch', 'git status && git log', 'git commit -m "fix push notification"', 'git log --grep=push', 'git status\necho push',
      'glab mr view 3', 'glab api projects/1/issues', 'glab api -X GET projects/1/issues -f state=opened', 'curl https://g/api/v4/projects/1',
      'gh pr view 7', 'gh pr checkout 7', 'gh issue list', 'gh api repos/o/r/issues', 'gh api -X GET search/issues -f q=bug', 'curl https://api.github.com/repos/o/r']) {
      expect(await guard({ command }, 'bash'), command).toBeUndefined()
    }
    // 编辑或搜索文档/源码时正文含 git push / gh pr create 不应被误拦
    expect(await guard({ path: 'README.md', content: 'Never run git push or gh pr create' }, 'write')).toBeUndefined()
    expect(await guard({ path: 'tools.ts', old_string: 'git push', new_string: 'git fetch' }, 'edit')).toBeUndefined()
    expect(await guard({ pattern: 'glab mr create' }, 'grep')).toBeUndefined()
    // 工单会话不能开关、新建来源；工单自己的工具照常
    for (const tool of ['superagent_sources', 'superagent_source_enable', 'superagent_source_disable', 'superagent_inbox_source', 'superagent_source_options', 'superagent_source_set_option']) expect(await guard({ id: 'git' }, tool, true), tool).toBeTruthy()
    expect(await guard({ state: 'done' }, 'superagent_report')).toBeUndefined()
  })
  it('只认最近这一轮是不是用户本人的话引起的：别人的消息、自己回头看都不算，「继续」接着算上一轮的', () => {
    const said = (kind: string, text = '推到 main') => ({ type: 'user/message', data: { source: { kind }, content: [{ type: 'text', text }] } }) as unknown as SessionEvent
    const asked = (...events: SessionEvent[]) => askedByUser(events)
    expect(asked()).toBe(false)
    expect(asked(said('superagent-ticket'))).toBe(false)
    expect(asked(said('superagent-ticket'), said('user'), said('runtime-context'))).toBe(true)
    expect(asked(said('user'), said('superagent-ticket', '后续事件：推到 main'))).toBe(false)
    expect(asked(said('user'), said('superagent-ticket', RESUME_INPUT))).toBe(true)
    expect(asked(said('superagent-ticket'), said('superagent-ticket', RESUME_INPUT))).toBe(false)
  })
})

describe('读取范围的关口', () => {
  const blocked = (args: unknown, tool = 'bash') => Boolean(readScopeGuard(args, tool, '/Users/me/.ftai/harness', '/Users/me'))

  it('不读应用自己的数据；项目、worktree、附件与电脑上别的地方照常', () => {
    for (const command of ['ls -la /Users/me/.ftai/harness/sessions', 'cat ~/.ftai/harness/storages/a.json', 'ls "$HOME/.ftai"', 'ls ~/.ftai/harness/ | head', 'grep -r 退款 ~/.ftai/harness/*/x', 'cd ${HOME}/.ftai && ls', 'ls -la "$FTAI_HOST_HOME"', 'grep -rl 退款 "$FTAI_HOST_HOME" | head', 'cat "${FTAI_HOST_HOME}/plugin-data/x/a.json"']) expect(blocked({ command }), command).toBe(true)
    for (const command of ['ls ~/.ftai/harness/worktrees/a/b', 'git -C /Users/me/.ftai/harness/worktrees/a status', 'cat ~/.ftai/harness/attachments/a.png', 'ls ~/.ftai-other', 'find . -name x', 'find ~/code/app -name x',
      'find ~ -name "*.md"', 'mdfind 退款', 'ls "$FTAI_HOST_HOME/worktrees/a"', 'ls ~', 'rg "a / b" src', 'grep -rn sessions src/']) expect(blocked({ command }), command).toBe(false)
    expect(blocked({ path: '/Users/me/.ftai/harness/sessions/a.jsonl' }, 'read')).toBe(true)
    expect(blocked({ path: '~', pattern: '**/*.md' }, 'glob')).toBe(false)
    expect(blocked({ path: '/Users/me/code', pattern: 'x' }, 'grep')).toBe(false)
    // 写文件时正文里出现这些路径不算
    expect(blocked({ path: 'README.md', content: 'see ~/.ftai/harness/sessions' }, 'write')).toBe(false)
  })

  it('Windows 的写法同样认得', () => {
    expect(readScopeGuard({ command: 'type C:\\Users\\me\\.ftai\\harness\\sessions\\a' }, 'bash', 'C:\\Users\\me\\.ftai\\harness', 'C:\\Users\\me')).toBeTruthy()
  })
})

describe('页面状态里的工单起因', () => {
  it('只带起因那一条的来源、作者、标题、时间、链接、类型与正文，GitLab 带上 Issue / MR 的引用', async () => {
    const store = memoryStore()
    await seed(store, [ticket('t1', { triggerIds: ['a'], inbox: [] })], [trigger('a', { ticketIds: ['t1'], at: 1 }), trigger('b', { ticketIds: ['t1'], at: 2 })])
    const view = snapshot(store, [], [], Date.now()).tickets.find(item => item.id === 't1')!
    expect(view.origin).toEqual({ source: 'git', author: '李四', title: 'p #1', at: 1, url: null, kind: 'assigned', text: '登录报错', git: { ref: 'p#1', target: 'issue', kind: 'todo' } })
  })

  it('GitHub 的 PR 引用写 #，评论之外的事件算通知', async () => {
    const store = memoryStore()
    await seed(store, [ticket('t1', { triggerIds: ['git:gh:review:3'] }), ticket('t2', { triggerIds: ['git:gh:notification:n1:5'] })], [
      trigger('git:gh:review:3', { ticketIds: ['t1'], thread: 'git:gh:o/r!7' }), trigger('git:gh:notification:n1:5', { ticketIds: ['t2'], thread: 'git:gh:o/r!7' }),
    ])
    const hosts = [{ host: 'gh', platform: 'github' as const, account: 'me', source: 'token' as const, cliLogin: false, error: null }]
    const { tickets } = snapshot(store, hosts, [], Date.now())
    expect(tickets.find(item => item.id === 't1')!.origin!.git).toEqual({ ref: 'o/r#7', target: 'pr', kind: 'comment' })
    expect(tickets.find(item => item.id === 't2')!.origin!.git).toEqual({ ref: 'o/r#7', target: 'pr', kind: 'notification' })
  })
})

describe('启动时上次还在跑的工单', () => {
  it('自动续一次；续过的、没有会话的、暂停时不自动续，交给用户并记汇报时间', () => {
    const running = ticket('t1', { status: 'running', sessionId: 's1' })
    expect(interruptedOnStart(running, true, 9)).toEqual({ auto: true, patch: { status: 'blocked', interrupted: true, autoResumed: true } })
    for (const [item, active] of [[{ ...running, autoResumed: true }, true], [{ ...running, sessionId: null }, true], [running, false]] as const) {
      expect(interruptedOnStart(item, active, 9)).toEqual({ auto: false, patch: { status: 'blocked', interrupted: true, reportedAt: 9 } })
    }
  })
})

describe('日志短句', () => {
  it('收成一行，过长的截断；没有时为 null', () => {
    expect(logLine(' 修好了\n截断 ')).toBe('修好了 截断')
    expect(logLine('x'.repeat(80))).toHaveLength(60)
    expect(logLine('  ')).toBeNull()
    expect(logLine(undefined)).toBeNull()
  })
})

describe('回复选项', () => {
  it('去掉空白与重复，最多 3 条，过长的截断；没有时为 null', () => {
    expect(replyOptions([' 按建议修改 ', '', '按建议修改', '只缩短一条', '保持现状', '第四条'])).toEqual(['按建议修改', '只缩短一条', '保持现状'])
    expect(replyOptions(['x'.repeat(80)])![0]).toHaveLength(60)
    expect(replyOptions([])).toBeNull()
    expect(replyOptions(undefined)).toBeNull()
    expect(replyOptions(['  ', 3])).toBeNull()
  })
})
