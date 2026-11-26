import { describe, expect, it, vi } from "vitest";
import { createAppMethods } from "../apps/electron/main/browser/external/methods";
import channels from "../apps/browser-extension/channels.json";
import { ExternalBrowserRpc } from "@shared/browser/external/rpc";

// 当前协议是 8（Chrome 上传加了 DOM.setFileInputFiles 时升到 7）
const base = { protocolVersion: 8, extensionVersion: "0.1.0", instanceId: "test-instance", browser: { name: "Chrome", version: "140" } };
function app(channel: "dev" | "production" = "dev") {
  const options = { channel, appVersion: "test", onHandshake: vi.fn(), onMismatch: vi.fn() };
  return { ...options, handshake: createAppMethods(options).handshake };
}

describe("握手顺序：先版本，再身份，再档位", () => {
  // 当前是 8：1～7 是旧版本，9 是更新的版本
  it.each([1, 2, 3, 4, 5, 6, 7, 9])("协议 %s 缺扩展 ID 仍优先得到版本错误", version => {
    const f = app();
    expect(() => f.handshake({ ...base, protocolVersion: version })).toThrow(expect.objectContaining({
      code: "protocol_version_mismatch", params: { appProtocolVersion: 8, extensionProtocolVersion: version },
    }));
    expect(f.onMismatch).toHaveBeenCalledExactlyOnceWith(version);
    expect(f.onHandshake).not.toHaveBeenCalled();
  });
  it.each([undefined, "", null, 42])("版本相同但 ID 为 %j 返回参数错误，不进入成功握手", extensionId => {
    const f = app();
    expect(() => f.handshake({ ...base, extensionId })).toThrow(expect.objectContaining({ code: "invalid_params" }));
    expect(f.onHandshake).not.toHaveBeenCalled();
    expect(f.onMismatch).not.toHaveBeenCalled();
  });
  it.each(["dev", "production"] as const)("%s 只接受当前档位，拒绝另一档与未知 ID", channel => {
    const f = app(channel);
    const other = channel === "dev" ? "production" : "dev";
    expect(f.handshake({ ...base, extensionId: channels[channel].extensionId })).toEqual({ protocolVersion: 8, appVersion: "test" });
    expect(f.onHandshake).toHaveBeenCalledWith(expect.objectContaining({ extensionId: channels[channel].extensionId }));
    f.onHandshake.mockClear();
    for (const extensionId of [channels[other].extensionId, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]) {
      expect(() => f.handshake({ ...base, extensionId })).toThrow(expect.objectContaining({ code: "extension_channel_mismatch" }));
    }
    expect(f.onHandshake).not.toHaveBeenCalled();
    expect(f.onMismatch).not.toHaveBeenCalled();
  });
});

it("异档错误经过双端 RPC 解码后仍是 extension_channel_mismatch", async () => {
  const client = new ExternalBrowserRpc(message => { void server.receive(message); }, "ext", {});
  const server = new ExternalBrowserRpc(message => { void client.receive(message); }, "app", createAppMethods({
    channel: "dev", appVersion: "test", onHandshake: () => {},
  }));
  try {
    await expect(client.request("handshake", { ...base, extensionId: channels.production.extensionId }))
      .rejects.toMatchObject({ code: "extension_channel_mismatch" });
  } finally { client.close(); server.close(); }
});
