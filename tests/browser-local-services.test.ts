import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  ancestorsOf,
  isOwnedBy,
  parsePsEnvironmentMarkers,
  parsePsParents,
  parseLsofListening,
  parseNetstatListening,
  parsePsStartTimes,
  parseWindowsProcesses,
  probeHttp,
  toLocalHttpService,
  toProbeCandidates,
  type ListeningSocket,
  type ProcessInfo,
} from "../apps/electron/main/browser/browser-local-services";
import {
  localServiceLabel,
  localServiceUrl,
  type LocalHttpService,
} from "@shared/browser/browser-local-services";

describe("parseLsofListening", () => {
  it("按进程块归并命令名，忽略 fd 行与非法端口", () => {
    const stdout = [
      "p977",
      "crapportd",
      "f17",
      "n*:64716",
      "p1420",
      "cClash Party",
      "f64",
      "n127.0.0.1:14122",
      "n[::1]:14123",
      "nbogus",
      "n127.0.0.1:0",
      "",
    ].join("\n");
    expect(parseLsofListening(stdout)).toEqual([
      { pid: 977, host: "*", port: 64716, processName: "rapportd" },
      { pid: 1420, host: "127.0.0.1", port: 14122, processName: "Clash Party" },
      { pid: 1420, host: "::1", port: 14123, processName: "Clash Party" },
    ]);
  });
});

describe("parseNetstatListening", () => {
  it("只取 TCP 的 LISTENING 行，进程名留空", () => {
    const stdout = [
      "",
      "Active Connections",
      "",
      "  Proto  Local Address          Foreign Address        State           PID",
      "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1234",
      "  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       4321",
      "  TCP    127.0.0.1:52000        127.0.0.1:443          ESTABLISHED     4321",
      "  TCP    [::1]:5173             [::]:0                 LISTENING       4321",
      "  UDP    0.0.0.0:5353           *:*                                    999",
    ].join("\r\n");
    expect(parseNetstatListening(stdout)).toEqual([
      { pid: 1234, host: "0.0.0.0", port: 135, processName: null },
      { pid: 4321, host: "127.0.0.1", port: 5173, processName: null },
      { pid: 4321, host: "::1", port: 5173, processName: null },
    ]);
  });
});

describe("parsePsStartTimes", () => {
  it("把 etime 的 [[dd-]hh:]mm:ss 换算成启动时刻，跳过解析不了的行", () => {
    const stdout = [
      "    1 25-01:56:37",
      "90305       00:05",
      " 4321    01:02:03",
      "garbage line",
      "",
    ].join("\n");
    const now = 1_000_000_000;
    expect(parsePsStartTimes(stdout, now)).toEqual(new Map([
      [1, now - (((25 * 24 + 1) * 60 + 56) * 60 + 37) * 1000],
      [90305, now - 5000],
      [4321, now - ((1 * 60 + 2) * 60 + 3) * 1000],
    ]));
  });
});

describe("parseWindowsProcesses", () => {
  it("接受数组、单对象与空输出，启动时间缺失或非法为 null", () => {
    expect(parseWindowsProcesses("")).toEqual(new Map());
    expect(parseWindowsProcesses('{"pid":4,"name":"System","started":null}')).toEqual(new Map([
      [4, { processName: "System", startedAtMs: null, ancestors: [], hostMarker: null }],
    ]));
    expect(parseWindowsProcesses(
      '[{"pid":1234,"name":"node","started":"2026-08-28T10:00:00.000Z"},{"pid":"x","name":"?"}]',
    )).toEqual(new Map([
      [1234, { processName: "node", startedAtMs: Date.UTC(2026, 7, 28, 10), ancestors: [], hostMarker: null }],
    ]));
  });

  it("祖先链取数组，非数组或非整数项按空处理", () => {
    const stdout = JSON.stringify([
      { pid: 900, name: "node", started: null, ancestors: [800, 700] },
      { pid: 901, name: "node", started: null, ancestors: "800" },
      { pid: 902, name: "node", started: null, ancestors: [800, "x"] },
    ]);
    expect(parseWindowsProcesses(stdout)).toEqual(new Map([
      [900, { processName: "node", startedAtMs: null, ancestors: [800, 700], hostMarker: null }],
      [901, { processName: "node", startedAtMs: null, ancestors: [], hostMarker: null }],
      [902, { processName: "node", startedAtMs: null, ancestors: [800], hostMarker: null }],
    ]));
  });
});

