import { beforeEach, expect, test, vi } from "vitest";
import type { ChatInteractionRequest } from "@/services/chat.service";

/**
 * 远程设备上的审批与提问（docs/rust-host/remote-control.md「桌面控制端路由与边界」）：答复送不到时这次请求还记着，界面放回卡片可以再答；
 * 设备撤掉时它名下待答的请求当成已撤回，卡片不再挂着。宿主连接与设备清单换成桩。
 */
const host = vi.hoisted(() => ({
  pushes: new Map<string | undefined, (item: unknown) => void>(),
  devices: [] as ((device: string) => () => void)[],
  fail: false,
  calls: [] as { method: string; params: unknown; device: string | undefined }[],
}));

vi.mock("@/services/rust/rust-client", async (original) => ({
  ...(await original<object>()),
  rustRequest: async (method: string, params: unknown, _signal: unknown, device?: string) => {
    host.calls.push({ method, params, device });
    if (host.fail) throw new Error("disconnected");
    return null;
  },
  rustWatch: (method: string, _params: unknown, onItem: (item: unknown) => void, device?: string) => {
    if (method === "interactions.watch") host.pushes.set(device, onItem);
    return () => { host.pushes.delete(device); };
  },
}));

vi.mock("@/services/rust/remote-devices", async (original) => ({
  ...(await original<object>()),
  onEachDevice: (start: (device: string) => () => void) => { host.devices.push(start); return () => {}; },
}));

const { chatServiceRust: chat } = await import("@/services/rust/chat.service.rust");
const cards: ChatInteractionRequest[] = [];
const resolved: string[] = [];
chat.onInteractionRequest((request) => cards.push(request));
chat.onInteractionResolved((id) => resolved.push(id));

beforeEach(() => {
  cards.length = 0;
  resolved.length = 0;
  host.calls.length = 0;
  host.fail = false;
});

test("答复送不到时请求还在，再答照常发到那台设备", async () => {
  const stop = host.devices[0]!("d1");
  host.pushes.get("d1")!({ type: "question", id: "q1", sessionId: "s", questions: [{ id: "a", header: "H", question: "Q", options: [], isOther: true, isSecret: false, isMultiSelect: false }] });
  const id = cards[0]!.id;
  host.fail = true;
  await expect(chat.answerQuestion(id, null)).rejects.toThrow();
  host.fail = false;
  await chat.answerQuestion(id, null);
  expect(host.calls.map((call) => [call.method, call.device])).toEqual([["question.answer", "d1"], ["question.answer", "d1"]]);
  // 送达之后不再答第二次
  await chat.answerQuestion(id, null);
  expect(host.calls).toHaveLength(2);
  stop();
});

test("设备撤掉：它名下待答的审批与提问当成已撤回，别的设备的不动", async () => {
  const stopOne = host.devices[0]!("d1");
  const stopTwo = host.devices[0]!("d2");
  host.pushes.get("d1")!({ type: "approval", id: "a1", sessionId: "s", toolName: "exec", kind: "commandExecution", command: "ls" });
  host.pushes.get("d2")!({ type: "approval", id: "a2", sessionId: "t", toolName: "exec", kind: "commandExecution", command: "ls" });
  await vi.waitFor(() => expect(cards).toHaveLength(2));
  const [one, two] = cards;
  stopOne();
  expect(resolved).toEqual([one!.id]);
  expect(resolved).not.toContain(two!.id);
  stopTwo();
});
