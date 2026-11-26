/**
 * 本机网页服务监视器：唯一数据源。
 *
 * 有订阅者才跑：固定间隔枚举端口，端口一出现就异步探测，谁先确认谁先进快照；
 * 快照真有变化才推送。没有订阅者时停下，快照留着，下次订阅立即可用并马上补扫一轮。
 *
 * 只留本应用启动的进程（判定见 browser-local-services.ts 的 `isOwnedBy`）：不属于本应用的端口连探测都不做，
 * 不去敲别人的服务。宿主 pid 由主进程在连上宿主时给（`setHostPid`），不知道时列表为空。
 */
import type {
  LocalHttpService,
  LocalServicesSnapshot,
} from "@shared/browser/browser-local-services";
import {
  createPlatformListingSource,
  isOwnedBy,
  probeHttp,
  toLocalHttpService,
  toProbeCandidates,
  UNKNOWN_PROCESS,
  type ListingSource,
  type ProbeCandidate,
  type ProbeFn,
  type ProcessInfo,
} from "./browser-local-services.js";

export const LIST_INTERVAL_MS = 2000;
/** 同时探测的端口数上限；端口很多的机器上不至于一下开几十个连接 */
const PROBE_CONCURRENCY = 8;
/** 探测失败后的重试间隔：起得慢的 dev server 几轮内就能补上，长期噪声端口很少被敲 */
const PROBE_BACKOFF_MS = [2000, 4000, 8000, 16000];
const PROBE_BACKOFF_CAP_MS = 30_000;
/** 枚举命令本身跑不起来时的重试间隔 */
const LIST_BACKOFF_MS = [5000, 10_000, 20_000];
const LIST_BACKOFF_CAP_MS = 60_000;
/** 一轮里多个探测先后回来，合并成一次推送 */
const NOTIFY_DEBOUNCE_MS = 100;

function backoff(table: number[], cap: number, failures: number): number {
  return table[failures - 1] ?? cap;
}

interface PortEntry {
  candidate: ProbeCandidate;
  state: "pending" | "probing" | "confirmed" | "waiting";
  service: LocalHttpService | null;
  failures: number;
  retryAtMs: number;
}

export type SnapshotListener = (snapshot: LocalServicesSnapshot) => void;

export interface Subscription {
  /** 订阅当下的快照，可能是上次留下的；随后的变化走 listener */
  snapshot: LocalServicesSnapshot;
  unsubscribe: () => void;
}

export class LocalServiceMonitor {
  private readonly source: ListingSource;
  private readonly probe: ProbeFn;
  /** 键见 ProbeCandidate.key */
  private readonly entries = new Map<string, PortEntry>();
  /** 只查一次的进程信息；pid 从枚举里消失就丢，pid 被复用时会重新查 */
  private readonly processes = new Map<number, ProcessInfo>();
  private readonly listeners = new Set<SnapshotListener>();
  private snapshot: LocalServicesSnapshot = { services: [], status: "ok", scannedAtMs: null };
  private signature = "";
  private running = false;
  private cycleInFlight = false;
  private cycleTimer: ReturnType<typeof setTimeout> | undefined;
  private notifyTimer: ReturnType<typeof setTimeout> | undefined;
  private listFailures = 0;
  private probesInFlight = 0;
  /** 本应用（当前连着的 Rust 宿主）的 pid；不知道时谁都不算本应用的 */
  private hostPid: number | null;

  constructor(deps: { source?: ListingSource; probe?: ProbeFn; hostPid?: number | null } = {}) {
    this.source = deps.source ?? createPlatformListingSource();
    this.probe = deps.probe ?? probeHttp;
    this.hostPid = deps.hostPid ?? null;
  }

  /**
   * 宿主换了（首次连上、故障重连、断开时给 null）。祖先链与环境标记已经缓存在进程信息里，重新判定即可，
   * 不必重新查进程；正在跑就立刻补扫一轮，让列表当场跟着变。
   */
  setHostPid(pid: number | null): void {
    if (this.hostPid === pid) return;
    this.hostPid = pid;
    if (this.running) this.scheduleCycle(0);
  }

  getSnapshot(): LocalServicesSnapshot {
    return this.snapshot;
  }

  subscribe(listener: SnapshotListener): Subscription {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.start();
    let active = true;
    return {
      snapshot: this.snapshot,
      unsubscribe: () => {
        if (!active) return;
        active = false;
        this.listeners.delete(listener);
        if (!this.listeners.size) this.stop();
      },
    };
  }

  private start() {
    if (this.running) return;
    this.running = true;
    void this.runCycle();
  }

  private stop() {
    this.running = false;
    if (this.cycleTimer !== undefined) clearTimeout(this.cycleTimer);
    this.cycleTimer = undefined;
  }

  private scheduleCycle(delayMs: number) {
    if (!this.running) return;
    if (this.cycleTimer !== undefined) clearTimeout(this.cycleTimer);
    this.cycleTimer = setTimeout(() => {
      this.cycleTimer = undefined;
      void this.runCycle();
    }, delayMs);
  }

