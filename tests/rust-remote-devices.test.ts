import { describe, expect, test, vi } from "vitest";

/**
 * 侧栏里的远程设备（services/rust/remote-devices.ts、placement.ts，与会话目录的合并）：连接经本机宿主的
 * `ftaiRemoteControl.connect` 流与 `send`，这里换成桩，由用例推配对、就绪与被控端的帧。同一个文件里的用例共用模块状态，按顺序往下走。
 */

interface Stream {
  method: string;
  params: { serverId?: string; joinId?: string; shareCredential?: boolean } | null;
  onItem: (item: unknown) => void;
  reject: (error: unknown) => void;
}

const host = vi.hoisted(() => ({
  streams: [] as Stream[],
  requests: [] as { method: string; params: unknown; device?: string }[],
  watches: new Map<string, (item: unknown) => void>(),
  /** 下一次调用这个方法时以它失败。 */
  failures: new Map<string, unknown>(),
  /** 账号下登记的设备（`ftaiRemoteControl.devices`）。 */
  listed: [] as { serverId: string; appVersion: string | null }[],
  transport: undefined as undefined | import("@/services/rust/rust-client").RemoteTransport,
}));

vi.mock("@/services/rust/rust-client", async (original) => {
  const actual = await original<typeof import("@/services/rust/rust-client")>();
  return {
    ...actual,
    rustStream: (method: string, params: Stream["params"], onItem: (item: unknown) => void, signal?: AbortSignal) =>
      new Promise<void>((_resolve, reject) => {
        host.streams.push({ method, params, onItem, reject });
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      }),
    rustRequest: async (method: string, params: unknown, _signal?: AbortSignal, device?: string) => {
      host.requests.push({ method, params, ...(device === undefined ? {} : { device }) });
      if (host.failures.has(method)) {
        const failure = host.failures.get(method);
        host.failures.delete(method);
        throw failure;
      }
      if (method === "ftaiRemoteControl.devices") return host.listed;
      if (method === "ftaiRemoteControl.startJoin") return { joinId: "j1", code: "CODE", expiresIn: 600 };
      return method === "ftaiSessions.listSideChats" ? [] : null;
    },
    rustWatch: (method: string, _params: unknown, onItem: (item: unknown) => void, device?: string) => {
      const key = `${method}@${device ?? ""}`;
      host.watches.set(key, onItem);
      return () => { host.watches.delete(key); };
    },
    // 退避不真等
    pause: () => Promise.resolve(),
    // 远程设备装上的连接：用例直接调它（宿主连接按会话转发见 rust-client-remote.test.ts）
    useRemoteTransport: (transport: import("@/services/rust/rust-client").RemoteTransport) => { host.transport = transport; },
  };
});

const client = await import("@/services/rust/rust-client");
const { remoteDeviceService, onEachDevice } = await import("@/services/rust/remote-devices");
const placement = await import("@/services/rust/placement");
const { sessionServiceRust, projectServiceRust } = await import("@/services/rust/session.service.rust");
const { providerServiceRust } = await import("@/services/rust/provider.service.rust");

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const invoke = (device: string, method: string, params: unknown, onItem?: (item: unknown) => void) =>
  host.transport!.invoke(device, method, params, onItem, new AbortController().signal);
const connectStream = (serverId: string) => host.streams.filter((stream) => stream.method === "ftaiRemoteControl.connect" && stream.params?.serverId === serverId).at(-1)!;
const states = () => {
  let latest: Parameters<Parameters<typeof remoteDeviceService.onChanged>[0]>[0] = [];
  remoteDeviceService.onChanged((devices) => { latest = devices; })();
  return latest;
};

