import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionEvent } from "@/services/rust/session-events";
import { ownEvents } from "@/services/rust/sub-agent.service.rust";
import {panelsFixture} from "./helpers/react-panels";

// 测试只构造读取到的字段；类型见 services/rust/session-events.ts
function event(seq: number, type: string, data: unknown = {}): SessionEvent {
  return { type, seq, time: seq, data } as unknown as SessionEvent;
}

describe("子 agent 自己的事件", () => {
  it("分叉建出的子 agent 去掉继承的父会话历史，以最后一个继承标记为界", () => {
    const events = [
      event(0, "turn/start"),
      event(1, "session/end-seed", { inherited: true }),
      event(2, "turn/start"),
      event(3, "session/end-seed", { inherited: true }),
      event(4, "user/message"),
      event(5, "turn/end"),
    ];
    expect(ownEvents(events).map((item) => item.seq)).toEqual([4, 5]);
  });

  it("新建的子 agent 没有继承标记，全部是它自己的", () => {
    const events = [event(0, "session/end-seed"), event(1, "user/message")];
    expect(ownEvents(events)).toEqual(events);
  });
});

const cleanup:(()=>void)[]=[]
afterEach(()=>{cleanup.splice(0).reverse().forEach(f=>f());vi.unstubAllGlobals()})
it('子会话按 id 去重，旧 app-server 线程标签不恢复，快照保留名字',async()=>{const f=await panelsFixture(cleanup,{scopes:{'chat:a':{tabs:[{kind:'subAgent',sessionId:'child',label:'查资料'},{kind:'subAgent',sessionId:'child',label:'查资料'},{kind:'subAgent',threadId:'thread-1',agentPath:'/root/worker'}],activeIndex:0}}});expect(f.panels.current().side).toHaveLength(1);expect(f.panels.current().side[0]).toMatchObject({kind:'subAgent',sessionId:'child',label:'查资料'});f.panels.persist();expect(f.prefs.writeScopes.mock.calls.at(-1)![0]['chat:a'].tabs).toEqual([{kind:'subAgent',sessionId:'child',label:'查资料'}])})
