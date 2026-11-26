import { beforeEach, expect, it, vi } from 'vitest'
import { createReactRenderer } from '@/lib/react-renderer'

const roots = vi.hoisted(() => [] as { render: ReturnType<typeof vi.fn>; unmount: ReturnType<typeof vi.fn> }[])
const failure = vi.hoisted(() => ({ stage: '' as 'create' | 'render' | '', error: new Error('root failure') }))
vi.mock('react-dom/client', () => ({
  createRoot: () => {
    if (failure.stage === 'create') throw failure.error
    const root = { render: vi.fn(() => { if (failure.stage === 'render') throw failure.error }), unmount: vi.fn() }
    roots.push(root)
    return root
  },
}))
beforeEach(() => { roots.length = 0; failure.stage = '' })

it('重挂先释放旧根，旧调用方迟到的清理不影响新根', () => {
  const disposers: ReturnType<typeof vi.fn>[] = []
  const renderer = createReactRenderer(() => {
    const dispose = vi.fn()
    disposers.push(dispose)
    return { content: null, dispose }
  })
  const container = {} as HTMLElement
  const oldUnmount = renderer.mount(container)
  const newUnmount = renderer.mount(container)
  expect(roots[0]?.unmount).toHaveBeenCalledTimes(1)
  expect(disposers[0]).toHaveBeenCalledTimes(1)
  oldUnmount()
  expect(roots[1]?.unmount).not.toHaveBeenCalled()
  newUnmount()
  newUnmount()
  renderer.dispose()
  expect(roots[1]?.unmount).toHaveBeenCalledTimes(1)
  expect(disposers[1]).toHaveBeenCalledTimes(1)
})

it.each(['create', 'render'] as const)('React %s 失败时释放已创建的应用实例', stage => {
  const dispose = vi.fn()
  const renderer = createReactRenderer(() => ({ content: null, dispose }))
  failure.stage = stage
  expect(() => renderer.mount({} as HTMLElement)).toThrow(failure.error)
  expect(dispose).toHaveBeenCalledTimes(1)
  renderer.dispose()
  expect(dispose).toHaveBeenCalledTimes(1)
})

it('插件撤销释放根，之后调用 mount 返回的清理仍然安全', () => {
  const dispose = vi.fn()
  const renderer = createReactRenderer(() => ({ content: null, dispose }))
  const unmount = renderer.mount({} as HTMLElement)
  renderer.dispose()
  unmount()
  expect(roots[0]?.unmount).toHaveBeenCalledTimes(1)
  expect(dispose).toHaveBeenCalledTimes(1)
})

it('插件撤销后迟到的 mount 不再创建根或业务实例', () => {
  const createMount = vi.fn(() => ({ content: null, dispose: vi.fn() }))
  const renderer = createReactRenderer(createMount)
  renderer.dispose()
  renderer.mount({} as HTMLElement)()
  expect(roots).toEqual([])
  expect(createMount).not.toHaveBeenCalled()
})