describe("remote devices", () => {
  test("calls carrying a session or project id placed on a device go to that device; the rest stay local", async () => {
    placement.placeSession("s-remote", "d0");
    placement.placeProject("p-remote", "d0");
    expect(placement.deviceOf({ sessionId: "s-remote" })).toBe("d0");
    expect(placement.deviceOf({ workspaceId: "p-remote" })).toBe("d0");
    expect(placement.deviceOf({ projectId: "p-local" })).toBeUndefined();
    expect(placement.deviceOf(null)).toBeUndefined();
    placement.forgetDevice("d0");
    expect(placement.deviceOf({ sessionId: "s-remote" })).toBeUndefined();
  });

  test("an added device pairs, becomes ready and carries host frames both ways", async () => {
    // 应用读到远程控制可用之后才连
    remoteDeviceService.setAvailable(true);
    await remoteDeviceService.add({ serverId: "d1", name: "server", os: "linux" });
    await settle();
    expect(states()).toMatchObject([{ serverId: "d1", status: { kind: "connecting" } }]);
    const stream = connectStream("d1");
    // 事件里不带到期时刻：从收到时起算两分钟
    const received = Date.now();
    stream.onItem({ type: "pairing", code: "123456" });
    const pairing = states()[0]!.status;
    expect(pairing).toMatchObject({ kind: "pairing", code: "123456" });
    if (pairing.kind !== "pairing") throw new Error("not pairing");
    expect(pairing.expiresAt - received).toBeGreaterThanOrEqual(120_000);
    expect(pairing.expiresAt - Date.now()).toBeLessThanOrEqual(120_000);

    // 就绪之前到的调用先等着
    const items: unknown[] = [];
    const call = invoke("d1", "session.follow", { sessionId: "s1" }, (item) => items.push(item));
    await settle();
    expect(host.requests.filter((request) => request.method === "ftaiRemoteControl.send")).toEqual([]);
    stream.onItem({ type: "ready", connection: 7, methods: [{ name: "session.follow", stream: true }] });
    await settle();
    expect(states()[0]!.status).toEqual({ kind: "ready", methods: ["session.follow"] });
    const sent = host.requests.filter((request) => request.method === "ftaiRemoteControl.send");
    expect(sent).toEqual([{ method: "ftaiRemoteControl.send", params: { connection: 7, frame: { id: 1, method: "session.follow", params: { sessionId: "s1" } } } }]);
    stream.onItem({ type: "frame", frame: { id: 1, item: { type: "status", running: false } } });
    stream.onItem({ type: "frame", frame: { id: 1, result: null } });
    await call;
    expect(items).toEqual([{ type: "status", running: false }]);

    // 被控端的错误原样成 RustHostError
    const failing = invoke("d1", "session.rename", { sessionId: "s1", title: "x" });
    await settle();
    stream.onItem({ type: "frame", frame: { id: 2, error: { code: "unknown_method", message: "no" } } });
    await expect(failing).rejects.toMatchObject({ code: "unknown_method" });
  });

  test("a rejected pairing stops reconnecting until retried, and calls in flight fail as disconnected", async () => {
    const stream = connectStream("d1");
    const pending = invoke("d1", "session.cancel", { sessionId: "s1" });
    await settle();
    stream.reject(new client.RustHostError("ftai-remote-control/pairing-rejected", "rejected"));
    await expect(pending).rejects.toMatchObject({ code: "disconnected" });
    await settle();
    expect(states()[0]!.status).toEqual({ kind: "failed", code: "pairing-rejected", retrying: false });
    // 断开期间到的调用立即失败，不排队
    await expect(invoke("d1", "session.cancel", { sessionId: "s1" })).rejects.toMatchObject({ code: "disconnected" });
    const before = host.streams.length;
    await settle();
    expect(host.streams.length).toBe(before);
    remoteDeviceService.retry("d1");
    await settle();
    expect(host.streams.length).toBe(before + 1);
    expect(states()[0]!.status).toEqual({ kind: "connecting" });
  });

  test("an unverified identity stops until the user confirms, and trusts exactly the key that was shown", async () => {
    const stopped = async (code: string, hostKey: string) => {
      connectStream("d1").reject(new client.RustHostError(`ftai-remote-control/${code}`, "", { hostKey }));
      await settle();
      expect(states()[0]!.status).toEqual({ kind: "failed", code, retrying: false });
      host.requests.length = 0;
    };
    await stopped("identity-unverified", "key-1");
    // 记不下时仍停着，不连
    const before = host.streams.length;
    host.failures.set("ftaiRemoteControl.trustHostKey", new Error("disk full"));
    await expect(remoteDeviceService.verify("d1")).rejects.toThrow("disk full");
    await settle();
    expect(host.streams.length).toBe(before);
    host.requests.length = 0;
    await remoteDeviceService.verify("d1");
    await settle();
    expect(host.requests).toEqual([{ method: "ftaiRemoteControl.trustHostKey", params: { serverId: "d1", hostKey: "key-1" } }]);
    expect(host.streams.length).toBe(before + 1);

    // 身份变了：只忘掉旧的，新的那把还要再确认一次
    await stopped("identity-changed", "key-2");
    await remoteDeviceService.verify("d1");
    await settle();
    expect(host.requests).toEqual([{ method: "ftaiRemoteControl.forgetHostKey", params: { serverId: "d1" } }]);
    expect(states()[0]!.status).toEqual({ kind: "connecting" });
    // 没停在身份核对上时什么也不做
    host.requests.length = 0;
    await remoteDeviceService.verify("d1");
    expect(host.requests).toEqual([]);
  });

  test("retrying while waiting to pair drops that request and asks for a new code", async () => {
    const first = connectStream("d1");
    first.onItem({ type: "pairing", code: "111111" });
    const before = host.streams.length;
    remoteDeviceService.retry("d1");
    await settle();
    expect(host.streams.length).toBe(before + 1);
    expect(states()[0]!.status).toEqual({ kind: "connecting" });
    connectStream("d1").onItem({ type: "pairing", code: "222222" });
    expect(states()[0]!.status).toMatchObject({ kind: "pairing", code: "222222" });
  });

  test("reconnecting a connected device drops the connection and picks up what it reports now", async () => {
    connectStream("d1").onItem({ type: "ready", connection: 8, methods: [], hostInfo: { commandSandbox: "missing" } });
    const before = host.streams.length;
    remoteDeviceService.retry("d1");
    await settle();
    expect(host.streams.length).toBe(before + 1);
    expect(states()[0]!.status).toEqual({ kind: "connecting" });
    connectStream("d1").onItem({ type: "ready", connection: 9, methods: [], hostInfo: { commandSandbox: "ready" } });
    expect(states()[0]).toMatchObject({ status: { kind: "ready" }, hostInfo: { commandSandbox: "ready" } });
    // 后面的用例从等配对开始
    remoteDeviceService.retry("d1");
    await settle();
    connectStream("d1").onItem({ type: "pairing", code: "222222" });
  });

  test("listing directories and adding a project go to the device they are for", async () => {
    host.requests.length = 0;
    await projectServiceRust.listDirectories("d1", undefined, false);
    await projectServiceRust.listDirectories("d1", "/srv", true);
    expect(host.requests).toEqual([
      // 不给路径就不带：主目录在哪由那台设备定
      { method: "workspace.listDirs", params: { showHidden: false }, device: "d1" },
      { method: "workspace.listDirs", params: { path: "/srv", showHidden: true }, device: "d1" },
    ]);
  });

  test("the session catalog merges each device's sessions and projects, placed on that device", async () => {
    let catalog: Parameters<Parameters<typeof sessionServiceRust.onCatalogChanged>[0]>[0] | undefined;
    sessionServiceRust.onCatalogChanged((next) => { catalog = next; });
    let projects: Parameters<Parameters<typeof projectServiceRust.onCatalogChanged>[0]>[0] | undefined;
    projectServiceRust.onCatalogChanged((next) => { projects = next; });
    host.requests.length = 0;
    // 本机：侧聊记录、会话列表与工作区登记到齐
    await settle();
    host.watches.get("catalog.watch@")!({ sessions: [], runs: [] });
    host.watches.get("workspace.watch@")!({ workspaces: [], archivedSessionIds: [], pinnedSessionIds: [] });
    const row = { id: "r1", title: "remote", cwd: "/srv/p", updatedAt: 1, model: null, permissionMode: null, webSearchEnabled: true, dataSourceSelections: [], contextUsage: null, parentSessionId: null, blank: false };
    host.watches.get("catalog.watch@d1")!({ sessions: [row], runs: [] });
    host.watches.get("workspace.watch@d1")!({
      workspaces: [{ workspaceId: "w1", path: "/srv/p", title: "p", createdAt: "2026-11-11T00:00:00Z", updatedAt: "2026-11-11T00:00:00Z", sessionIds: ["r1"] }],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    });
    await settle();
    expect(catalog?.sessions.find((session) => session.id === "r1")).toMatchObject({ device: "d1", projectId: "w1" });
    expect(projects?.projects.find((project) => project.id === "w1")).toMatchObject({ device: "d1", folderPath: "/srv/p" });
    expect(placement.sessionDevice("r1")).toBe("d1");
    expect(placement.projectDevice("w1")).toBe("d1");

    // 在远程设备上建会话：先登记，请求带上设备
    await sessionServiceRust.create("r2", null, "d1");
    expect(host.requests.at(-1)).toEqual({ method: "session.create", params: { sessionId: "r2" }, device: "d1" });
    expect(placement.sessionDevice("r2")).toBe("d1");
  });

  test("subscriptions on each device follow the added devices, and a removed device leaves the catalog", async () => {
    const started: string[] = [], stopped: string[] = [];
    const stop = onEachDevice((device) => { started.push(device); return () => { stopped.push(device); }; });
    expect(started).toEqual(["d1"]);
    await remoteDeviceService.remove("d1");
    expect(stopped).toEqual(["d1"]);
    expect(placement.sessionDevice("r1")).toBeUndefined();
    expect(states()).toEqual([]);
    stop();
  });

  test("while remote control is unavailable no device is connected or listed; the added ones come back once it is available", async () => {
    await remoteDeviceService.add({ serverId: "d3", name: "box", os: "linux" });
    await settle();
    const started: string[] = [], stopped: string[] = [];
    const stop = onEachDevice((device) => { started.push(device); return () => { stopped.push(device); }; });
    expect(started).toEqual(["d3"]);
    remoteDeviceService.setAvailable(false);
    expect(states()).toEqual([]);
    expect(stopped).toEqual(["d3"]);
    // 不可用期间加的只记下，不连
    const before = host.streams.length;
    await remoteDeviceService.add({ serverId: "d4", name: "other", os: "linux" });
    await settle();
    expect(states()).toEqual([]);
    expect(host.streams.length).toBe(before);
    remoteDeviceService.setAvailable(true);
    await settle();
    expect(states().map((device) => device.serverId)).toEqual(["d3", "d4"]);
    expect(connectStream("d3")).toBeDefined();
    expect(started).toEqual(["d3", "d3", "d4"]);
    stop();
  });

  test("a device added with a join connects carrying it and records where the key went; an added one reconnects with the join", async () => {
    await remoteDeviceService.add({ serverId: "d5", name: "fresh", os: "linux" }, { joinId: "j1", shareCredential: true });
    await settle();
    const stream = connectStream("d5");
    expect(stream.params).toEqual({ serverId: "d5", joinId: "j1", shareCredential: true });
    stream.onItem({ type: "ready", connection: 9, methods: [] });
    expect(states().find((device) => device.serverId === "d5")).not.toHaveProperty("joined");
    stream.onItem({ type: "joined", credential: "stored" });
    expect(states().find((device) => device.serverId === "d5")).toMatchObject({ status: { kind: "ready" }, joined: "stored" });
    // 添加不存进偏好：别的设备照常不带
    expect(connectStream("d3").params).toEqual({ serverId: "d3" });

    // 已经加过的设备又被添加了一次：中止这一次连接，带着新的添加立刻重连，不算失败
    const before = host.streams.length;
    await remoteDeviceService.add({ serverId: "d3", name: "box", os: "linux" }, { joinId: "j2", shareCredential: false });
    await settle();
    expect(host.streams.length).toBe(before + 1);
    expect(connectStream("d3").params).toEqual({ serverId: "d3", joinId: "j2", shareCredential: false });
    expect(states().find((device) => device.serverId === "d3")!.status).toEqual({ kind: "connecting" });
  });

  test("starting and following a join go to the host, and their failures get the join's own codes", async () => {
    expect(await remoteDeviceService.startJoin()).toEqual({ joinId: "j1", code: "CODE", expiresIn: 600 });
    host.failures.set("ftaiRemoteControl.startJoin", new client.RustHostError("ftai-account/signed-out", "signed out"));
    await expect(remoteDeviceService.startJoin()).rejects.toMatchObject({ name: "RemoteJoinError", code: "signedOut" });

    const events: unknown[] = [];
    const following = remoteDeviceService.onJoinEvent("j1", (event) => events.push(event), new AbortController().signal);
    const stream = host.streams.filter((item) => item.method === "ftaiRemoteControl.watchJoin").at(-1)!;
    expect(stream.params).toEqual({ joinId: "j1" });
    stream.onItem({ type: "approved" });
    expect(events).toEqual([{ type: "approved" }]);
    stream.reject(new client.RustHostError("ftai-remote-control/device-offline", "offline"));
    await expect(following).rejects.toMatchObject({ name: "RemoteJoinError", code: "offline" });
  });

  test("each device's model catalog comes from that device, and refreshing one asks it only when the user asked", async () => {
    await remoteDeviceService.add({ serverId: "d7", name: "gpu", os: "linux" });
    await settle();
    const received: [string, unknown][] = [];
    const stop = providerServiceRust.onDeviceCatalogs((device, catalog) => received.push([device, catalog]));
    const catalog = { providers: [], defaultSelection: { providerName: "q", model: "rm" } };
    host.watches.get("models.watch@d7")!(catalog);
    expect(received).toContainEqual(["d7", catalog]);
    // 打开选择器时不打扰被控端，点「刷新」才请它重新拉
    host.requests.length = 0;
    await providerServiceRust.refreshManagedModels(false, "d7");
    expect(host.requests).toEqual([]);
    await providerServiceRust.refreshManagedModels(true, "d7");
    expect(host.requests).toEqual([{ method: "models.refresh", params: null, device: "d7" }]);
    // 撤掉的设备以 null 告知，订阅随之停
    await remoteDeviceService.remove("d7");
    expect(received.at(-1)).toEqual(["d7", null]);
    expect(host.watches.has("models.watch@d7")).toBe(false);
    stop();
  });

  test("a device's version is known before pairing from the account's list, and is its own report once connected", async () => {
    const version = (serverId: string) => states().find((device) => device.serverId === serverId)!.appVersion;
    await remoteDeviceService.add({ serverId: "d8", name: "old", os: "linux", appVersion: "0.16.9" });
    // 以前加的设备没有存版本
    await remoteDeviceService.add({ serverId: "d9", name: "older", os: "linux" });
    await settle();
    expect(version("d8")).toBe("0.16.9");
    expect(version("d9") ?? null).toBeNull();

    // 等配对时按登记里的更新：补上没有的，换掉升级之前的
    host.listed = [{ serverId: "d8", appVersion: "0.16.10" }, { serverId: "d9", appVersion: "0.16.2" }, { serverId: "unknown", appVersion: "1.0.0" }];
    connectStream("d9").onItem({ type: "pairing", code: "123456" });
    await settle();
    expect(version("d8")).toBe("0.16.10");
    expect(version("d9")).toBe("0.16.2");
    // 登记里没写版本、读不到登记时留着已知的
    host.listed = [{ serverId: "d9", appVersion: null }];
    await remoteDeviceService.available();
    host.failures.set("ftaiRemoteControl.devices", new client.RustHostError("ftai-remote-control/request-failed", "offline"));
    connectStream("d9").onItem({ type: "pairing", code: "654321" });
    await settle();
    expect(version("d9")).toBe("0.16.2");

    // 连上后以它自己报的为准，登记里还没更新的不盖掉它；断开后仍记得
    const stream = connectStream("d9");
    stream.onItem({ type: "ready", connection: 11, methods: [], hostInfo: { appVersion: "0.17.0", os: "linux", arch: "x86_64", localIp: null, unattended: true } });
    host.listed = [{ serverId: "d9", appVersion: "0.16.2" }];
    await remoteDeviceService.available();
    expect(version("d9")).toBe("0.17.0");
    stream.reject(new client.RustHostError("ftai-remote-control/pairing-rejected", "rejected"));
    await settle();
    expect(version("d9")).toBe("0.17.0");
    await remoteDeviceService.remove("d8");
    await remoteDeviceService.remove("d9");
    host.listed = [];
  });

  test("deleting an offline device calls ftaiRemoteControl.deleteDevice on the local host", async () => {
    host.requests.length = 0;
    await remoteDeviceService.deleteServer("drs-offline-1");
    expect(host.requests).toEqual([{ method: "ftaiRemoteControl.deleteDevice", params: { serverId: "drs-offline-1" } }]);
  });
});
