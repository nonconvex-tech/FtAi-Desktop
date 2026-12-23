import { beforeEach, expect, test, vi } from "vitest";
import type { SessionSearchResult } from "@/types/host/session-search";

/** 会话搜索在本机与连着的远程设备上一起搜（services/rust/session.service.rust.ts）。宿主连接换成桩，按设备答复。 */
const host = vi.hoisted(() => ({
  answers: new Map<string, () => Promise<unknown>>(),
  asked: [] as string[],
  devices: [] as string[],
  logged: [] as unknown[],
}));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: (...args: unknown[]) => { host.logged.push(args); } } }));
vi.mock("@/services/rust/remote-devices", () => ({ onEachDevice: () => () => {}, devicesSupporting: () => host.devices }));
vi.mock("@/services/rust/rust-client", async (original) => ({
  ...(await original<object>()),
  rustRequest: (_method: string, _params: unknown, _signal: AbortSignal, device = "local") => {
    host.asked.push(device);
    return host.answers.get(device)!();
  },
  rustWatch: () => () => {},
}));
const { RustHostError } = await import("@/services/rust/rust-client");
const { sessionServiceRust: sessions } = await import("@/services/rust/session.service.rust");

const result = (id: string, indexing = false): SessionSearchResult => ({ hits: [{ sessionId: id, matchKind: "title", scattered: false }], indexing });
const ids = (value: SessionSearchResult) => value.hits.map((hit) => hit.sessionId);

beforeEach(() => { host.answers.clear(); host.asked = []; host.devices = []; host.logged = []; });

test("local results do not wait for remote devices, whose results are merged when they arrive", async () => {
  let remote!: (value: SessionSearchResult) => void;
  host.devices = ["d1"];
  host.answers.set("local", () => Promise.resolve(result("a", true)));
  host.answers.set("d1", () => new Promise((resolve) => { remote = resolve; }));
  const seen: SessionSearchResult[] = [];
  const done = sessions.search("茅台", (value) => seen.push(value), new AbortController().signal);
  await vi.waitFor(() => { expect(seen).toHaveLength(1); });
  expect(ids(seen[0]!)).toEqual(["a"]);
  remote(result("b"));
  await done;
  expect(ids(seen[1]!)).toEqual(["a", "b"]);
  expect(seen[1]!.indexing).toBe(true);
});

test("a failing device is ignored and a failing local host still answers, without logging the query", async () => {
  host.devices = ["d1", "d2"];
  host.answers.set("local", () => Promise.reject(new RustHostError("disconnected", "gone")));
  host.answers.set("d1", () => Promise.reject(new RustHostError("disconnected", "gone")));
  host.answers.set("d2", () => Promise.resolve(result("c")));
  const seen: SessionSearchResult[] = [];
  await sessions.search("机密词", (value) => seen.push(value), new AbortController().signal);
  expect(host.asked).toEqual(["local", "d1", "d2"]);
  expect(ids(seen.at(-1)!)).toEqual(["c"]);
  expect(host.logged).toHaveLength(1);
  expect(JSON.stringify(host.logged)).not.toContain("机密词");
});

test("nothing is reported after the search is cancelled", async () => {
  const cancelled = new AbortController();
  host.answers.set("local", async () => { cancelled.abort(); return result("a"); });
  const onResult = vi.fn();
  await sessions.search("茅台", onResult, cancelled.signal);
  expect(onResult).not.toHaveBeenCalled();
});
