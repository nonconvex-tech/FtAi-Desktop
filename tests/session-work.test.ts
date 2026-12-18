import { describe, expect, it } from 'vitest'
import { canActOnTask, groupTasks, summarizeTasks, validWorkCommand } from '@/lib/session-work'
import { createSessionWork } from '@/stores/react/session-work'
import type { WorkResult, WorkSnapshot, WorkTask } from '@/types/session-work'
import { deferred } from './helpers/application-fixture'

function task(id: string, state: WorkTask['state'], extra: Partial<WorkTask> = {}): WorkTask {
  return { id, state, groupId: 'g', runId: `run-${id}`, label: id, startedAt: 1, controllable: true, ...extra }
}
function snapshot(...tasks: WorkTask[]): WorkSnapshot {
  return { tasks, jobs: [], paused: false, blocked: false }
}

describe('会话工作范围', () => {
  it('同组中断时保留全部任务，重试失败项不恢复暂停项，混选继续需显式指定目标', () => {
    const tasks = [task('a', 'blocked', { tokens: 10 }), task('b', 'blocked'), task('c', 'failed'),
      task('d', 'paused', { stoppedBy: 'replacement' }), task('e', 'paused', { stoppedBy: 'user' })]
    expect(groupTasks([...tasks, task('f', 'running', { groupId: 'g2' })])[0]).toEqual(tasks)
    expect(summarizeTasks(tasks)).toEqual({ attention: 5, completed: 0, running: 0, tokens: undefined })
    expect(tasks.filter(item => canActOnTask(item, 'retry')).map(item => item.id)).toEqual(['a', 'b', 'c'])
    expect(validWorkCommand(snapshot(...tasks), { action: 'resume', targets: tasks })).toBe(true)
    expect(validWorkCommand(snapshot(...tasks), { action: 'retry', targets: tasks })).toBe(false)
    expect(validWorkCommand(snapshot(...tasks), { action: 'pause', targets: [] })).toBe(false)
    const uncertain = task('external', 'blocked', { reason: 'TOOL_OUTCOME_UNKNOWN' })
    expect(canActOnTask(uncertain, 'retry')).toBe(false)
    expect(canActOnTask(uncertain, 'resume')).toBe(false)
    expect(canActOnTask(uncertain, 'stop')).toBe(true)
  })
  it('执行换代、任务终止、操作未确认和无权控制时拒绝旧选择', () => {
    const original = task('a', 'running')
    for (const current of [task('a', 'running', { runId: 'next' }), task('a', 'completed'), task('a', 'cancelled'),
      task('a', 'running', { pending: 'stop' }), task('a', 'waiting', { controllable: false })]) {
      expect(validWorkCommand(snapshot(current), { action: 'stop', targets: [original] })).toBe(false)
    }
    expect(summarizeTasks([task('a', 'completed', { tokens: 0 }), task('b', 'running', { tokens: 10 })]).tokens).toBe(10)
  })
  it('只允许终止本对话中还在运行的命令', () => {
    const work = snapshot()
    const stop = { action: 'stopJob', jobId: 'j', jobOwner: 'a', jobStartedAt: 100 } as const
    work.jobs.push({ id: 'j', owner: 'a', label: 'build', kind: 'shell', status: 'running' })
    expect(validWorkCommand(work, stop)).toBe(false)
    work.jobs[0]!.startedAt = 100
    expect(validWorkCommand(work, { ...stop, jobId: 'other' })).toBe(false)
    expect(validWorkCommand(work, { ...stop, jobOwner: 'other' })).toBe(false)
    expect(validWorkCommand(work, { ...stop, jobStartedAt: 90 })).toBe(false)
    expect(validWorkCommand(work, stop)).toBe(true)
    work.jobs[0]!.status = 'stopping'
    expect(validWorkCommand(work, stop)).toBe(false)
  })
})

describe('会话工作订阅', () => {
  it('旧代回执和重放事件不会覆盖重新订阅到的执行，断连时不能控制', async () => {
    const pending = deferred<WorkResult[]>()
    let emit!: (snapshot: WorkSnapshot | 'offline' | 'readonly') => void
    const work = createSessionWork({ watchWork: (_id, publish) => { emit = publish; return () => {} }, manageWork: () => pending.promise })
    const before = snapshot(task('a', 'paused')), after = snapshot(task('a', 'running', { runId: 'r2' }))
    const release = work.retain('parent'), stale = emit
    emit(before)
    const request = work.manage('parent', { action: 'resume', targets: before.tasks })
    release()
    work.retain('parent')
    emit(after)
    stale(before)
    pending.resolve([{ id: 'a', outcome: 'accepted' }])
    await request
    expect(work.store.getState().get('parent')).toEqual({ connection: 'live', snapshot: after })
    emit('offline')
    await work.manage('parent', { action: 'stopAll' })
    expect(work.store.getState().get('parent')).toEqual({ connection: 'offline', snapshot: after })
    emit('readonly')
    expect(work.store.getState().get('parent')?.snapshot).toBeUndefined()
    work.dispose()
  })
  it('部分受理保留每项的结果，受理不等于任务已退出', async () => {
    const tasks = [task('a', 'running'), task('b', 'waiting')]
    const results: WorkResult[] = [{ id: 'a', outcome: 'accepted' }, { id: 'b', outcome: 'rejected', reason: 'UNAUTHORIZED' }]
    const work = createSessionWork({ watchWork: (_id, publish) => { publish(snapshot(...tasks)); return () => {} }, manageWork: async () => results })
    work.retain('parent')
    await work.manage('parent', { action: 'pause', targets: tasks })
    expect(work.store.getState().get('parent')).toMatchObject({ snapshot: { tasks }, feedback: results })
    work.dispose()
  })
})
