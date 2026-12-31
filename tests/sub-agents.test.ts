import { describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import type { SessionEvent } from "@/services/rust/session-events";
import type { BackgroundState, SubAgentService } from "@/services/sub-agent.service";
import { ownEvents, terminalStatus } from "@/services/rust/sub-agent.service.rust";
import { createSubAgents } from "@/stores/react/sub-agents";
import type { ReactWorkspace } from "@/stores/react/workspace";
import type { Message } from "@/types";

// 测试只构造读取到的字段；类型见 services/rust/session-events.ts
function event(seq: number, type: string, data: unknown = {}): SessionEvent {
  return { type, seq, time: seq, data } as unknown as SessionEvent;
}

describe("子 agent 自己的事件与终态分类", () => {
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

  it("按描述符之后的最后一轮 turn/end 精确区分 completed / failed / stopped", () => {
    expect(terminalStatus([
      event(1, "subagent/descriptor", { version: 3 }),
      event(2, "turn/start", { turn: 1 }),
      event(3, "turn/end", { turn: 1, reason: { kind: "completed" } }),
    ])).toBe("completed");

    expect(terminalStatus([
      event(1, "subagent/descriptor", { version: 3 }),
      event(2, "turn/start", { turn: 1 }),
      event(3, "turn/end", { turn: 1, reason: { kind: "error", error: { code: "QUOTA" } } }),
    ])).toBe("failed");

    expect(terminalStatus([
      event(1, "subagent/descriptor", { version: 3 }),
      event(2, "turn/start", { turn: 1 }),
      event(3, "turn/end", { turn: 1, reason: { kind: "aborted", by: "user" } }),
    ])).toBe("stopped");

    // 失败后恢复并正常完成：以最新一轮为准
    expect(terminalStatus([
      event(1, "subagent/descriptor", { version: 3 }),
      event(2, "turn/start", { turn: 1 }),
      event(3, "turn/end", { turn: 1, reason: { kind: "error" } }),
      event(4, "turn/start", { turn: 2 }),
      event(5, "turn/end", { turn: 2, reason: { kind: "completed" } }),
    ])).toBe("completed");
  });
});

describe("createSubAgents 轻量后台订阅与防重入控制", () => {
  function makeWorkspace(currentSessionId: string | null) {
    const store = createStore(() => ({ currentSessionId }));
    return { store } as unknown as ReactWorkspace;
  }

  it("retainBackground 按会话引用计数共享单条订阅，全释放后自动退订清理", () => {
    const disposeSpy = vi.fn();
    let push: ((state: BackgroundState) => void) | undefined;
    const watchBackground = vi.fn((_sessionId: string, handler: (state: BackgroundState) => void) => {
      push = handler;
      handler({ autoWakePaused: null, runningJobs: [] });
      return disposeSpy;
    });
    const service: SubAgentService = {
      watchStatus: () => () => {},
      watchSession: () => () => {},
      watchBackground,
    };
    const subAgents = createSubAgents(makeWorkspace("s1"), service);
    const releaseA = subAgents.retainBackground("s1");
    const releaseB = subAgents.retainBackground("s1");
    expect(watchBackground).toHaveBeenCalledTimes(1);

    push?.({
      autoWakePaused: "user",
      runningJobs: [{ id: "bash-1", kind: "bash", label: "pnpm test", startedAt: 100 }],
    });
    expect(subAgents.store.getState().backgrounds.get("s1")?.autoWakePaused).toBe("user");
    expect(subAgents.store.getState().backgrounds.get("s1")?.runningJobs).toHaveLength(1);

    releaseA();
    expect(disposeSpy).not.toHaveBeenCalled();
    releaseB();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(subAgents.store.getState().backgrounds.has("s1")).toBe(false);
    subAgents.dispose();
  });

  it("stop / stopAll / resume / killJob 执行期间防重入，结束后释放 busyKeys", async () => {
    let resolveStop!: (value: boolean) => void;
    const stop = vi.fn(() => new Promise<boolean>((resolve) => { resolveStop = resolve; }));
    const service: SubAgentService = {
      watchStatus: () => () => {},
      watchSession: () => () => {},
      stop,
    };
    const subAgents = createSubAgents(makeWorkspace("s1"), service);
    const first = subAgents.stop("s1", "child-1");
    const second = subAgents.stop("s1", "child-1");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(subAgents.store.getState().busyKeys.has("agent:child-1")).toBe(true);
    expect(await second).toBe(false);

    resolveStop(true);
    expect(await first).toBe(true);
    expect(subAgents.store.getState().busyKeys.has("agent:child-1")).toBe(false);
    subAgents.dispose();
  });

  it("恢复子 Agent 先让主对话换到可用的模型，换好之后才请求恢复", async () => {
    const steps: string[] = [];
    const workspace = {
      ...makeWorkspace("s1"),
      commitModel: async (id: string) => {
        await Promise.resolve();
        steps.push(`commit:${id}`);
        return true;
      },
    } as unknown as ReactWorkspace;
    const service: SubAgentService = {
      watchStatus: () => () => {},
      watchSession: () => () => {},
      resume: async (parentId) => {
        steps.push(`resume:${parentId}`);
        return [{ sessionId: "child-1", status: "resumed" }];
      },
    };
    const subAgents = createSubAgents(workspace, service);
    expect(await subAgents.resume("s1", ["child-1"])).toEqual([{ sessionId: "child-1", status: "resumed" }]);
    expect(steps).toEqual(["commit:s1", "resume:s1"]);
    subAgents.dispose();
  });

  it("moveParent 同步迁移所有保留在新会话消息里的子面板归属", () => {
    const service: SubAgentService = {
      watchStatus: () => () => {},
      watchSession: () => () => {},
    };
    const subAgents = createSubAgents(makeWorkspace("old"), service);
    subAgents.open({ parentId: "old", sessionId: "c1", cwd: "/w", label: "A" });
    subAgents.open({ parentId: "old", sessionId: "c2", cwd: "/w", label: "B" });

    const inheritedMessages: Message[] = [
      {
        id: "m1",
        role: "assistant",
        blocks: [
          { type: "subagent", sessionId: "c1", label: "A" },
          { type: "subagent", sessionId: "c2", label: "B" },
        ],
      } as unknown as Message,
    ];
    subAgents.moveParent("old", "new", inheritedMessages);
    expect(subAgents.store.getState().panels.get("c1")?.parentId).toBe("new");
    expect(subAgents.store.getState().panels.get("c2")?.parentId).toBe("new");
    expect(subAgents.store.getState().panel?.parentId).toBe("new");
    subAgents.dispose();
  });
});
