const DEFAULT_FTAI_BASE_URL = "https://ftai.chat";

/** 去掉末尾斜杠；只接受不带凭据、查询与片段的绝对 http(s) 地址，配错时启动即报错而不是拼出错误链接。 */
export function normalizeBaseUrl(value: string, variableName: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  const url = new URL(trimmed);
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.host) {
    throw new Error(`${variableName} must be an absolute http or https URL`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${variableName} must not contain credentials, query, or hash`);
  }
  return trimmed;
}

/**
 * FTAI 网站基址，只用来拼在系统浏览器里打开的页面地址（如账号管理页）；界面不向它发请求，请求都由宿主发出。
 * 与宿主 ftai-account 的 `ftaiBaseUrl` 是同一个值（主进程经环境变量给出），可带部署路径。
 */
export const FTAI_BASE_URL = normalizeBaseUrl(
  import.meta.env?.VITE_FTAI_BASE_URL || DEFAULT_FTAI_BASE_URL,
  "VITE_FTAI_BASE_URL",
);
