import { describe, expect, it } from 'vitest'
import { canActOnTask, groupTasks, orderJobs, sameJob, selectedTasks, summaryAgents, summarizeTasks, validWorkCommand, type StopCommand } from '@/lib/session-work'
import { createSessionWork } from '@/stores/react/session-work'
import type { WorkJob, WorkResult, WorkSnapshot, WorkTask } from '@/types/session-work'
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
    expect(validWorkCommand(snapshot(...tasks), { action: 'resume', targets: tasks }, 'a')).toBe(true)
    expect(validWorkCommand(snapshot(...tasks), { action: 'retry', targets: tasks }, 'a')).toBe(false)
    expect(validWorkCommand(snapshot(...tasks), { action: 'pause', targets: [] }, 'a')).toBe(false)
    const uncertain = task('external', 'blocked', { reason: 'TOOL_OUTCOME_UNKNOWN' })
    expect(canActOnTask(uncertain, 'retry')).toBe(false)
    expect(canActOnTask(uncertain, 'resume')).toBe(false)
    expect(canActOnTask(uncertain, 'stop')).toBe(true)
  })
  it('执行换代、任务终止、操作未确认和无权控制时拒绝旧选择', () => {
    const original = task('a', 'running')
    for (const current of [task('a', 'running', { runId: 'next' }), task('a', 'completed'), task('a', 'cancelled'),
      task('a', 'running', { pending: 'stop' }), task('a', 'waiting', { controllable: false })]) {
      expect(validWorkCommand(snapshot(current), { action: 'stop', targets: [original] }, 'a')).toBe(false)
    }
    expect(summarizeTasks([task('a', 'completed', { tokens: 0 }), task('b', 'running', { tokens: 10 })]).tokens).toBe(10)
  })
  it('接替任务与历史委派只列一次，活动和待处理都优先于已结束记录', () => {
    const history = [{ sessionId: 'old' }, { sessionId: 'blocked', label: 'first' }, { sessionId: 'done' }]
    const tasks = [task('blocked', 'blocked'), task('done', 'completed'), task('transferred', 'running')]
    expect(summaryAgents(history, tasks, id => id === 'transferred')).toEqual([
      { sessionId: 'transferred', label: 'transferred' }, { sessionId: 'blocked', label: 'first' },
      { sessionId: 'done', label: 'done' }, { sessionId: 'old' },
    ])
    expect(summaryAgents([], [], () => false)).toEqual([])
  })
  it('选择绑定执行代次，恢复、取消或丢失控制权后都不能继承选择', () => {
    const checked = new Map([['a', 'run-a'], ['b', 'run-b'], ['c', 'run-c'], ['d', 'run-d']])
    const paused = task('d', 'paused')
    expect(selectedTasks([task('a', 'running', { runId: 'new' }), task('b', 'cancelled'), task('c', 'failed', { controllable: false }), paused], checked)).toEqual([paused])
  })
  it('主、子命令混排时活动优先，同类最新在前，详情不跟随复用的命令编号', () => {
    const job: WorkJob = { id: 'a', owner: 'main', label: 'build', kind: 'shell', status: 'running', startedAt: 30 }
    const stopping = { ...job, id: 'b', owner: 'child', status: 'stopping', startedAt: 20 } as const
    const done = { ...job, id: 'c', status: 'completed', startedAt: 50 } as const
    expect(orderJobs([done, stopping, job])).toEqual([job, stopping, done])
    expect(sameJob(job, { ...job, startedAt: 60 })).toBe(false)
    expect(sameJob(job, { ...job, owner: 'child' })).toBe(false)
    expect(sameJob({ ...job, status: 'completed' }, job)).toBe(true)
  })
  it('只允许终止本对话中还在运行的命令', () => {
    const work = snapshot()
    const stop = { action: 'stopJob', jobId: 'j', jobOwner: 'a', jobStartedAt: 100 } as const
    work.jobs.push({ id: 'j', owner: 'a', label: 'build', kind: 'shell', status: 'running' })
    expect(validWorkCommand(work, stop, 'a')).toBe(false)
    work.jobs[0]!.startedAt = 100
    expect(validWorkCommand(work, { ...stop, jobId: 'other' }, 'a')).toBe(false)
    expect(validWorkCommand(work, { ...stop, jobOwner: 'other' }, 'a')).toBe(false)
    expect(validWorkCommand(work, { ...stop, jobStartedAt: 90 }, 'a')).toBe(false)
    expect(validWorkCommand(work, stop, 'a')).toBe(true)
    work.jobs[0]!.status = 'stopping'
    expect(validWorkCommand(work, stop, 'a')).toBe(false)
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
  it('批量停止只包含所选命令，逐项重验归属，未确认的结果与跳过项分别保留', async () => {
    const before = snapshot(task('child', 'running'))
    const ids = ['a', 'b', 'c', 'other']
    before.jobs = ids.map(id => ({ id, label: id, kind: 'shell', status: 'running', owner: id === 'c' ? 'child' : 'parent', startedAt: 100 }))
    const commands: StopCommand[] = before.jobs.slice(0, 3).map(job => ({ action: 'stopJob', jobId: job.id, jobOwner: job.owner, jobStartedAt: 100 }))
    expect(validWorkCommand(before, { action: 'stopJobs', commands: [] }, 'parent')).toBe(false)
    expect(validWorkCommand(before, { action: 'stopJobs', commands }, 'other')).toBe(false)
    let emit!: (snapshot: WorkSnapshot) => void
    const work = createSessionWork({
      watchWork: (_id, publish) => { emit = publish; publish(before); return () => {} },
      manageWork: async (_id, command) => {
        if (command.action !== 'stopJob') throw new Error('unexpected scope')
        if (command.jobId === 'b') throw new Error('lost receipt')
        emit({ ...before, tasks: [task('child', 'running', { controllable: false })] })
        return [{ id: command.jobId, outcome: 'accepted' }]
      },
    })
    work.retain('parent')
    await work.manage('parent', { action: 'stopJobs', commands })
    expect(work.store.getState().get('parent')?.feedback).toMatchObject([
      { id: 'a', outcome: 'accepted' }, { id: 'b', outcome: 'unconfirmed' }, { id: 'c', outcome: 'skipped' },
    ])
    work.dispose()
  })
  it('确认批量停止后切换会话，仍完成原范围，回执不会写入其他对话', async () => {
    const pending = deferred<WorkResult[]>()
    const before = snapshot()
    before.jobs = ['first', 'next'].map(id => ({ id, label: id, kind: 'shell', status: 'running', owner: 'parent', startedAt: 10 }))
    const commands: StopCommand[] = before.jobs.map(job => ({ action: 'stopJob', jobId: job.id, jobOwner: job.owner, jobStartedAt: 10 }))
    const work = createSessionWork({
      watchWork: (id, publish) => { publish(id === 'parent' ? before : snapshot()); return () => {} },
      manageWork: async (id, command) => {
        if (id !== 'parent' || command.action !== 'stopJob') throw new Error('invalid scope')
        return command.jobId === 'first' ? pending.promise : [{ id: command.jobId, outcome: 'accepted' }]
      },
    })
    const leave = work.retain('parent')
    const request = work.manage('parent', { action: 'stopJobs', commands })
    leave()
    work.retain('other')
    const back = work.retain('parent')
    pending.resolve([{ id: 'first', outcome: 'accepted' }])
    await request
    expect(work.store.getState().get('parent')?.feedback).toMatchObject([
      { id: 'first', outcome: 'accepted' }, { id: 'next', outcome: 'accepted' },
    ])
    expect(work.store.getState().get('other')?.feedback).toBeUndefined()
    back()
    expect(work.store.getState().has('parent')).toBe(false)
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
