/**
 * 插件公开接口里打开网页的几个入口（`openExternal`、`openInApp`、`openInSidePanel`）共用的地址校验。
 * 插件可能来自第三方：只放行 http(s)，免得经系统的 openExternal 拉起本机程序或打开本地文件。
 * @param url - 插件给的地址。
 * @returns 解析后的地址。
 */
export function httpLink(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("invalid link");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("only http(s) links can be opened");
  return parsed;
}
