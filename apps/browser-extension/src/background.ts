import { BrowserExtensionConnection } from "./connection";
import { ConversationGroups } from "./groups";
import type { ChromeApi } from "./chrome-api";

declare const chrome: ChromeApi;
declare const __NATIVE_HOST_NAME__: string;

// 分组对象必须在顶层同步构造：它在构造时注册 tabs.onUpdated，worker 被回收后才能被拖入拖出事件唤醒
let connection: BrowserExtensionConnection;
const groups = new ConversationGroups(chrome, () => connection.currentInstanceId);
// 调试器会话由连接对象在构造时一并建好（同样在顶层同步注册监听器），见 BrowserExtensionConnection 的构造函数说明
connection = new BrowserExtensionConnection(chrome, __NATIVE_HOST_NAME__, navigator.userAgent, groups);
function start(): void {
  void connection.start().catch((error: unknown) => { console.warn("[FtAi browser] connection_failed", error); });
}
// Chrome 回收 worker 后会用闹钟重新加载脚本，监听器必须在任何异步初始化之前同步注册。
chrome.alarms.onAlarm.addListener(alarm => connection.handleAlarm(alarm));
chrome.runtime.onStartup.addListener(start);
start();
