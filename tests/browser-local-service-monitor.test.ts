import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LIST_INTERVAL_MS,
  LocalServiceMonitor,
} from "../apps/electron/main/browser/browser-local-service-monitor";
import type {
  ListeningSocket,
  ListingSource,
  ProcessInfo,
} from "../apps/electron/main/browser/browser-local-services";
import type {
  LocalServiceScheme,
  LocalServicesSnapshot,
} from "@shared/browser/browser-local-services";

const sockets = (...items: Array<[number, number]>): ListeningSocket[] => (
  items.map(([pid, port]) => ({ pid, port, host: "127.0.0.1", processName: `p${pid}` }))
);

/** 测试里当作宿主：默认每个进程都是它的后代，因而都算本应用的。 */
const HOST = 1000;

const ownedByHost = (pid: number): ProcessInfo => ({
  processName: null,
  startedAtMs: pid * 1000,
  ancestors: [HOST],
  hostMarker: null,
});

function createSource(
  listings: ListeningSocket[][] | (() => Promise<ListeningSocket[]>),
  describe: (pid: number) => ProcessInfo = ownedByHost,
) {
  let index = 0;
  const listSockets = vi.fn(typeof listings === "function"
    ? listings
    : async () => listings[Math.min(index++, listings.length - 1)]!);
  const describeProcesses = vi.fn(async (pids: number[]) => new Map<number, ProcessInfo>(
    pids.map((pid) => [pid, describe(pid)]),
  ));
  const source: ListingSource = { listSockets, describeProcesses };
  return { source, listSockets, describeProcesses };
}

const httpProbe = async (): Promise<LocalServiceScheme | null> => "http";
const ports = (snapshot: LocalServicesSnapshot) => snapshot.services.map((s) => s.port);
const snapshotListener = () => vi.fn((_snapshot: LocalServicesSnapshot) => {});

/** 推送有 100ms 合并窗口，等它过去 */
const settle = () => vi.advanceTimersByTimeAsync(150);

