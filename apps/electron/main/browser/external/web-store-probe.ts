import { app, session } from "electron";
import type { WebStoreProbeResult } from "@shared/browser/external/protocol";

/**
 * 请求一次 Chrome 应用商店更新服务的结果：
 * - `response`：拿到了 HTTP 回应（状态码 + 正文原样）；
 * - `failed`：请求没有拿到回应，`reason` 标记原因（超时 / 连不上等网络错误）。
 */
export type WebStoreRequestOutcome =
  | { kind: "response"; status: number; body: string }
  | { kind: "failed"; reason: "timeout" | "network" };

/**
 * 探测的超时：设置页「正在检查…」最多停这么久，超时按访问不了，界面改给离线包。
 * 5 秒无依据：在「等得住」与「慢网络下误判访问不了」之间取的值。
 */
const PROBE_TIMEOUT_MS = 5_000;

/**
 * 开发版专用：把探测地址整个换掉（比如换成连不上的地址），用来走查「访问不了」的界面。
 * 只在未打包的开发版读，正式安装包里设了也不生效，避免用户环境里被人改掉探测目标。
 */
const DEV_PROBE_URL_ENV = "FTAI_DEV_WEB_STORE_PROBE_URL";

/** 非持久 Session：不带任何网页登录态与缓存，只沿用 Chromium 的系统代理配置（含 PAC），与用户的 Chrome 走同一类线路。 */
const PROBE_PARTITION = "ftai-web-store-probe";

/** 只认 `name="value"` 形式的属性，更新服务的回应就是这种写法；读不出来的属性当作没有。 */
function readAttributes(source: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of source.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)) attributes.set(match[1]!, match[2]!);
  return attributes;
}

/**
 * 按应用商店更新服务的回应判定能否访问应用商店（纯函数）：
 * 只认 200 且正文里本扩展 ID 的条目，能访问 / 条目未发布之外一律按访问不了。
 */
export function classifyWebStoreResponse(outcome: WebStoreRequestOutcome, extensionId: string): WebStoreProbeResult {
  if (outcome.kind !== "response" || outcome.status !== 200) return "unreachable";
  const body = outcome.body.trim();
  // 要求是一份完整的更新服务回应：被截断、代理换成登录页或别的格式（HTML、JSON）时都读不出完整的 gupdate，按访问不了
  if (!/^(<\?xml[^>]*\?>\s*)?<gupdate\b/.test(body) || !body.endsWith("</gupdate>")) return "unreachable";
  // app 元素要么自闭合（条目未发布时就是这样），要么有完整的 </app>；只看本扩展 ID 的那一个
  for (const match of body.matchAll(/<app\b([^>]*?)(?:\/>|>([\s\S]*?)<\/app>)/g)) {
    const attributes = readAttributes(match[1] ?? "");
    if (attributes.get("appid") !== extensionId) continue;
    const status = attributes.get("status");
    if (status === "error-unknownApplication") return "unpublished";
    if (status !== "ok") return "unreachable";
    // 条目在、而且这一次真能拿到安装包（updatecheck 也是 ok）才算能访问；noupdate、error-* 都装不上，按访问不了
    const updatecheck = /<updatecheck\b([^>]*?)\/?>/.exec(match[2] ?? "");
    return updatecheck && readAttributes(updatecheck[1] ?? "").get("status") === "ok" ? "reachable" : "unreachable";
  }
  return "unreachable";
}

/**
 * 更新检查的地址。参数照 Chrome 自己检查扩展更新时的写法：`x` 里只带扩展 ID 与 `uc`，**不带扩展版本号**——
 * 带上已装的版本时商店会回 noupdate，看不出这一次能不能真拿到安装包。`prodversion` 填应用内置的 Chromium 版本，
 * 它总高于扩展要求的最低 Chrome 版本。
 */
function webStoreUpdateUrl(extensionId: string): string {
  const override = !app.isPackaged ? process.env[DEV_PROBE_URL_ENV]?.trim() : undefined;
  if (override) return override;
  // 读不到内置 Chromium 版本时的兜底，取值无依据
  const prodversion = process.versions.chrome ?? "146.0.0.0";
  return "https://clients2.google.com/service/update2/crx?response=updatecheck&acceptformat=crx3"
    + `&prodversion=${encodeURIComponent(prodversion)}&x=id%3D${encodeURIComponent(extensionId)}%26uc`;
}

/** 向应用商店更新服务请求一次本扩展的更新检查，交回请求结果（不抛错，失败以 `failed` 交回）。 */
export async function requestWebStoreUpdate(extensionId: string): Promise<WebStoreRequestOutcome> {
  const controller = new AbortController();
  // 超时覆盖整个请求，包括读正文：回应头到了、正文迟迟不来也按超时算，不让「正在检查…」一直挂着
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await session.fromPartition(PROBE_PARTITION, { cache: false }).fetch(webStoreUpdateUrl(extensionId), {
      // 不带凭据、不跟随跳转：被重定向（比如到登录页或拦截页）时不会去跳转目标，拿到的不是成功回应，按访问不了
      credentials: "omit",
      redirect: "manual",
      signal: controller.signal,
    });
    return { kind: "response", status: response.status, body: await response.text() };
  } catch {
    return { kind: "failed", reason: controller.signal.aborted ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
  }
}

/** 探测一次能否访问应用商店：请求更新服务并按回应判定，失败也以结果交回。 */
export async function probeWebStore(extensionId: string): Promise<WebStoreProbeResult> {
  return classifyWebStoreResponse(await requestWebStoreUpdate(extensionId), extensionId);
}
