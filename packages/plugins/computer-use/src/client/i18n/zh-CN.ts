// 电脑操控设置页的文案。键按页面上的分区组织，不用中文原文当键。
const zhCN = {
  title: '电脑操控',
  description: '允许模型读取并操作本机应用。是否先征求你的同意取决于对话的权限设置，默认会先问；「始终允许的应用」不再问。',
  loading: '正在读取权限状态…',
  permissions: {
    title: '系统权限',
    description: '缺少权限时，对应的操作不可用。',
    status: {
      granted: '已授权',
      denied: '未授权',
      unknown: '未知',
    },
    request: '去授权',
    retry: '重试',
    refresh: '刷新权限状态',
    refreshed: '权限状态已刷新',
    accessibility: {
      name: '辅助功能',
      description: '读取窗口内容、点击按钮需要它。',
    },
    screenRecording: {
      name: '屏幕录制',
      description: '查看窗口画面需要它。',
    },
    inputMonitoring: {
      name: '输入监控',
      description: '判断你是否正在使用键鼠、从而让路给你，需要它。',
    },
  },
  // Windows 桌面会话没有 macOS 的三项系统隐私开关，用一行简洁说明替代权限卡片
  windowsNote: {
    title: '系统权限',
    description: 'Windows 桌面会话内可直接使用，无需额外开启隐私权限；受系统安全限制，以管理员身份运行的应用窗口暂不支持操控。',
    status: '就绪',
  },
  // 画中画：真实屏幕上的光标开关
  cursor: {
    title: '在屏幕上显示操控光标',
    description: '操控应用时，在被操控的窗口上显示一个圆点，标出正在操作的位置。关掉后画中画里的光标照常显示。',
    loadFailed: '读取这项设置失败，暂按开着显示。',
    saveFailed: '没能保存这项设置，请重试。',
  },
  apps: {
    title: '始终允许的应用',
    description: '这些应用里的操作不再逐次询问。',
    empty: '还没有始终允许的应用。模型询问时选择「始终允许」后会出现在这里。',
    remove: '移除',
    removeConfirmTitle: '移除「{name}」？',
    removeConfirmDescription: '移除后，模型再操作这个应用时会重新征求你的同意。',
    cancel: '取消',
    confirmRemove: '移除',
  },
  errors: {
    internal: '读取权限状态失败，请重试。',
    loadApps: '读取始终允许的应用失败，请重试。',
    permissionDenied: '没有完成授权，请在系统设置里手动开启。',
  },
  // 对话「来源」卡片里的区块：本对话已允许的应用
  sessionGrants: {
    title: '电脑操控',
    // 撤销按钮的 tooltip 与读屏名，带上这一行的应用名
    revoke: '撤销「{name}」的本对话授权',
    revokeFailed: '撤销失败，请稍后重试',
  },
  // 菜单栏图标菜单里的一块：这一行、没有对话在用电脑时的空状态、停止一个对话的操控。
  // apps 是按界面语言列好的应用名；应用多时只列前几个，total 是这个对话在用的应用总数，more 是没列出的个数
  tray: {
    title: '电脑操控',
    empty: '没有进行中的操控',
    stop: '停止使用 {apps}',
    stopMore: '停止使用 {apps} 等 {total} 个应用',
  },
}

export default zhCN
export type ComputerUseMessages = typeof zhCN
