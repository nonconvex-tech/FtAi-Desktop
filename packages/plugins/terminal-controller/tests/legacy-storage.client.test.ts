// @vitest-environment jsdom
/** 0.12 与 0.13.0 存下的终端记录在激活时搬到新前缀下。 */
import { afterEach, expect, it } from 'vitest'
import type { SessionId, WebTerminalId } from '../src/client/model.ts'
import { TerminalBindings } from '../src/client/bindings.ts'
import { migrateLegacyStorage } from '../src/client/legacy-storage.ts'
import { preferredShell } from '../src/client/shell-preference.ts'

afterEach(() => { localStorage.clear() })

it('moves legacy records under the new prefix without overwriting newer ones', () => {
  const bindings = new TerminalBindings()
  bindings.set('session' as SessionId, 'content', 'current' as WebTerminalId)
  const [current] = Object.keys(localStorage)
  localStorage.setItem(current!.replace(/^ftai\./u, 'dsh.'), JSON.stringify('stale'))
  localStorage.setItem('dsh.terminal.shell', '/bin/zsh')
  localStorage.setItem('unrelated', 'kept')
  migrateLegacyStorage()
  expect(Object.keys(localStorage).filter(key => key.startsWith('dsh.'))).toEqual([])
  expect(preferredShell()).toBe('/bin/zsh')
  expect(new TerminalBindings().get('session' as SessionId, 'content')).toBe('current')
  expect(localStorage.getItem('unrelated')).toBe('kept')
})
