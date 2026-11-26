/**
 * Agent 导航目标的协议白名单。
 *
 * `file:` 放行：Agent 本来就有不受目录限制的文件读取能力（沙箱只约束写，见
 * `SandboxPolicy::WorkspaceWrite` 的 `writable_roots`），挡住 `file:` 没有安全收益，
 * 只会让它看不了本地产物预览。
 *
 * `javascript:` 必须挡：放行等于从后门恢复了明确决定不暴露的任意 JS 执行能力。
 */

export type BrowserUrlVerdict =
  | { ok: true; url: string }
  | { ok: false; code: "blocked-protocol" | "malformed" };

export const BROWSER_AGENT_ALLOWED_PROTOCOLS = ["http:", "https:", "file:"] as const;

const ALLOWED_PROTOCOLS = new Set<string>(BROWSER_AGENT_ALLOWED_PROTOCOLS);

export function checkAgentNavigationUrl(raw: string): BrowserUrlVerdict {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, code: "malformed" };
  }

  // about: 只放行空白页；about:config 一类是浏览器内部页，不是 Agent 该去的地方
  if (parsed.protocol === "about:") {
    return parsed.href === "about:blank"
      ? { ok: true, url: "about:blank" }
      : { ok: false, code: "blocked-protocol" };
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    return { ok: false, code: "blocked-protocol" };
  }
  return { ok: true, url: parsed.toString() };
}
