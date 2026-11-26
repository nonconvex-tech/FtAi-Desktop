/**
 * 浏览器权限按「站点」（http(s) 的 origin）记，渲染进程的名单、主进程的 expectedOrigin 核对共用这里的规范化。
 *
 * 规范化交给 URL 解析：主机小写、去掉默认端口（`https://A.com:443` 与 `https://a.com` 是同一站点），
 * 协议与非默认端口不同就不是同一站点。两侧各写一套规则会出现「名单里有、核对时却对不上」的错位。
 */

/** 网址所在的站点；不是 http(s) 的网址（about:blank、file:、data: 等没有站点的页）返回 null。 */
export function siteOriginOf(url: unknown): string | null {
  if (typeof url !== "string" || !url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

/**
 * 把一个「站点」字符串规范化：必须是 http(s) 的 origin 本身，带路径、查询、片段或账号的是网址而不是站点，返回 null。
 * 存盘的名单、IPC 参数里的站点都过这一道，坏值一律当作没有。
 */
export function normalizeSiteOrigin(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password) return null;
  return parsed.origin;
}
