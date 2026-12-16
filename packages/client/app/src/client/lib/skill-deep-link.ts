import { isInternalUser } from "./internal-user.ts";
import type { User } from "../types/index.ts";

export interface SkillDeepLinkRequest {
  name: string;
  url: string;
  origin?: string;
}

export type SkillDeepLinkParseResult =
  | { kind: "ignored" }
  | { kind: "invalid" }
  | { kind: "install"; request: SkillDeepLinkRequest };

export type SkillDeepLinkAccess =
  | "allowed"
  | "authenticationRequired"
  | "internalOriginRequired";

/** 与宿主 `is_skill_name` 一致的 kebab-case 名称；长度须小于 64。 */
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** 只接受不带用户名密码的 http(s) 地址；其它情况返回 null。 */
function parseHttpUrl(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return null;
  return url;
}

/** deeplink 是整体请求：未登录时全部拒绝；外部身份携带 Origin 时也不能降级安装。 */
export function getSkillDeepLinkAccess(
  request: SkillDeepLinkRequest,
  user: User | null,
  authenticated: boolean,
): SkillDeepLinkAccess {
  if (!authenticated || !user) return "authenticationRequired";
  if (request.origin && !isInternalUser(user)) return "internalOriginRequired";
  return "allowed";
}

/**
 * 仅消费 `ftai://skills/install`，避免登录回调等其它 ftai 链接被误判为安装请求。
 * URL 与名称在进入后端前先做同等强度的校验；后端仍会重复校验安全边界。
 */
export function parseSkillDeepLink(value: string): SkillDeepLinkParseResult {
  let link: URL;
  try {
    link = new URL(value);
  } catch {
    return value.toLowerCase().startsWith("ftai://skills/install")
      ? { kind: "invalid" }
      : { kind: "ignored" };
  }

  if (link.protocol !== "ftai:" || link.hostname !== "skills" || link.pathname !== "/install") {
    return { kind: "ignored" };
  }
  if (link.username || link.password || link.port || link.hash) return { kind: "invalid" };

  const names = link.searchParams.getAll("name");
  const urls = link.searchParams.getAll("url");
  const origins = link.searchParams.getAll("origin");
  if (names.length !== 1 || urls.length !== 1 || origins.length > 1) {
    return { kind: "invalid" };
  }

  const name = names[0].trim();
  if (name.length >= 64 || !SKILL_NAME_PATTERN.test(name)) return { kind: "invalid" };

  const source = parseHttpUrl(urls[0]);
  if (!source) return { kind: "invalid" };

  let origin: string | undefined;
  if (origins.length === 1) {
    const parsedOrigin = parseHttpUrl(origins[0]);
    // 白名单按精确 origin 授权，不接受会在宿主规范化时被悄悄丢弃的路径或查询参数。
    if (!parsedOrigin || parsedOrigin.pathname !== "/" || parsedOrigin.search || parsedOrigin.hash) {
      return { kind: "invalid" };
    }
    origin = parsedOrigin.origin;
  }

  return {
    kind: "install",
    request: { name, url: source.toString(), ...(origin ? { origin } : {}) },
  };
}
