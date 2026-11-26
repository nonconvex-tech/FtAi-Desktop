export default {
  greet: { title: '宿主问候', description: '调用插件自己的 Remote 服务，不经过模型。', send: '问候', again: '再问候一次', name: '问候对象', defaultName: '世界', value: '你好，{name}！', count: '已累计问候 {count} 次', failed: '问候失败，请确认插件后端已启用后重试。' },
  page: { title: '计数示例', description: '在当前插件内体验计数与语言切换。' },
  counter: { title: '计数', description: '停用后资源会释放，启用后重新读取本机偏好。', value: '已计数 {count} 次', increment: '增加一次', reset: '重置', failed: '无法保存计数，请重试。' },
  card: { title: '计数卡片', description: '代码块内容由当前插件解析。' },
}
