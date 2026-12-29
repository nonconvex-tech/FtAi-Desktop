import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import type { UpdateIdentity } from "../packages/shared/ipc/updater";

vi.mock("electron", () => ({ app: { getPath: () => tmpdir() }, net: {} }));

import { setFailureSink } from "../apps/electron/main/failure-boundary";
import { fetchUpdateDecision } from "../apps/electron/main/updater/update-policy";

const identity: UpdateIdentity = { isInternal: false, channelPreference: "unset" };
const decide = (respond: () => Promise<Response>) => fetchUpdateDecision("0.16.0", identity, respond);

it("归一化决策；不认识的取值按最保守的处理", async () => {
  expect(await decide(async () => Response.json({ action: "forced", channel: "beta", target_version: "0.17.0", feed_url: "https://example.test/0.17.0", rollout_hit: true })))
    .toEqual({ action: "forced", channel: "beta", targetVersion: "0.17.0", feedUrl: "https://example.test/0.17.0", rolloutHit: true });
  expect(await decide(async () => Response.json({ action: "later", channel: "nightly", target_version: "", rollout_hit: 1 })))
    .toEqual({ action: "optional", channel: "stable", targetVersion: null, feedUrl: null, rolloutHit: false });
});

it("任何失败都给 null，由调用方回落到默认源；原因照规则上报，断网不报", async () => {
  const reported: string[] = [];
  setFailureSink((_error, { category, diagnostic }) => { reported.push([category, diagnostic.httpStatus].filter(Boolean).join(" ")); });
  try {
    expect(await decide(async () => { throw new Error("net::ERR_INTERNET_DISCONNECTED"); })).toBeNull();
    expect(reported).toEqual([]);
    expect(await decide(async () => { throw new Error("net::ERR_CERT_AUTHORITY_INVALID"); })).toBeNull();
    expect(await decide(async () => { throw new DOMException("aborted", "TimeoutError"); })).toBeNull();
    expect(await decide(async () => new Response("bad gateway", { status: 502 }))).toBeNull();
    expect(await decide(async () => new Response("<html>"))).toBeNull();
    // 与上一个是同一种失败，每次运行只报一次
    expect(await decide(async () => Response.json(null))).toBeNull();
    expect(reported).toEqual(["tls_untrusted", "timeout", "server 502", "server"]);
  } finally {
    setFailureSink(undefined);
  }
});