describe("parsePsParents / ancestorsOf", () => {
  it("解析 pid → 父 pid，跳过解析不了的行", () => {
    const stdout = ["    1     0", "  458     1", " 4321   458", "garbage", ""].join("\n");
    expect(parsePsParents(stdout)).toEqual(new Map([
      [1, 0],
      [458, 1],
      [4321, 458],
    ]));
  });

  it("沿父 pid 往上走，到 1 或 0 停，不含自身", () => {
    const parents = parsePsParents(["1 0", "10 1", "20 10", "30 20"].join("\n"));
    expect(ancestorsOf(30, parents)).toEqual([20, 10]);
    expect(ancestorsOf(10, parents)).toEqual([]);
    // 自己就是 1 或查不到
    expect(ancestorsOf(1, parents)).toEqual([]);
    expect(ancestorsOf(99, parents)).toEqual([]);
  });

  it("成环时停下，不无限走", () => {
    // 异常数据：40 → 50 → 40
    const parents = new Map([[40, 50], [50, 40]]);
    expect(ancestorsOf(40, parents)).toEqual([50]);
    const self = new Map([[60, 60]]);
    expect(ancestorsOf(60, self)).toEqual([]);
  });

  it("链断在中间时只给出走得到的那一段", () => {
    const parents = new Map([[70, 80]]);
    expect(ancestorsOf(70, parents)).toEqual([80]);
  });
});

describe("parsePsEnvironmentMarkers", () => {
  it("取每行命令后面的 FTAI_HOST_PID，命令参数里出现时以环境里的为准（取最后一个）", () => {
    const stdout = [
      "  100 /usr/bin/python3 -m http.server 0 FTAI_HOST_PID=555 HOME=/Users/x",
      "  101 node server.js FTAI_HOST_PID=9999 --flag FTAI_HOST_PID=555 PATH=/usr/bin",
      "  102 /bin/sleep 30",
      "  103 node app.js OTHER=1",
      "garbage",
      "",
    ].join("\n");
    expect(parsePsEnvironmentMarkers(stdout)).toEqual(new Map([
      [100, 555],
      [101, 555],
    ]));
  });

  it("命令里带空格与等号时照常认出，标记值不是数字时跳过", () => {
    const stdout = [
      "  200 /bin/zsh -c 'echo hi' FTAI_HOST_PID=42 TERM=xterm-256color",
      "  201 node a.js FTAI_HOST_PID=abc",
      "",
    ].join("\n");
    expect(parsePsEnvironmentMarkers(stdout)).toEqual(new Map([[200, 42]]));
  });
});

describe("isOwnedBy", () => {
  const info = (patch: Partial<ProcessInfo> = {}): ProcessInfo => ({
    processName: "node",
    startedAtMs: 1,
    ancestors: [],
    hostMarker: null,
    ...patch,
  });

  it("宿主在祖先链上算本应用的", () => {
    expect(isOwnedBy(300, info({ ancestors: [200, 100] }), 100)).toBe(true);
  });

  it("环境标记对得上算本应用的（孤儿进程）", () => {
    expect(isOwnedBy(300, info({ ancestors: [1], hostMarker: 100 }), 100)).toBe(true);
  });

  it("标记是别的宿主的、祖先链上没有宿主、或查不到进程都不算", () => {
    expect(isOwnedBy(300, info({ ancestors: [200, 50], hostMarker: 99 }), 100)).toBe(false);
    expect(isOwnedBy(300, undefined, 100)).toBe(false);
  });

  it("宿主自己不算；不知道宿主是谁时谁都不算", () => {
    expect(isOwnedBy(100, info({ ancestors: [], hostMarker: 100 }), 100)).toBe(false);
    expect(isOwnedBy(300, info({ ancestors: [100] }), null)).toBe(false);
  });
});

describe("toProbeCandidates", () => {
  it("同一端口合并为一项，排除只绑在网卡 IP 上的服务，127.0.0.1 优先", () => {
    const socket = (pid: number, processName: string | null, host: string, port: number): ListeningSocket => (
      { pid, host, port, processName }
    );
    const sockets = [
      socket(20, "node", "::1", 3000),
      socket(20, "node", "127.0.0.1", 3000),
      socket(10, null, "*", 8000),
      socket(30, "sshd", "192.168.1.5", 22),
      socket(40, "pg", "::", 5432),
      // fork 出的 worker 共持同一端口：取最小 pid，键里带上全部 pid
      socket(91, "python3.12", "127.0.0.1", 8765),
      socket(64, "python3.12", "127.0.0.1", 8765),
    ];
    expect(toProbeCandidates(sockets)).toEqual([
      { key: "3000:20", pid: 20, processName: "node", port: 3000, hosts: ["127.0.0.1", "::1"] },
      { key: "5432:40", pid: 40, processName: "pg", port: 5432, hosts: ["127.0.0.1", "::1"] },
      { key: "8000:10", pid: 10, processName: null, port: 8000, hosts: ["127.0.0.1", "::1"] },
      { key: "8765:64,91", pid: 64, processName: "python3.12", port: 8765, hosts: ["127.0.0.1"] },
    ]);
  });
});

