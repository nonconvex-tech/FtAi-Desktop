import { describe, expect, it, vi } from 'vitest'
import { createCallNotices, createPeerSharing, NOTICE_QUIET_MS, type PeerSharingPort } from '../packages/plugins/remote-control/src/client/react/peer-sharing'
import type { RemotePeerCall, RemotePeerTools } from '../packages/plugins/remote-control/src/client/host-types'

const text = { en: 'Notes', zh: '笔记' }
const call = (id: number, startedAt: number, extra: Partial<RemotePeerCall> = {}): RemotePeerCall =>
  ({ id, serverId: 'a', capabilityId: 'notes', label: text, title: text, summary: '', status: 'running', startedAt, finishedAt: null, ...extra })

describe('使用本机能力的提示', () => {
  it('订阅之前的调用不提示；宿主重启、编号从头来时也不把旧编号当新调用', () => {
    const notable = createCallNotices()
    expect(notable([call(4, 0)])).toEqual([])
    expect(notable([call(5, 10_000), call(4, 0)]).map(item => item.id)).toEqual([5])
    expect(notable([])).toEqual([])
    expect(notable([call(0, 20_000)]).map(item => item.id)).toEqual([0])
  })

  it('接连的调用合成一次，安静一段时间后再提示；不同设备、不同能力各算各的', () => {
    const notable = createCallNotices()
    notable([])
    const later = 3 * NOTICE_QUIET_MS
    const ids = (calls: RemotePeerCall[]) => notable(calls).map(item => item.id)
    expect(ids([call(2, 100), call(1, 0)])).toEqual([1])
    expect(ids([call(3, NOTICE_QUIET_MS)])).toEqual([])
    expect(ids([call(5, NOTICE_QUIET_MS, { capabilityId: 'calendar' }), call(4, NOTICE_QUIET_MS, { serverId: 'b' })])).toEqual([4, 5])
    expect(ids([call(6, later)])).toEqual([6])
  })

  it('没有授权而被拒的不提示', () => {
    const notable = createCallNotices()
    notable([])
    expect(notable([call(1, 0, { status: 'denied' })])).toEqual([])
  })
})

describe('共享设置', () => {
  const tools: RemotePeerTools = { capabilities: [], devices: [], calls: [] }
  function setup() {
    const answers: { resolve(): void, reject(error: Error): void }[] = []
    const port: PeerSharingPort = {
      watch: handler => { handler(tools); return () => {} },
      setShare: () => new Promise<void>((resolve, reject) => { answers.push({ resolve, reject }) }),
    }
    const sharing = createPeerSharing(vi.fn())
    return { sharing, answers, unbind: sharing.bind(port) }
  }

  it('保存失败留在弹窗里提示；换到另一台设备后迟到的结果不影响它', async () => {
    const { sharing, answers } = setup()
    sharing.open('a')
    const first = sharing.setShare('notes', true)
    expect(sharing.getSnapshot().saving).toBe('notes')
    answers[0]!.reject(new Error('not-connected'))
    await first
    expect(sharing.getSnapshot()).toMatchObject({ saving: null, failed: true })

    const late = sharing.setShare('notes', true)
    sharing.open('b')
    answers[1]!.reject(new Error('not-connected'))
    await late
    expect(sharing.getSnapshot()).toMatchObject({ serverId: 'b', saving: null, failed: false })
  })

  it('宿主断开后不再显示旧的授权状态', () => {
    const { sharing, unbind } = setup()
    expect(sharing.getSnapshot().tools).toBe(tools)
    unbind()
    expect(sharing.getSnapshot().tools).toBeNull()
  })
})
