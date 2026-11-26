const zhCN = {
  label: '终端',
  newTerminal: '新建终端',
  /** 标签提示里跟在目录后面的退出标记。 */
  exitedBadge: '已退出',
  inputLabel: '终端输入',
  tooMuchOutput: '输出内容过多，请手动逐行查看',
  exited: '终端进程已退出（代码：{code}）',
  errors: {
    startFailed: '无法启动终端',
    inputTooLarge: '粘贴的内容过多，没有发送到终端',
    terminalLimit: '这个对话里的终端已达上限，请先关闭不用的终端',
    connectionLost: '终端连接已断开，请关闭后重新打开',
  },
  search: {
    label: '在终端中查找',
    placeholder: '查找',
    count: '{active}/{total}',
    overLimit: '{total}+',
    noResults: '无结果',
    previous: '上一个匹配项',
    next: '下一个匹配项',
    caseSensitive: '区分大小写',
    regex: '使用正则表达式',
    close: '关闭查找',
  },
  contextMenu: {
    copy: '复制',
    paste: '粘贴',
    selectAll: '全选',
    clear: '清屏',
    find: '查找',
  },
}

export default zhCN
export type TerminalMessages = typeof zhCN
