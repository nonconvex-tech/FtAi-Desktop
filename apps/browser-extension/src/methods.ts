import {
  EXTERNAL_BROWSER_READ_REQUEST_TIMEOUT_MS, ExternalBrowserError, parseReadParams,
  type ExternalBrowserInfo, type ExternalReadResult, type RpcMethods,
} from "../../../packages/shared/browser/external/protocol";
import type { ChromeTabsApi } from "./chrome-api";
import { ConversationGroups } from "./groups";
import { DebuggerSessions, type ChromeDebuggerHost } from "./debugger";
import { readBrowserDocument } from "../../../packages/shared/browser/agent/browser-read-script";
import { BROWSER_AGENT_COMMAND_TIMEOUT_MS } from "../../../packages/shared/browser/agent/browser-agent-ipc-params";

function readableUrl(value: string | undefined): URL {
  try {
    const url = new URL(value ?? "");
    // 商店页属于 Chrome 禁止注入的页面，不把其拒绝误报成用户限制了网站访问。
    if (!["http:", "https:"].includes(url.protocol)
      || url.hostname === "chromewebstore.google.com"
      || (url.hostname === "chrome.google.com" && /^\/webstore(?:\/|$)/.test(url.pathname))) throw new Error();
    return url;
  } catch { throw new ExternalBrowserError("page_not_readable"); }
}

async function getTab(chrome: ChromeTabsApi, tabId: number) {
  try { return await chrome.tabs.get(tabId); }
  catch { throw new ExternalBrowserError("tab_not_found"); }
}

/**
 * 读取逻辑：调用方已确认标签页在本对话分组里，这里只管按审批时冻结的站点读正文。
 */
async function readDocument(chrome: ChromeTabsApi, externalTabId: string, tabId: number, expectedOrigin: string): Promise<ExternalReadResult> {
  const tab = await getTab(chrome, tabId);
  const url = readableUrl(tab.url);
  if (url.origin !== expectedOrigin) throw new ExternalBrowserError("page_navigated");
  if (tab.discarded) throw new ExternalBrowserError("tab_discarded");
  // 网站访问设为「点击时」时，Chrome 不拒绝注入，而是把它挂起等用户点扩展图标（4A-13），
  // 只能在注入前预检权限才能及时报错；预检接口本身出错时不拦截，仍由下面的 20 秒超时兜底。
  const permitted = await chrome.permissions.contains({ origins: [`${expectedOrigin}/*`] }).catch(() => true);
  if (!permitted) throw new ExternalBrowserError("site_access_denied");

  // 卡死页面的 executeScript 可能永不返回；只能竞速计时，不能取消已发出的注入。
  // 超时是单次业务错误，不走 RPC 连接超时，也不唤醒、刷新或切换用户的标签。
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const results = await Promise.race([
      chrome.scripting.executeScript({ target: { tabId }, func: readBrowserDocument })
        .catch(async () => {
          const current = await getTab(chrome, tabId);
          if (readableUrl(current.url).origin !== expectedOrigin) throw new ExternalBrowserError("page_navigated");
          throw new ExternalBrowserError("site_access_denied");
        }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ExternalBrowserError("read_timeout")), BROWSER_AGENT_COMMAND_TIMEOUT_MS);
      }),
    ]);
    const document = results.find(result => result.frameId === 0)?.result;
    if (!document || typeof document.url !== "string" || typeof document.title !== "string"
      || typeof document.text !== "string") throw new ExternalBrowserError("page_not_readable");
    if (readableUrl(document.url).origin !== expectedOrigin) throw new ExternalBrowserError("page_navigated");
    if (document.contentType !== "text/html" && document.contentType !== "application/xhtml+xml") {
      throw new ExternalBrowserError("page_not_readable");
    }
    return { tabId: externalTabId, url: document.url, title: document.title, text: document.text, truncated: false };
  } finally { clearTimeout(timer); }
}

