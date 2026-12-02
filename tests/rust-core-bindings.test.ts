import { beforeEach, expect, it, vi } from "vitest";

/**
 * 服务层接 Rust 宿主的核心插件（services/rust/files.rust.ts、git.rust.ts、memory.rust.ts、personalization.rust.ts）：宿主连接换成桩，核对 0.12 的位置参数按名字传给
 * 宿主协议的方法，收一个参数对象的原样传，读出的 base64 解回字节。
 */
const host = vi.hoisted(() => ({
  request: vi.fn<(method: string, params?: unknown, signal?: AbortSignal) => Promise<unknown>>(),
  stream: vi.fn<(method: string, params: unknown, onItem: (item: unknown) => void, signal?: AbortSignal) => Promise<void>>(),
}));
vi.mock("@/services/rust/rust-client", async (original) => ({
  ...(await original<object>()),
  rustRequest: host.request,
  rustStream: host.stream,
}));

const { ftaiFiles } = await import("@/services/rust/files.rust");

beforeEach(() => {
  host.request.mockReset();
  host.stream.mockReset();
});

it("读出的 base64 解回字节", async () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 255]);
  host.request.mockResolvedValueOnce({ data: Buffer.from(bytes).toString("base64") });
  const { data } = await ftaiFiles.read("/repo/a.bin");
  expect(host.request).toHaveBeenCalledWith("ftaiFiles.read", { path: "/repo/a.bin" });
  expect(data).toBeInstanceOf(Uint8Array);
  expect([...data]).toEqual([...bytes]);
});
