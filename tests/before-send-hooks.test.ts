import { expect, it, vi } from "vitest";
import { composerPrimaryAction, runBeforeSendHooks, type BeforeSendHook } from "@/lib/before-send";

/** 插件的发送钩子按注册顺序逐个等待；fail-closed：抛错或返回别的值按 failed 处理，中止时立即返回 cancel。 */
const request = { session: { sessionId: "s1", isNew: true, isSideChat: false }, kind: "send" as const };

function hookOf(id: string, beforeSend: BeforeSendHook["beforeSend"]): BeforeSendHook {
  return { id, beforeSend };
}

it("按顺序执行，全部放行才放行；一个取消就停，后面的不再执行", async () => {
  const order: string[] = [];
  const later = vi.fn(async () => "proceed" as const);
  const hooks = [
    hookOf("a", async () => { order.push("a"); return "proceed"; }),
    hookOf("b", async () => { order.push("b"); return "cancel"; }),
    hookOf("c", later),
  ];
  expect(await runBeforeSendHooks(hooks, request, new AbortController().signal, vi.fn())).toBe("cancel");
  expect(order).toEqual(["a", "b"]);
  expect(later).not.toHaveBeenCalled();
  expect(await runBeforeSendHooks([hooks[0]!], request, new AbortController().signal, vi.fn())).toBe("proceed");
});

it("抛错（含同步抛错）或返回别的值时报 failed，并交给 onError", async () => {
  const onError = vi.fn();
  expect(await runBeforeSendHooks([hookOf("a", () => { throw new Error("sync"); })], request, new AbortController().signal, onError)).toBe("failed");
  expect(await runBeforeSendHooks([hookOf("b", async () => "maybe" as never)], request, new AbortController().signal, onError)).toBe("failed");
  expect(onError.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
});

it("中止时立即返回 cancel，不等钩子；中止后钩子再出错也不算 failed", async () => {
  const controller = new AbortController();
  const onError = vi.fn();
  let fail!: (error: Error) => void;
  const running = runBeforeSendHooks([hookOf("a", () => new Promise((_, reject) => { fail = reject; }))], request, controller.signal, onError);
  controller.abort();
  expect(await running).toBe("cancel");
  fail(new Error("late"));
  await Promise.resolve();
  expect(onError).not.toHaveBeenCalled();
});

it("主按钮：等待放行时是取消等待，运行中且输入框是空的是停止，其余是发送", () => {
  expect(composerPrimaryAction({ preparing: true, streaming: true, hasPayload: true })).toBe("cancelPreparing");
  expect(composerPrimaryAction({ preparing: false, streaming: true, hasPayload: false })).toBe("stop");
  expect(composerPrimaryAction({ preparing: false, streaming: true, hasPayload: true })).toBe("send");
  expect(composerPrimaryAction({ preparing: false, streaming: false, hasPayload: false })).toBe("send");
});
