/** 去掉 macOS Bonjour 的 `.local` 后缀，呈现更易读的设备名。 */
export function friendlyName(raw: string, fallback: string) {
  const cleaned = raw.trim().replace(/\.local$/i, '')
  return cleaned || fallback
}
