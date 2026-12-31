import { expect, it } from 'vitest'
import { stampedMessageIds } from '../packages/client/app/src/client/lib/time'

it('每条消息都写时间，回答提问的回复与同一轮接着说的不重复写', () => {
  const message = (id: string, role: string, turnId: string) => ({ id, role, turnId })
  expect([...stampedMessageIds([
    message('ask', 'user', '1'), message('note', 'system', '1'), message('answer', 'assistant', '1'), message('more', 'assistant', '1'),
    message('news', 'assistant', '2'), message('news2', 'assistant', '3'), message('ask2', 'user', '4'),
  ])]).toEqual(['ask', 'news', 'news2', 'ask2'])
})
