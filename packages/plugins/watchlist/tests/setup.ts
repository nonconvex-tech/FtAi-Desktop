/** 界面一半的单测里把应用的公开入口换成替身（它只有声明，运行时由应用给出）；宿主一半的单测不引用它。 */
import { vi } from 'vitest'

vi.mock('@ftai/plugin-sdk/app', () => import('./app-stub.ts'))
vi.mock('@ftai/plugin-sdk-internal/app', () => ({
  track: vi.fn(),
  useAccount: () => ({ user: null, internal: false, updateSignature: vi.fn(), signIn: vi.fn() }),
}))