/**
 * 一次读取（含读前注入光晕）整体的时限。
 *
 * 页面被扩展不知道的对话框阻塞时（这一轮没挂过调试器，收不到弹出事件），注入光晕的脚本就先卡住了，
 * 读正文自己的 20 秒计时还没开始；FtAi 等满 25 秒兜底，不设这个时限就会把整条连接当成断线。
 * 取 FtAi 兜底减 3 秒：留出回应传回 FtAi 的余量，同时不挤占读正文自己的 20 秒。3 秒没有实测依据。
 */
const READ_DEADLINE_MS = EXTERNAL_BROWSER_READ_REQUEST_TIMEOUT_MS - 3_000;

/**
 * 扩展方法（分组方法与调试器转发）：除了 browser.info，全部以对话分组为边界，由 ConversationGroups 强制。
 * groups 由 background 在顶层构造后传进来（它要在顶层注册 tabs.onUpdated）；缺省值只给测试用。
 */
export function createExtensionMethods(
  chrome: ChromeTabsApi, info: ExternalBrowserInfo,
  groups: ConversationGroups = new ConversationGroups(chrome, info.instanceId),
  debuggers?: DebuggerSessions,
): RpcMethods {
  // 调试器会话懒构造：旧调用方式（只传 chrome 和 info）的假 Chrome 没有 debugger 接口，
  // 构造时就要注册监听，不能让它连累只用分组方法的场景
  let sessions = debuggers;
  const debuggerSessions = () => sessions ??= new DebuggerSessions(chrome as ChromeDebuggerHost, groups, info.instanceId);
  return {
    "browser.info": () => ({ ...info }),
    "group.list": (params) => groups.list(params as never),
    "tabs.open": (params) => groups.open(params as never),
    async "tabs.read"(params) {
      const read = parseReadParams(params);
      // 读正文算本轮做事，分组名 ⏳；在第一个 await 之前登记，保证排在随后的 turn.end 之前
      const working = groups.markWorking(read);
      const { tabId } = await groups.resolveTab(read);
      // 已知页面挂着对话框就立即报，带上类型与文字，不注入光晕、不注入读正文脚本（都会卡在被阻塞的页面里）。
      // 只查已经建好的调试器会话：还没建说明这一轮没挂过调试器，也就无从知道有没有对话框
      const dialog = sessions?.pendingDialog(tabId);
      if (dialog) throw new ExternalBrowserError("dialog_pending", dialog);
      let expired = false;
      // 亮光晕（本轮碰到这个标签页，保持到这一轮结束）与读正文一起计入整体时限：
      // 页面被扩展不知道的对话框阻塞时，注入会先卡在光晕上
      const reading = (async () => {
        await working;
        await groups.touchTab(read.conversationId, tabId);
        // 整体时限已经报了超时：页面恢复后不再补读（结果没人要了，还会往页面里多注入一次脚本）
        if (expired) throw new ExternalBrowserError("read_timeout");
        return readDocument(chrome, read.tabId, tabId, read.expectedOrigin);
      })();
      reading.catch(() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          reading,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              expired = true;
              reject(new ExternalBrowserError("read_timeout"));
            }, READ_DEADLINE_MS);
          }),
        ]);
      } finally { clearTimeout(timer); }
    },
    "tabs.close": (params) => groups.close(params as never),
    "group.close": (params) => groups.closeGroup(params as never),
    // 调试命令转发与一轮结束；按网址导航、前进后退也走调试器，所以没有 tabs.navigate。
    // turn.end 同时让分组改 ✅、撤光晕，没挂过调试器的对话也一样（由调试器会话转给分组模块）
    "debugger.send": (params) => debuggerSessions().send(params),
    "turn.end": (params) => debuggerSessions().turnEnd(params),
    // 用户在同一轮里亲手发了消息，清掉这个对话本轮的取消标记
    "debugger.resume": (params) => debuggerSessions().resume(params),
  };
}
