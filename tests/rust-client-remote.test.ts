import { expect, test, vi } from "vitest";

/**
 * 宿主连接按会话、项目转到远程设备（services/rust/rust-client.ts 与 placement.ts）：登记在远程设备上的会话、项目，带它们 id 的
 * 调用交给装上的远程连接，显式给出设备的也是；没登记的走本机（这里不连本机，只看没交给远程）。
 */
vi.mock("../packages/client/app/src/client/lib/ipc", () => ({ call: vi.fn(() => new Promise(() => {})) }));

const client = await import("@/services/rust/rust-client");
const placement = await import("@/services/rust/placement");

test("calls on sessions and projects placed on a device, or given a device, go to that device", async () => {
  const calls: { device: string; method: string; params: unknown }[] = [];
  client.useRemoteTransport({
    async invoke(device, method, params, onItem) {
      calls.push({ device, method, params });
      onItem?.({ type: "status" });
      return "ok";
    },
  });
  placement.placeSession("s-remote", "d1");
  placement.placeProject("w-remote", "d2");
  expect(await client.rustRequest("session.prompt", { sessionId: "s-remote" })).toBe("ok");
  expect(await client.rustRequest("workspace.rename", { workspaceId: "w-remote", title: "x" })).toBe("ok");
  const items: unknown[] = [];
  await client.rustStream("catalog.watch", null, (item) => items.push(item), undefined, "d3");
  expect(calls).toEqual([
    { device: "d1", method: "session.prompt", params: { sessionId: "s-remote" } },
    { device: "d2", method: "workspace.rename", params: { workspaceId: "w-remote", title: "x" } },
    { device: "d3", method: "catalog.watch", params: null },
  ]);
  expect(items).toEqual([{ type: "status" }]);

  // 本机的会话不交给远程（本机连接在这里取不到地址，一直等着）
  void client.rustRequest("session.prompt", { sessionId: "s-local" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(calls).toHaveLength(3);
  client.releaseRustClient();
});
