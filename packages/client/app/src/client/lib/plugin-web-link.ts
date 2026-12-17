/** 插件通过右栏打开链接时只接受绝对网页地址，不能借此访问本机文件或触发应用协议。 */
export function pluginWebLink(url: string): string {
  const parsed = new URL(url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported_protocol')
  return parsed.href
}
