import type {
  OnBeforeSendHeadersListenerDetails,
  Session,
  WebRequestFilter,
} from "electron";
import { version as packageVersion } from "../../../package.json";
import { MCP_APP_PROTOCOL_SCHEME } from "./mcp-app-sandbox";
import { addRequestHeaderRule } from "./request-headers";

const OPENSTREETMAP_TILE_ORIGIN = "https://tile.openstreetmap.org/";
const OPENSTREETMAP_TILE_FILTER: WebRequestFilter = {
  urls: [`${OPENSTREETMAP_TILE_ORIGIN}*`],
};

const FTAI_CONTACT_URL = "https://ftai.chat";

function normalizedVersion(version: string): string {
  const value = version.trim().replace(/[^0-9A-Za-z._-]/g, "-");
  return value || "unknown";
}

export function buildMcpAppHttpUserAgent(version: string): string {
  return `FtAi-Desktop/${normalizedVersion(version)} (+${FTAI_CONTACT_URL})`;
}

function headerKey(headers: Record<string, string>, name: string): string | undefined {
  const target = name.toLowerCase();
  return Object.keys(headers).find((key) => key.toLowerCase() === target);
}

/**
 * OSM 将 Electron 中的 MCP App 视为原生桌面客户端：使用稳定、可联系的产品 UA，
 * 并移除自定义 scheme 产生的无效网页 Referer；绝不伪造为 ftai.chat 网页流量。
 */
export function identifyOpenStreetMapTileRequest(
  details: Pick<OnBeforeSendHeadersListenerDetails, "referrer" | "requestHeaders">,
  userAgent: string,
): Record<string, string> {
  const headers = { ...details.requestHeaders };
  const userAgentKey = headerKey(headers, "User-Agent") ?? "User-Agent";
  headers[userAgentKey] = userAgent;

  const refererKey = headerKey(headers, "Referer");
  const referer = refererKey ? headers[refererKey] : details.referrer;
  if (referer?.startsWith(`${MCP_APP_PROTOCOL_SCHEME}:`)) {
    if (refererKey) delete headers[refererKey];
  }
  return headers;
}

/** 为 MCP App 的 OSM 瓦片流量安装可识别的原生客户端身份与失败诊断。 */
export function installMcpAppNetworkPolicy(
  browserSession: Session,
  appVersion = packageVersion,
): void {
  const userAgent = buildMcpAppHttpUserAgent(appVersion);
  let firstRequestLogged = false;
  const reportedStatuses = new Set<number>();

  addRequestHeaderRule(browserSession, {
    urls: OPENSTREETMAP_TILE_FILTER.urls,
    rewrite: (details) => {
      if (!details.url.startsWith(OPENSTREETMAP_TILE_ORIGIN)) return undefined;
      const requestHeaders = identifyOpenStreetMapTileRequest(details, userAgent);
      if (!firstRequestLogged) {
        firstRequestLogged = true;
        console.info("[McpAppNetwork] 已识别首个 OSM 瓦片请求", {
          operation: "osm_tile_request_identify",
          result: "accepted",
          resourceType: details.resourceType,
          nativeClient: true,
          customSchemeRefererRemoved: details.referrer.startsWith(`${MCP_APP_PROTOCOL_SCHEME}:`),
        });
      }
      return { requestHeaders };
    },
  });

  browserSession.webRequest.onCompleted(OPENSTREETMAP_TILE_FILTER, (details) => {
    if (details.statusCode < 400 || reportedStatuses.has(details.statusCode)) return;
    reportedStatuses.add(details.statusCode);
    console.warn("[McpAppNetwork] OSM 瓦片请求失败", {
      operation: "osm_tile_request_complete",
      result: "rejected",
      statusCode: details.statusCode,
      statusLine: details.statusLine,
      resourceType: details.resourceType,
      fromCache: details.fromCache,
    });
  });
}