describe("toLocalHttpService", () => {
  it("枚举给的进程名优先，没有再用进程信息里的；启动时间来自进程信息", () => {
    const candidate = { key: "1:1", pid: 1, processName: null, port: 3000, hosts: ["127.0.0.1"] };
    const info: ProcessInfo = { processName: "node", startedAtMs: 5, ancestors: [100], hostMarker: null };
    expect(toLocalHttpService(candidate, "127.0.0.1", "http", info))
      .toEqual({ host: "127.0.0.1", port: 3000, pid: 1, processName: "node", scheme: "http", startedAtMs: 5 });
    expect(toLocalHttpService({ ...candidate, processName: "vite" }, "::1", "https", undefined))
      .toEqual({ host: "::1", port: 3000, pid: 1, processName: "vite", scheme: "https", startedAtMs: null });
  });
});

describe("probeHttp", () => {
  const servers: Array<http.Server | net.Server> = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => {
      server.close(resolve);
    })));
  });

  function listen(server: http.Server | net.Server): Promise<number> {
    servers.push(server);
    return new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
    });
  }

  function serve(handler: (path: string, response: http.ServerResponse) => void): Promise<number> {
    return listen(http.createServer((request, response) => handler(request.url ?? "/", response)));
  }

  it("Content-Type 是 HTML 就算确认，状态码不论", async () => {
    const port = await serve((_path, response) => {
      response.writeHead(404, { "content-type": "text/html; charset=utf-8" }).end();
    });
    await expect(probeHttp("127.0.0.1", port)).resolves.toBe("http");
  });

  it("Content-Type 不是 HTML 或没有 Content-Type 都不算", async () => {
    const json = await serve((_path, response) => {
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    await expect(probeHttp("127.0.0.1", json)).resolves.toBeNull();

    const bare = await serve((_path, response) => response.end());
    await expect(probeHttp("127.0.0.1", bare)).resolves.toBeNull();
  });

  it("跟随同端口回环地址上的跳转，按最终响应判定", async () => {
    let port = 0;
    port = await serve((path, response) => {
      if (path === "/") response.writeHead(302, { location: `http://localhost:${port}/app` }).end();
      else if (path === "/app") response.writeHead(307, { location: "/app/" }).end();
      else response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html>");
    });
    await expect(probeHttp("127.0.0.1", port)).resolves.toBe("http");
  });

  it("跳去别的端口不跟随，只看跳转响应本身；循环跳转到上限判否", async () => {
    const elsewhere = await serve((_path, response) => {
      response.writeHead(302, { location: "http://127.0.0.1:1/" }).end();
    });
    await expect(probeHttp("127.0.0.1", elsewhere)).resolves.toBeNull();

    const loop = await serve((_path, response) => {
      response.writeHead(302, { location: "/" }).end();
    });
    await expect(probeHttp("127.0.0.1", loop)).resolves.toBeNull();
  });

  // 测试用的裸 TCP 服务要把请求字节读掉：不读的话客户端的 FIN 会一直排在数据后面，
  // 服务端永远收不到 end，afterEach 里的 close 就等不到连接关闭。
  it("回非 HTTP 字节或拒绝连接都不算", async () => {
    const port = await listen(net.createServer((socket) => {
      socket.resume();
      socket.end("-ERR unknown command\r\n");
    }));
    await expect(probeHttp("127.0.0.1", port)).resolves.toBeNull();

    const closed = await listen(net.createServer());
    await new Promise((resolve) => servers.pop()!.close(resolve));
    await expect(probeHttp("127.0.0.1", closed)).resolves.toBeNull();
  });

  it("收下连接却不应答的服务在超时后判否，且不再多等一次 TLS", async () => {
    const port = await listen(net.createServer((socket) => socket.resume()));
    const started = Date.now();
    await expect(probeHttp("127.0.0.1", port)).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(2500);
  });
});

describe("localServiceUrl / localServiceLabel", () => {
  it("IPv6 加方括号，仅 https 才在标签里带协议", () => {
    const v4: LocalHttpService = {
      host: "127.0.0.1", port: 5173, pid: 1, processName: "node", scheme: "http", startedAtMs: null,
    };
    const v6: LocalHttpService = { ...v4, host: "::1", port: 8443, scheme: "https" };
    expect(localServiceUrl(v4)).toBe("http://127.0.0.1:5173/");
    expect(localServiceLabel(v4)).toBe("127.0.0.1:5173");
    expect(localServiceUrl(v6)).toBe("https://[::1]:8443/");
    expect(localServiceLabel(v6)).toBe("https://[::1]:8443");
  });
});
