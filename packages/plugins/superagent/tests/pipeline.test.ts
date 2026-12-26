import { describe, expect, it } from 'vitest'
import { GithubClient } from '../src/sources/github.ts'
import { GitlabClient } from '../src/sources/gitlab.ts'
import { time } from '../src/prompts.ts'
import { gitReadTool } from '../src/tools.ts'
import { LOG_TAIL_CHARS, logTail, type Fetch } from '../src/sources/hosting.ts'

const reply = (body: unknown, status = 200) =>
  Promise.resolve({ ok: status < 400, status, json: async () => body, text: async () => typeof body === 'string' ? body : JSON.stringify(body) })

describe('作业日志末尾', () => {
  it('去掉终端颜色与 GitLab 折叠段标记，回车只留最后一次刷新，过长的只留末尾', () => {
    const raw = '\x1b[0Ksection_start:1700000000:step_script\r\x1b[0K\x1b[32;1mRunning\x1b[0m\n10%\r50%\r100%\nsection_end:1700000001:step_script\r\x1b[0K\n'
    expect(logTail(raw)).toBe('Running\n100%')
    const long = logTail('x'.repeat(LOG_TAIL_CHARS + 10))
    expect(long.startsWith('…')).toBe(true)
    expect(long.length).toBe(LOG_TAIL_CHARS + 1)
  })
})

describe('GitLab MR 的流水线', () => {
  const thread = { title: 't', state: 'opened', web_url: 'https://g/mr/97', description: null }
  it('最近一次流水线与失败的作业（不含允许失败的），某个作业日志读不到时只在它上面说明', async () => {
    const fetch: Fetch = url => {
      const path = url.replace('https://g.example.com/api/v4', '')
      if (path === '/projects/ft%2Fapp/merge_requests/97') return reply(thread)
      if (path.startsWith('/projects/ft%2Fapp/merge_requests/97/pipelines')) return reply([{ id: 5, status: 'failed', sha: 'abc', web_url: 'https://g/p/5' }])
      if (path.startsWith('/projects/ft%2Fapp/pipelines/5/jobs')) return reply([
        { id: 1, name: 'build', web_url: 'https://g/j/1', allow_failure: false },
        { id: 2, name: 'lint', web_url: 'https://g/j/2', allow_failure: true },
        { id: 3, name: 'test', web_url: 'https://g/j/3', allow_failure: false },
      ])
      if (path === '/projects/ft%2Fapp/jobs/1/trace') return reply('error TS2339\n')
      if (path === '/projects/ft%2Fapp/jobs/3/trace') return reply({}, 403)
      return reply([])
    }
    const view = await new GitlabClient('g.example.com', 't', fetch).thread('ft/app', true, 97)
    expect(view.pipeline).toMatchObject({ status: 'failed', sha: 'abc', url: 'https://g/p/5' })
    const jobs = (view.pipeline as { failedJobs: { name: string; log: string }[] }).failedJobs
    expect(jobs.map(job => job.name)).toEqual(['build', 'test'])
    expect(jobs[0]!.log).toBe('error TS2339')
    expect(jobs[1]!.log).toMatch(/read_api/)
  })

  it('没有流水线时为 null；令牌读不了流水线时给原因，线程照样读到；Issue 不读流水线', async () => {
    const calls: string[] = []
    const make = (pipelines: () => ReturnType<Fetch>): Fetch => url => {
      const path = url.replace('https://g.example.com/api/v4', '')
      calls.push(path)
      if (path.includes('/pipelines')) return pipelines()
      return path.endsWith('/notes?order_by=created_at&sort=desc&per_page=30') ? reply([]) : reply(thread)
    }
    expect((await new GitlabClient('g.example.com', 't', make(() => reply([]))).thread('ft/app', true, 97)).pipeline).toBeNull()
    const denied = await new GitlabClient('g.example.com', 't', make(() => reply({}, 403))).thread('ft/app', true, 97)
    expect(denied.title).toBe('t')
    expect(denied.pipeline).toMatchObject({ error: expect.stringMatching(/HTTP 403/) })
    calls.length = 0
    expect('pipeline' in await new GitlabClient('g.example.com', 't', make(() => reply([]))).thread('ft/app', false, 3)).toBe(false)
    expect(calls.some(path => path.includes('/pipelines'))).toBe(false)
  })
})

