import { expect, test, vi } from "vitest";

/**
 * 加过的远程设备存在本机偏好里（services/rust/remote-devices.ts）：读不出来时不当作没加过，读成功之前不许改；改动先写盘，
 * 写成功了才改内存。偏好换成可以让它失败的桩；连接换成永远连不上的桩，只看清单。模块状态在用例间共用，按顺序往下走。
 */
const prefs = vi.hoisted(() => ({
  value: [{ serverId: "d1", name: "build-01", os: "linux" }] as unknown,
  readFailures: 1,
  writeFailures: 0,
  writes: 0,
}));

vi.mock("@/services/impl/persistence.service.electron", () => ({
  persistenceServiceElectron: {
    get: vi.fn(async (_key: string, _fallback: unknown, options?: { requireDesktopCommit?: boolean }) => {
      expect(options?.requireDesktopCommit).toBe(true);
      if (prefs.readFailures > 0) {
        prefs.readFailures--;
        throw new Error("persistence_read_failed");
      }
      return structuredClone(prefs.value);
    }),
    set: vi.fn(async (_key: string, value: unknown, options?: { requireDesktopCommit?: boolean }) => {
      expect(options?.requireDesktopCommit).toBe(true);
      if (prefs.writeFailures > 0) {
        prefs.writeFailures--;
        throw new Error("persistence_write_failed");
      }
      // 写盘要花时间：并发的两次改动若不排队，后写的会盖掉先写的
      await new Promise((resolve) => setTimeout(resolve, 5));
      prefs.value = structuredClone(value);
      prefs.writes++;
    }),
  },
}));

vi.mock("@/services/rust/rust-client", async (original) => ({
  ...(await original<typeof import("@/services/rust/rust-client")>()),
  rustStream: () => new Promise<void>(() => {}),
  rustRequest: async () => null,
  rustWatch: () => () => {},
  pause: () => Promise.resolve(),
  useRemoteTransport: () => {},
}));

const { remoteDeviceService } = await import("@/services/rust/remote-devices");

let latest: { devices: string[]; loadFailed: boolean } = { devices: [], loadFailed: false };
remoteDeviceService.onChanged((devices, loadFailed) => { latest = { devices: devices.map((device) => device.serverId), loadFailed }; });
remoteDeviceService.setAvailable(true);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const saved = () => (prefs.value as { serverId: string }[]).map((device) => device.serverId);
const device = (serverId: string) => ({ serverId, name: serverId, os: "linux" });

test("an unreadable list is reported, refuses changes instead of overwriting the saved devices, and a retry brings them back", async () => {
  await settle();
  expect(latest).toEqual({ devices: [], loadFailed: true });
  // 读失败时添加不能把只含新设备的清单写回去：读失败的那次之后会重读，这里让重读也失败
  prefs.readFailures = 1;
  await expect(remoteDeviceService.add(device("d2"))).rejects.toThrow("persistence_read_failed");
  expect(saved()).toEqual(["d1"]);
  expect(prefs.writes).toBe(0);

  remoteDeviceService.reload();
  await settle();
  expect(latest).toEqual({ devices: ["d1"], loadFailed: false });
});

test("a failed write changes nothing; a successful one updates the list", async () => {
  prefs.writeFailures = 1;
  await expect(remoteDeviceService.add(device("d2"))).rejects.toThrow("persistence_write_failed");
  expect(latest.devices).toEqual(["d1"]);
  expect(saved()).toEqual(["d1"]);

  await remoteDeviceService.add(device("d2"));
  expect(latest.devices).toEqual(["d1", "d2"]);
  expect(saved()).toEqual(["d1", "d2"]);

  prefs.writeFailures = 1;
  await expect(remoteDeviceService.remove("d1")).rejects.toThrow("persistence_write_failed");
  expect(latest.devices).toEqual(["d1", "d2"]);
  await remoteDeviceService.remove("d1");
  expect(latest.devices).toEqual(["d2"]);
  expect(saved()).toEqual(["d2"]);
});

test("concurrent changes are written one after another, so neither is lost", async () => {
  await Promise.all([remoteDeviceService.add(device("d3")), remoteDeviceService.add(device("d4")), remoteDeviceService.remove("d2")]);
  expect(saved()).toEqual(["d3", "d4"]);
  expect(latest.devices).toEqual(["d3", "d4"]);
});