  private async runCycle() {
    // 停了又启时上一轮可能还在 await；它结束时会按 running 自己接上，不必再起一轮
    if (this.cycleInFlight) return;
    this.cycleInFlight = true;
    try {
      let sockets;
      try {
        sockets = await this.source.listSockets();
      } catch {
        this.listFailures += 1;
        this.publish({ status: "unavailable" });
        this.scheduleCycle(backoff(LIST_BACKOFF_MS, LIST_BACKOFF_CAP_MS, this.listFailures));
        return;
      }
      this.listFailures = 0;
      const scannedAtMs = Date.now();
      const candidates = toProbeCandidates(sockets);
      await this.describeNewProcesses(candidates);
      // 不属于本应用的端口不进 entries：不探测、不进快照，已在里面的随这一轮移除
      this.syncEntries(candidates.filter((candidate) => (
        isOwnedBy(candidate.pid, this.processes.get(candidate.pid), this.hostPid)
      )));
      this.publish({ status: "ok", scannedAtMs });
      this.pumpProbes();
      this.scheduleCycle(LIST_INTERVAL_MS);
    } finally {
      this.cycleInFlight = false;
    }
  }

  private async describeNewProcesses(candidates: ProbeCandidate[]) {
    const present = new Set(candidates.map((candidate) => candidate.pid));
    const missing = [...present].filter((pid) => !this.processes.has(pid));
    if (missing.length) {
      let described = new Map<number, ProcessInfo>();
      try {
        described = await this.source.describeProcesses(missing);
      } catch {
        // 查不到就记为空，别每轮都为同一批 pid 重跑一次
      }
      for (const pid of missing) {
        this.processes.set(pid, described.get(pid) ?? UNKNOWN_PROCESS);
      }
    }
    for (const pid of [...this.processes.keys()]) {
      if (!present.has(pid)) this.processes.delete(pid);
    }
  }

  private syncEntries(candidates: ProbeCandidate[]) {
    const seen = new Set<string>();
    for (const candidate of candidates) {
      seen.add(candidate.key);
      const existing = this.entries.get(candidate.key);
      if (existing) {
        existing.candidate = candidate;
        continue;
      }
      this.entries.set(candidate.key, {
        candidate,
        state: "pending",
        service: null,
        failures: 0,
        retryAtMs: 0,
      });
    }
    // 端口消失立即移除；在飞的探测回来时发现自己的条目没了会丢弃结果
    for (const key of [...this.entries.keys()]) {
      if (!seen.has(key)) this.entries.delete(key);
    }
  }

  private pumpProbes() {
    if (!this.running) return;
    const now = Date.now();
    for (const entry of this.entries.values()) {
      if (this.probesInFlight >= PROBE_CONCURRENCY) break;
      const due = entry.state === "pending"
        || (entry.state === "waiting" && entry.retryAtMs <= now);
      if (!due) continue;
      entry.state = "probing";
      this.probesInFlight += 1;
      void this.probeEntry(entry).finally(() => {
        this.probesInFlight -= 1;
        this.pumpProbes();
      });
    }
  }

  private async probeEntry(entry: PortEntry) {
    const { candidate } = entry;
    let service: LocalHttpService | null = null;
    try {
      for (const host of candidate.hosts) {
        const scheme = await this.probe(host, candidate.port);
        if (scheme) {
          service = toLocalHttpService(candidate, host, scheme, this.processes.get(candidate.pid));
          break;
        }
      }
    } catch {
      service = null;
    }
    if (this.entries.get(candidate.key) !== entry) return;
    if (service) {
      entry.state = "confirmed";
      entry.service = service;
      entry.failures = 0;
    } else {
      entry.state = "waiting";
      entry.failures += 1;
      entry.retryAtMs = Date.now() + backoff(PROBE_BACKOFF_MS, PROBE_BACKOFF_CAP_MS, entry.failures);
    }
    this.publish();
  }

  private publish(patch: Partial<Pick<LocalServicesSnapshot, "status" | "scannedAtMs">> = {}) {
    // 刚起的服务在最上面；启动时间拿不到的排最后，同时间再按端口
    const services = [...this.entries.values()]
      .flatMap((entry) => (entry.service ? [entry.service] : []))
      .sort((a, b) => (
        (b.startedAtMs ?? -Infinity) - (a.startedAtMs ?? -Infinity) || a.port - b.port
      ));
    this.snapshot = { ...this.snapshot, ...patch, services };
    // scannedAtMs 每轮都变，不算变化；渲染端只用它区分「还没扫过」
    const signature = `${this.snapshot.status}|${services
      .map((s) => `${s.host}:${s.port}:${s.scheme}:${s.pid}:${s.startedAtMs}`)
      .join(",")}`;
    if (signature === this.signature) return;
    this.signature = signature;
    if (this.notifyTimer !== undefined) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = undefined;
      for (const listener of this.listeners) listener(this.snapshot);
    }, NOTIFY_DEBOUNCE_MS);
  }
}

let monitor: LocalServiceMonitor | null = null;

export function getLocalServiceMonitor(): LocalServiceMonitor {
  if (!monitor) monitor = new LocalServiceMonitor();
  return monitor;
}