describe('GitHub PR 的检查', () => {
  it('有失败的算 failed；Actions 读作业日志，别的应用取它报告的摘要；取消、跳过不算失败', async () => {
    const fetch: Fetch = url => {
      const path = url.replace('https://api.github.com', '')
      if (path === '/repos/ft/app/issues/7') return reply({ number: 7, title: 't', state: 'open', html_url: 'https://github.com/ft/app/pull/7', body: '', pull_request: {} })
      if (path === '/repos/ft/app/pulls/7') return reply({ head: { sha: 'def' }, html_url: 'https://github.com/ft/app/pull/7' })
      if (path.startsWith('/repos/ft/app/commits/def/check-runs')) return reply({ check_runs: [
        { id: 11, name: 'build', status: 'completed', conclusion: 'failure', html_url: 'https://h/11', app: { slug: 'github-actions' } },
        { id: 12, name: 'lint', status: 'completed', conclusion: 'cancelled', html_url: 'https://h/12', app: { slug: 'github-actions' } },
        { id: 13, name: 'codecov', status: 'completed', conclusion: 'failure', html_url: 'https://h/13', app: { slug: 'codecov' }, output: { title: 'Coverage dropped', summary: '-3%' } },
      ] })
      if (path === '/repos/ft/app/actions/jobs/11/logs') return reply('npm ERR! test failed\n')
      return reply([])
    }
    const view = await new GithubClient('github.com', 't', fetch).thread('ft/app', true, 7)
    expect(view.pipeline).toEqual({ status: 'failed', sha: 'def', url: 'https://github.com/ft/app/pull/7/checks', failedJobs: [
      { name: 'build', url: 'https://h/11', log: 'npm ERR! test failed' },
      { name: 'codecov', url: 'https://h/13', log: 'Coverage dropped\n-3%' },
    ] })
  })

  it('还有没跑完的算 running；没有检查时为 null', async () => {
    const make = (runs: unknown[]): Fetch => url => {
      const path = url.replace('https://api.github.com', '')
      if (path === '/repos/ft/app/issues/7') return reply({ number: 7, title: 't', state: 'open', html_url: 'https://github.com/ft/app/pull/7', body: '', pull_request: {} })
      if (path === '/repos/ft/app/pulls/7') return reply({ head: { sha: 'def' }, html_url: 'https://github.com/ft/app/pull/7' })
      if (path.startsWith('/repos/ft/app/commits/def/check-runs')) return reply({ check_runs: runs })
      return reply([])
    }
    expect((await new GithubClient('github.com', 't', make([{ id: 1, name: 'b', status: 'in_progress', conclusion: null, html_url: 'h' }])).thread('ft/app', true, 7)).pipeline).toMatchObject({ status: 'running', failedJobs: [] })
    expect((await new GithubClient('github.com', 't', make([])).thread('ft/app', true, 7)).pipeline).toBeNull()
  })
})

it('给模型的评论时间换成本机时区，同一时刻不因平台给的写法不同而不同', async () => {
  const comments = ['2026-12-23T23:00:00Z', '2026-12-24T07:00:00+08:00'].map(at => ({ author: 'a', at, body: '' }))
  const tool = gitReadTool(async () => ({ thread: async () => ({ title: '', state: '', url: '', description: '', comments }) }) as never)
  const view = await tool.execute({ thread: 'git:h:p#1' } as never, {} as never) as { comments: { at: string }[] }
  expect(view.comments.map(comment => comment.at)).toEqual(Array(2).fill(time(Date.UTC(2026, 11, 23, 23))))
})
