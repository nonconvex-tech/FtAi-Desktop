const platformDescription = typeof navigator === "undefined"
  ? ""
  : navigator.platform || navigator.userAgent;

/** 是否 macOS：决定 mod 修饰键取 metaKey 还是 ctrlKey，以及快捷键的显示符号 */
export const isMac = /Mac|iPhone|iPad/.test(platformDescription);

/** 是否 Windows：路径解析需要按平台区分盘符与反斜杠规则。 */
export const isWindows = /Win/.test(platformDescription);