describe("LocalServiceMonitor", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("订阅即启动循环并推送快照；没有变化不重复推送；退订后停下", async () => {
    const { source, listSockets } = createSource([sockets([1, 3000])]);
    const monitor = new LocalServiceMonitor({ source, probe: httpProbe, hostPid: HOST });
    const listener = snapshotListener();

    const { snapshot, unsubscribe } = monitor.subscribe(listener);
    expect(snapshot.scannedAtMs).toBeNull();
    await settle();
    expect(listSockets).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(ports(listener.mock.lastCall![0])).toEqual([3000]);

    await vi.advanceTimersByTimeAsync(LIST_INTERVAL_MS * 3);
    expect(listSockets).toHaveBeenCalledTimes(4);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    await vi.advanceTimersByTimeAsync(LIST_INTERVAL_MS * 5);
    expect(listSockets).toHaveBeenCalledTimes(4);
  });

  it("多个订阅者共用一条循环，都收到推送；最后一个退订才停", async () => {
    const { source, listSockets } = createSource([sockets([1, 3000])]);
    const monitor = new LocalServiceMonitor({ source, probe: httpProbe, hostPid: HOST });
    const first = snapshotListener();
    const second = snapshotListener();
    const a = monitor.subscribe(first);
    const b = monitor.subscribe(second);
    await settle();
    expect(listSockets).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);

    a.unsubscribe();
    await vi.advanceTimersByTimeAsync(LIST_INTERVAL_MS);
    expect(listSockets).toHaveBeenCalledTimes(2);
    b.unsubscribe();
    await vi.advanceTimersByTimeAsync(LIST_INTERVAL_MS);
    expect(listSockets).toHaveBeenCalledTimes(2);
  });

  it("快的端口先进快照，不等慢的探测", async () => {
    let resolveSlow: (scheme: LocalServiceScheme) => void = () => {};
    const probe = vi.fn((_host: string, port: number) => (
      port === 4000
        ? new Promise<LocalServiceScheme | null>((resolve) => { resolveSlow = resolve; })
        : Promise.resolve<LocalServiceScheme | null>("http")
    ));
    const { source } = createSource([sockets([1, 3000], [2, 4000])]);
    const monitor = new LocalServiceMonitor({ source, probe, hostPid: HOST });
    const listener = snapshotListener();
    monitor.subscribe(listener);
    await settle();
    expect(ports(listener.mock.lastCall![0])).toEqual([3000]);

    resolveSlow("http");
    await settle();
    // 启动时间倒序：pid 2 更晚
    expect(ports(listener.mock.lastCall![0])).toEqual([4000, 3000]);
  });

  it("探测失败按 2/4/8/16s 退避，之后每 30s 一次", async () => {
    const times: number[] = [];
    const probe = vi.fn(async () => {
      times.push(Date.now());
      return null;
    });
    const { source } = createSource([sockets([1, 5000])]);
    const monitor = new LocalServiceMonitor({ source, probe, hostPid: HOST });
    const start = Date.now();
    monitor.subscribe(vi.fn());
    await vi.advanceTimersByTimeAsync(100_000);
    expect(times.map((time) => time - start)).toEqual([0, 2000, 6000, 14_000, 30_000, 60_000, 90_000]);
  });

  it("同时探测的端口不超过 8 个", async () => {
    const probe = vi.fn(() => new Promise<LocalServiceScheme | null>(() => {}));
    const many = sockets(...Array.from({ length: 20 }, (_, i): [number, number] => [i + 1, 3000 + i]));
    const { source } = createSource([many]);
    const monitor = new LocalServiceMonitor({ source, probe, hostPid: HOST });
    monitor.subscribe(vi.fn());
    await vi.advanceTimersByTimeAsync(LIST_INTERVAL_MS * 3);
    expect(probe).toHaveBeenCalledTimes(8);
  });

  it("端口消失立即移除；持有进程变化重新探测", async () => {
    const probe = vi.fn(httpProbe);
    const { source } = createSource([
      sockets([1, 3000]),
      sockets([1, 3000]),
      [],
      sockets([9, 3000]),
    ]);
    const monitor = new LocalServiceMonitor({ source, probe, hostPid: HOST });
    const listener = snapshotListener();
    monitor.subscribe(listener);
    await settle();
    expect(listener.mock.lastCall![0].services.map((s) => s.pid)).toEqual([1]);
    expect(probe).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(LIST_INTERVAL_MS * 2);
    expect(ports(listener.mock.lastCall![0])).toEqual([]);

    await vi.advanceTimersByTimeAsync(LIST_INTERVAL_MS);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(listener.mock.lastCall![0].services.map((s) => s.pid)).toEqual([9]);
  });

  it("只对新出现的 pid 查一次进程信息", async () => {
    const { source, describeProcesses } = createSource([
      sockets([1, 3000]),
      sockets([1, 3000]),
      sockets([1, 3000], [2, 4000]),
    ]);
    const monitor = new LocalServiceMonitor({ source, probe: httpProbe, hostPid: HOST });
    monitor.subscribe(vi.fn());
    await vi.advanceTimersByTimeAsync(LIST_INTERVAL_MS * 2 + 150);
    expect(describeProcesses.mock.calls.map(([pids]) => pids)).toEqual([[1], [2]]);
  });

  it("枚举失败：标记 unavailable、保留上次列表，按 5/10/20s 退避后每 60s 重试", async () => {
    const times: number[] = [];
    let calls = 0;
    const { source } = createSource(async () => {
      times.push(Date.now());
      if (calls++ === 0) return sockets([1, 3000]);
      throw new Error("lsof: command not found");
    });
    const monitor = new LocalServiceMonitor({ source, probe: httpProbe, hostPid: HOST });
    const listener = snapshotListener();
    const start = Date.now();
    monitor.subscribe(listener);
    await settle();
    expect(listener.mock.lastCall![0].status).toBe("ok");

    await vi.advanceTimersByTimeAsync(LIST_INTERVAL_MS);
    const degraded = listener.mock.lastCall![0];
    expect(degraded.status).toBe("unavailable");
    expect(ports(degraded)).toEqual([3000]);

    await vi.advanceTimersByTimeAsync(100_000);
    expect(times.map((time) => time - start)).toEqual([0, 2000, 7000, 17_000, 37_000, 97_000]);
  });

  it("重新订阅时立即拿到上次快照，并马上补扫一轮", async () => {
    const { source, listSockets } = createSource([sockets([1, 3000])]);
    const monitor = new LocalServiceMonitor({ source, probe: httpProbe, hostPid: HOST });
    const { unsubscribe } = monitor.subscribe(vi.fn());
    await settle();
    unsubscribe();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(listSockets).toHaveBeenCalledTimes(1);

    const { snapshot } = monitor.subscribe(vi.fn());
    expect(ports(snapshot)).toEqual([3000]);
    await vi.advanceTimersByTimeAsync(0);
    expect(listSockets).toHaveBeenCalledTimes(2);
  });

  it("不属于本应用的端口不探测、不进快照", async () => {
    const probe = vi.fn(httpProbe);
    const { source } = createSource(
      [sockets([300, 3000], [999, 4000])],
      (pid) => ({
        processName: null,
        startedAtMs: pid * 1000,
        ancestors: pid === 300 ? [HOST] : [],
        hostMarker: null,
      }),
    );
    const monitor = new LocalServiceMonitor({ source, probe, hostPid: HOST });
    const listener = snapshotListener();
    monitor.subscribe(listener);
    await settle();
    expect(ports(listener.mock.lastCall![0])).toEqual([3000]);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith("127.0.0.1", 3000);
  });

  it("父进程已退出的孤儿进程按环境标记列出", async () => {
    const { source } = createSource([sockets([999, 5000])], () => ({
      processName: null,
      startedAtMs: 1,
      ancestors: [],
      hostMarker: HOST,
    }));
    const monitor = new LocalServiceMonitor({ source, probe: httpProbe, hostPid: HOST });
    const listener = snapshotListener();
    monitor.subscribe(listener);
    await settle();
    expect(ports(listener.mock.lastCall![0])).toEqual([5000]);
  });

  it("宿主自己的端口不列出", async () => {
    const { source } = createSource(
      [sockets([HOST, 7000], [300, 3000])],
      (pid) => ({
        processName: null,
        startedAtMs: pid * 1000,
        ancestors: pid === HOST ? [] : [HOST],
        hostMarker: null,
      }),
    );
    const monitor = new LocalServiceMonitor({ source, probe: httpProbe, hostPid: HOST });
    const listener = snapshotListener();
    monitor.subscribe(listener);
    await settle();
    expect(ports(listener.mock.lastCall![0])).toEqual([3000]);
  });

  it("换宿主时按缓存的祖先链重新判定，不重新查进程；断开后清空", async () => {
    const { source, describeProcesses } = createSource(
      [sockets([300, 3000], [400, 4000])],
      (pid) => ({
        processName: null,
        startedAtMs: pid * 1000,
        ancestors: pid === 300 ? [HOST, 2000] : [HOST],
        hostMarker: null,
      }),
    );
    const monitor = new LocalServiceMonitor({ source, probe: httpProbe, hostPid: HOST });
    const listener = snapshotListener();
    monitor.subscribe(listener);
    await settle();
    expect(ports(listener.mock.lastCall![0])).toEqual([4000, 3000]);

    // 换成 2000：300 的祖先链里有它，400 没有
    monitor.setHostPid(2000);
    await settle();
    expect(ports(listener.mock.lastCall![0])).toEqual([3000]);
    expect(describeProcesses).toHaveBeenCalledTimes(1);

    // 宿主断开：谁都不算
    monitor.setHostPid(null);
    await settle();
    expect(ports(listener.mock.lastCall![0])).toEqual([]);
    expect(describeProcesses).toHaveBeenCalledTimes(1);
  });
});
