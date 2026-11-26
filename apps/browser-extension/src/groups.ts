import type { ChromeTab, ChromeTabGroup, ChromeTabsApi } from "./chrome-api";
import {
  ExternalBrowserError, makeExternalTabId, parseCloseResult, parseExternalTabId, parseGroupParams,
  parseOpenParams, parseTabParams,
  type ExternalCloseResult, type ExternalGroupCloseResult, type ExternalGroupParams, type ExternalGroupTab,
  type ExternalNavigationResult, type ExternalOpenParams, type ExternalTabParams,
} from "../../../packages/shared/browser/external/protocol";
import { BROWSER_AGENT_COMMAND_TIMEOUT_MS } from "../../../packages/shared/browser/agent/browser-agent-ipc-params";
import { AGENT_GLOW_INJECTION_STYLE, hideAgentGlow, showAgentGlow } from "./overlay";

/**
 * 每个 FtAi 对话在 Chrome 里有一个自己的标签页分组，扩展只操作分组里的标签页。
 *
 * - 分组边界在这里强制：不在本对话分组里的标签页一律 `tab_not_in_group`，不能只靠模型或主进程过滤；
 * - 「对话 → 分组」的记录存在 storage.local，跨 worker 回收与 FtAi 重启保留；每次用之前先确认分组还在，
 *   不在就当没有（手动关掉、Chrome 重启后分组 ID 变了都属于这种），下次打开时新建，不按标题去猜；
 * - 分组里的标签页分两种来源：FtAi 自己开的（关闭时真的关掉），用户拖进来的（关闭时只移出分组，
 *   拖进来时所在的站点记下来，供 FtAi 判断「用户已同意读取」）。
 */
const STORAGE_KEY = "ftaiConversationGroups";
// Chrome 分组标题太长会挤占标签栏；截断只影响显示，不影响对应关系（60 沿用原值，无依据）。「FtAi - 」前缀不算在内
const MAX_GROUP_TITLE = 60;
// 分组名的固定前缀，中英文都不翻译
const GROUP_TITLE_PREFIX = "FtAi - ";
// 光晕只是装饰：注入卡住（页面被扩展不知道的对话框阻塞）时最多等这么久，不能拖住请求本身。与移光标的注入时限同取 3 秒，无实测依据
const GLOW_INJECT_MS = 3_000;
// 关有未保存内容的页时 chrome.tabs.remove 会弹「离开此网站？」，没人点之前一直不返回（实测）。
// 等这么久还没关掉就当作被拦下：按「留下」处理。整个 group.close 要在 FtAi 10 秒请求时限内返回：
// 等关闭 2s + 处理弹窗（附着 / 点留下 / 卸载各 ≤2s）≤ 8s
const REMOVE_WAIT_MS = 2_000;
// 整个 group.close 要在 FtAi 的 10 秒请求时限内返回：单个页面最多处理这么久，超了就放弃（计入 released，页面留给用户）
const CLOSE_ONE_PAGE_BUDGET_MS = 8_000;
interface GroupRecord {
  groupId: number;
  /** FtAi 自己开的标签页 */
  agentTabIds: number[];
  /** 用户拖进来的标签页 → 拖进来时的站点 */
  handedOver: Record<string, string>;
  /**
   * 本对话的页面弹出的独立小窗里的标签页：不在分组里，但记为本对话的页面、算 FtAi 开的。
   * 和分组对应表存在同一处存储，扩展后台重启后仍认得；旧记录没有这个字段，读取时按空处理。
   */
  popupTabIds?: number[];
}
type Records = Record<string, GroupRecord>;

/**
 * 一个对话这一轮在 Chrome 里的状态，只在内存里（扩展后台重启后丢掉，见 endTurn 的兜底）。
 * - working：本轮已经做过事（开页、读、截图、调试动作、关页；只列标签页不算），分组名是 ⏳；
 * - title：最近一次请求带来的对话标题，断线收尾、turn.end 没带标题时用它写 ✅；
 * - glowTabs：本轮碰过的标签页，光晕从第一次碰到起一直亮到这一轮结束。
 */
interface TurnState { working: boolean; title: string; glowTabs: Set<number> }

/**
 * 分组名「⏳ FtAi - 对话标题」/「✅ FtAi - 对话标题」：标题部分合并空白、去掉首尾空白，
 * 超过 60 个字截断并加「…」（按字符计，不把多字节字符截成半个）。
 */
function groupTitle(icon: "⏳" | "✅", title: string): string {
  const clean = title.replace(/\s+/g, " ").trim();
  const characters = [...clean];
  const shown = characters.length > MAX_GROUP_TITLE ? characters.slice(0, MAX_GROUP_TITLE).join("") + "…" : clean;
  return `${icon} ${GROUP_TITLE_PREFIX}${shown}`;
}

function webOrigin(url: string | undefined): string | null {
  try {
    const parsed = new URL(url ?? "");
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch { return null; }
}

export class ConversationGroups {
  private lock: Promise<unknown> = Promise.resolve();
  /**
   * 关页被「离开此网站？」拦下时的善后（由调试器会话挂上）：把弹窗按「留下」处理。
   * 没有调试器会话（旧调用方式）时不做，页面上的弹窗留给用户。
   */
  onCloseBlocked?: (tabId: number) => Promise<void>;
  /**
   * 先挂调试器、用 Page.close 关页（由调试器会话挂上）：
   * 弹出「离开此网站？」时当场按「留下」处理，返回 "kept"；关掉返回 "closed"；挂不上等情况返回 "unavailable"，调用方退回 tabs.remove。
   * 真实 Chrome 里 tabs.remove 引起的确认框事后点不掉，所以对有未保存内容的页不能先走 tabs.remove。
   */
  closeByPage?: (tabId: number) => Promise<"closed" | "kept" | "unavailable">;
  private get instanceId(): string { return typeof this.instance === "function" ? this.instance() : this.instance; }
  private readonly loadWaiters = new Map<number, Set<() => void>>();
  /** 各对话这一轮的状态（⏳ / ✅ 与光晕）。 */
  private readonly turns = new Map<string, TurnState>();
  /**
   * 每个对话的分组名变更排成一队按调用顺序执行。
   * 「本轮第一次做事」改 ⏳ 与 turn.end 改 ✅ 都是异步的（要读存储、调 Chrome），并发时后发出的可能先落地；
   * 排队后，turn.end 之前发出的 ⏳ 一定先落地、不会盖掉随后的 ✅。
   */
  private readonly statusQueues = new Map<string, Promise<void>>();
  /**
   * 每个标签页的光晕亮 / 撤各排一队。光晕不跟分组名排在同一队里：一个标签的注入卡住
   * （页面被扩展不知道的对话框阻塞，最多等 3 秒）时，不能拖慢同一对话里别的标签的命令；同一个标签上撤光晕
   * 仍一定排在亮光晕之后。
   */
  private readonly glowQueues = new Map<number, Promise<void>>();

  /**
   * instanceId 可以是函数：background 要在顶层构造本对象（为了注册监听器），那时连接还没初始化、
   * 实例 ID 还不知道，只能在用到时再取。
   */
  constructor(private readonly chrome: ChromeTabsApi, private readonly instance: string | (() => string)) {
    // MV3 的 worker 必须在顶层同步注册监听器才能被事件唤醒；background 在顶层构造本对象
    chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => this.handleTabUpdated(tabId, changeInfo, tab));
    // 标签页被 Chrome 休眠后换 ID：记录里的旧 ID 要跟着挪，否则 FtAi 开的页会被当成拖入页（归档时只移出不关闭）
    chrome.tabs.onReplaced?.addListener((added, removed) => { void this.handleTabReplaced(added, removed).catch(() => {}); });
    // 页面被关掉（模型用 Page.close 关页，或用户自己关）：记录里不能留着已经不存在的 ID
    chrome.tabs.onRemoved?.addListener((tabId) => { void this.forgetTab(tabId).catch(() => {}); });
  }

  /** 标签页没了：把它从所有对话的记录里清掉（FtAi 开的、拖入站点、小窗）。没有相关记录时不写存储。 */
  async forgetTab(tabId: number): Promise<void> {
    await this.mutate((records) => {
      let changed = false;
      for (const record of Object.values(records)) {
        if (record.agentTabIds.includes(tabId)) { record.agentTabIds = record.agentTabIds.filter(id => id !== tabId); changed = true; }
        if (record.popupTabIds?.includes(tabId)) { record.popupTabIds = record.popupTabIds.filter(id => id !== tabId); changed = true; }
        if (record.handedOver[String(tabId)] !== undefined) { delete record.handedOver[String(tabId)]; changed = true; }
      }
      return changed;
    });
  }

  /**
   * 关一个 FtAi 开的页：等它关掉，被「离开此网站？」拦下（超时没关）就不关，弹窗按「留下」处理，页面留给用户。
   * 返回 true 表示真的关掉了。
   */
  private async removeOrKeep(tabId: number, viaPage = false): Promise<boolean> {
    const outcome = viaPage ? await this.closeByPage?.(tabId).catch((): "unavailable" => "unavailable") : undefined;
    if (outcome === "closed") return true;
    if (outcome === "kept") return false;     // 确认框已按「留下」处理，不再调用 tabs.remove
    let timer: ReturnType<typeof setTimeout> | undefined;
    const removed = this.chrome.tabs.remove(tabId).then(() => true, () => true);   // 标签页已经没了也算关掉
    const removedInTime = await Promise.race([
      removed,
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), REMOVE_WAIT_MS); }),
    ]);
    clearTimeout(timer);
    if (removedInTime) return true;
    await this.onCloseBlocked?.(tabId).catch(() => {});
    return false;
  }

  /**
   * 把旧 ID 的全部记录（FtAi 开的、拖入站点、小窗页）挪到新 ID，并真的写回存储（后台重启后仍认得）。
   * 与本对话无关的标签页什么都不做、不写存储；连续替换 A→B→C 每次都接得上。
   */
  async handleTabReplaced(addedTabId: number, removedTabId: number): Promise<void> {
    await this.mutate((records) => {
      let changed = false;
      for (const record of Object.values(records)) {
        const swap = (ids: number[] | undefined) => ids?.map(id => (id === removedTabId ? addedTabId : id));
        if (record.agentTabIds.includes(removedTabId)) {
          record.agentTabIds = swap(record.agentTabIds)!;
          // 新 ID 若已被 onUpdated 抢先误记成拖入页，一并清掉
          delete record.handedOver[String(addedTabId)];
          changed = true;
        }
        if (record.popupTabIds?.includes(removedTabId)) { record.popupTabIds = swap(record.popupTabIds); changed = true; }
        const key = String(removedTabId);
        if (record.handedOver[key] !== undefined) {
          record.handedOver[String(addedTabId)] = record.handedOver[key];
          delete record.handedOver[key];
          changed = true;
        }
      }
      return changed;
    });
  }

  handleTabUpdated(tabId: number, changeInfo: { groupId?: number; status?: string }, tab: ChromeTab): void {
    if (changeInfo.status === "complete") {
      for (const resolve of this.loadWaiters.get(tabId) ?? []) resolve();
      this.loadWaiters.delete(tabId);
      // 页面换了文档（跳转、刷新）注入的光晕随旧文档没了；这一轮还亮着的标签页重新亮起来
      for (const state of this.turns.values()) {
        if (state.glowTabs.has(tabId)) void this.queueGlow(tabId, true);
      }
    }
    // FtAi 自己新开的标签页被放进分组时也会触发这里，可能被误记成「拖进来」；
    // 这不影响结果：列表、读取、关闭都先看 agentTabIds（FtAi 开的优先），open 记下自己的标签页时也会清掉误记
    if (changeInfo.groupId === undefined) return;
    const groupId = changeInfo.groupId;
    void this.mutate((records) => {
      let changed = false;
      for (const record of Object.values(records)) {
        const key = String(tabId);
        if (groupId === record.groupId) {
          // 拖进来：记下此刻的站点；非网页（chrome:// 等）没有可同意的站点，不记
          const origin = webOrigin(tab.url);
          if (!record.agentTabIds.includes(tabId) && record.handedOver[key] === undefined && origin) {
            record.handedOver[key] = origin; changed = true;
          }
        } else if (record.handedOver[key] !== undefined) {
          // 拖出去：立即收回，之后按分组外处理
          delete record.handedOver[key]; changed = true;
        }
      }
      return changed;
    }).catch(() => {});
  }

  async list(params: ExternalGroupParams): Promise<{ tabs: ExternalGroupTab[] }> {
    const conversation = parseGroupParams(params);
    // 只列标签页不算做事，不改 ⏳；只记下最近一次请求带来的标题，供断线收尾时写 ✅
    this.noteTitle(conversation);
    const group = await this.currentGroup(conversation.conversationId);
    if (!group) return { tabs: [] };
    const tabs = (await this.chrome.tabs.query({ groupId: group.id })).filter(tab => tab.id !== undefined);
    const popups = (await this.livePopupTabs(conversation.conversationId)).filter(tab => tab.id !== undefined);
    // worker 休眠时可能漏掉拖入事件：列表时把「不是 FtAi 开的、也没记过」的标签页补认为拖入
    const record = await this.mutate((records) => {
      const current = records[conversation.conversationId];
      if (!current) return undefined;
      for (const tab of tabs) {
        const key = String(tab.id);
        const origin = webOrigin(tab.url);
        if (!current.agentTabIds.includes(tab.id!) && current.handedOver[key] === undefined && origin) {
          current.handedOver[key] = origin;
        }
      }
      return current;
    });
    return { tabs: [
      ...tabs.map(tab => ({
        id: makeExternalTabId(this.instanceId, tab.id!),
        title: tab.title ?? "", url: tab.url ?? "",
        handedOverOrigin: record && !record.agentTabIds.includes(tab.id!) ? record.handedOver[String(tab.id)] ?? null : null,
      })),
      // 小窗里的页面算 FtAi 开的，没有拖入站点；用 isPopupWindow 标明它不在分组里
      ...popups.map(tab => ({
        id: makeExternalTabId(this.instanceId, tab.id!),
        title: tab.title ?? "", url: tab.url ?? "", handedOverOrigin: null, isPopupWindow: true as const,
      })),
    ] };
  }

  /**
   * 开页：在后台打开（像 Claude、Codex 那样在后台工作）——新标签不设为当前页，不把窗口拉到前台，
   * 也不还原最小化的窗口；一个普通窗口都没有时新建的窗口不聚焦。这样调试器挂上时 Chrome 的提示条不会压矮
   * 用户正在看的页、也不抢键盘焦点。放在哪个窗口的规则不变：已有分组放进分组所在的窗口，否则放进最近聚焦的普通窗口。
   */
  async open(params: ExternalOpenParams): Promise<ExternalNavigationResult> {
    const { url, ...conversation } = parseOpenParams(params);
    // 开页算做事：分组已经在的话从这一刻起是 ⏳；第一次开页时分组刚建出来，建的时候就直接用 ⏳ 命名
    const working = this.markWorking(conversation);
    const group = await this.currentGroup(conversation.conversationId);
    let tab: ChromeTab;
    let groupId: number;
    if (group) {
      tab = await this.chrome.tabs.create({ windowId: group.windowId, url, active: false });
      groupId = await this.chrome.tabs.group({ tabIds: tab.id!, groupId: group.id });
    } else {
      const windowId = await this.targetWindow();
      if (windowId === null) {
        // 一个普通窗口都没有：新开一个放分组，不聚焦
        const created = await this.chrome.windows.create({ url, focused: false, type: "normal" });
        tab = created.tabs![0];
      } else {
        tab = await this.chrome.tabs.create({ windowId, url, active: false });
      }
      groupId = await this.chrome.tabs.group({ tabIds: tab.id!, createProperties: { windowId: tab.windowId } });
      await this.chrome.tabGroups.update(groupId, {
        title: groupTitle("⏳", conversation.title), color: "blue", collapsed: false,
      }).catch(() => {});
    }
    const tabId = tab.id!;
    await this.mutate((records) => {
      const record = records[conversation.conversationId];
      if (record && record.groupId === groupId) {
        record.agentTabIds.push(tabId);
        delete record.handedOver[String(tabId)];
      } else {
        records[conversation.conversationId] = { groupId, agentTabIds: [tabId], handedOver: {} };
      }
      return true;
    });
    await working;
    const result = await this.navigationResult(tabId, () => this.waitForLoad(tabId, true));
    // 新页加载完再亮光晕：加载中的文档随时会被换掉，注入了也留不住
    await this.touchTab(conversation.conversationId, tabId);
    return result;
  }

  async resolveTab(params: ExternalTabParams): Promise<{ tabId: number }> {
    const target = parseTabParams(params);
    const parsed = parseExternalTabId(target.tabId)!;
    // Chrome 重启会复用数字 ID：先挡掉旧实例的引用，再碰 Chrome
    if (parsed.instanceId !== this.instanceId) throw new ExternalBrowserError("tab_not_found");
    let tab: ChromeTab;
    try { tab = await this.chrome.tabs.get(parsed.tabId); }
    catch {
      // 标签页已经没了：它若是记录里的小窗页面，顺手清掉记录
      await this.forgetPopupTabs(target.conversationId, [parsed.tabId]);
      throw new ExternalBrowserError("tab_not_found");
    }
    const record = (await this.load())[target.conversationId];
    if (record?.popupTabIds?.includes(parsed.tabId)) return { tabId: parsed.tabId };   // 小窗里的页面：「只认分组」的例外
    if (!record || tab.groupId !== record.groupId) throw new ExternalBrowserError("tab_not_in_group");
    return { tabId: parsed.tabId };
  }

  /**
   * 这个标签页此刻属于哪个对话的分组（不属于任何对话返回 null）。
   * 页面自己开出新标签页时，要靠 opener 所在的分组判断新页归谁；用户自己的页面不在任何分组里。
   */
  async conversationOfTab(tabId: number): Promise<string | null> {
    let tab: ChromeTab;
    try { tab = await this.chrome.tabs.get(tabId); } catch { return null; }
    const records = await this.load();
    // 小窗里的页面也属于本对话：它再开出来的新页面同样要收编
    const ofPopup = Object.entries(records).find(([, record]) => record.popupTabIds?.includes(tabId));
    if (ofPopup) return ofPopup[0];
    if (tab.groupId === undefined || tab.groupId < 0) return null;
    return Object.entries(records).find(([, record]) => record.groupId === tab.groupId)?.[0] ?? null;
  }

  /**
   * 页面弹出的独立小窗：原样保留（不挪动、不关窗、不改前台），只把里面的标签页记为本对话的页面。
   * 对话没有有效分组时返回 false，什么都不记。
   */
  async adoptPopupTab(conversationId: string, tabId: number): Promise<boolean> {
    const record = (await this.load())[conversationId];
    if (!record || !await this.validGroup(record)) return false;
    return await this.mutate((records) => {
      const current = records[conversationId];
      if (!current) return false;
      current.popupTabIds = [...new Set([...(current.popupTabIds ?? []), tabId])];
      return true;
    });
  }

  /**
   * 整个窗口被移除时，Chrome 不一定为其中每个标签页触发移除事件，所以不能靠事件清记录：
   * 使用和列出时校验标签页仍然存在，不存在就从记录里清掉。返回仍然存在的小窗标签页。
   */
  private async livePopupTabs(conversationId: string): Promise<ChromeTab[]> {
    const ids = (await this.load())[conversationId]?.popupTabIds ?? [];
    const live: ChromeTab[] = [];
    const dead: number[] = [];
    for (const id of ids) {
      try { live.push(await this.chrome.tabs.get(id)); } catch { dead.push(id); }
    }
    if (dead.length) await this.forgetPopupTabs(conversationId, dead);
    return live;
  }

  private async forgetPopupTabs(conversationId: string, tabIds: number[]): Promise<void> {
    await this.mutate((records) => {
      const current = records[conversationId];
      if (!current?.popupTabIds) return false;
      current.popupTabIds = current.popupTabIds.filter(id => !tabIds.includes(id));
      return true;
    });
  }

  /**
   * 把页面自己开出来的新标签页收进对话分组，记为 FtAi 开的（收尾时会关掉）。
   * 收进分组会触发 onUpdated(groupId)，handleTabUpdated 可能先把它误记成「用户拖进来的」，这里一并清掉。
   * 分组已不存在时返回 null，调用方什么都不做。
   */
  async adoptTab(conversationId: string, tabId: number): Promise<{ windowId: number } | null> {
    const record = (await this.load())[conversationId];
    const group = record ? await this.validGroup(record) : null;
    if (!record || !group) return null;
    await this.chrome.tabs.group({ tabIds: tabId, groupId: group.id });
    await this.mutate((records) => {
      const current = records[conversationId];
      if (!current || current.groupId !== group.id) return false;
      if (!current.agentTabIds.includes(tabId)) current.agentTabIds.push(tabId);
      delete current.handedOver[String(tabId)];
      return true;
    });
    return { windowId: group.windowId };
  }

  async close(params: ExternalTabParams): Promise<ExternalCloseResult> {
    const target = parseTabParams(params);
    // 关页也算做事：在任何等待之前登记，保证排在随后的 turn.end 之前
    const working = this.markWorking(target);
    const { tabId } = await this.resolveTab(target);
    await working;
    const record = (await this.load())[target.conversationId];
    if (record?.agentTabIds.includes(tabId) || record?.popupTabIds?.includes(tabId)) {
      const closed = await this.removeOrKeep(tabId);
      const popup = record.popupTabIds?.includes(tabId) === true;
      // 被拦下没关掉的页：移出分组留给用户（FtAi 开的页关不掉就不再算它的）
      if (!closed && !popup) await this.chrome.tabs.ungroup(tabId).catch(() => {});
      await this.forgetTab(tabId);
      this.releaseGlow(target.conversationId, tabId, !closed);
      return parseCloseResult({ tabId: target.tabId, result: closed ? "closed" : "released" }, target.tabId);
    }
    // 用户拖进来的页面永远不替用户关掉，只还给用户
    await this.chrome.tabs.ungroup(tabId);
    await this.mutate((records) => {
      const current = records[target.conversationId];
      if (current) delete current.handedOver[String(tabId)];
      return true;
    });
    this.releaseGlow(target.conversationId, tabId, true);
    return parseCloseResult({ tabId: target.tabId, result: "released" }, target.tabId);
  }

  async closeGroup(params: { conversationId: string }): Promise<ExternalGroupCloseResult> {
    const { conversationId } = parseGroupParams({ ...params, title: "" });
    const record = (await this.load())[conversationId];
    let closed = 0;
    let released = 0;
    const group = record ? await this.validGroup(record) : null;
    // 小窗里的页面也算 FtAi 开的，收尾时一起关掉；已经不在的不计数
    const popups = record ? await this.livePopupTabs(conversationId) : [];
    let agent: number[] = [];
    if (group && record) {
      const tabs = (await this.chrome.tabs.query({ groupId: group.id })).filter(tab => tab.id !== undefined);
      agent = tabs.filter(tab => record.agentTabIds.includes(tab.id!)).map(tab => tab.id!);
      const handedOver = tabs.filter(tab => !record.agentTabIds.includes(tab.id!)).map(tab => tab.id!);
      if (handedOver.length) { await this.chrome.tabs.ungroup(handedOver); released = handedOver.length; }
    }
    // 逐个并行地关：有未保存内容的页会把 tabs.remove 挂住，不能让它拖住整个收尾。
    // 被拦下的页不关，弹窗按「留下」处理；FtAi 开的页移出分组，小窗页没有分组可移，直接忘掉记录
    const popupIds = new Set(popups.map(tab => tab.id!));
    await Promise.all([...popupIds, ...agent].map(async (tabId) => {
      let budgetTimer: ReturnType<typeof setTimeout> | undefined;
      const gaveUp = new Promise<false>((resolve) => { budgetTimer = setTimeout(() => resolve(false), CLOSE_ONE_PAGE_BUDGET_MS); });
      const done = await Promise.race([this.removeOrKeep(tabId, true), gaveUp]);
      clearTimeout(budgetTimer);
      if (done) { closed += 1; return; }
      released += 1;
      if (!popupIds.has(tabId)) await this.chrome.tabs.ungroup(tabId).catch(() => {});
    }));
    await this.mutate((records) => { delete records[conversationId]; return true; });
    return { closed, released };
  }

  // —— 分组状态 ⏳ / ✅ 与按标签的光晕 ——

  /** 记下最近一次请求带来的标题（不改分组名）。 */
  noteTitle(params: ExternalGroupParams): void {
    const state = this.turns.get(params.conversationId);
    if (state) state.title = params.title;
  }

  /**
   * 本轮做事（除列标签页外的任何请求）：第一次做事时分组名改 ⏳，一直保持到 turn.end、断线或心跳失联。
   * 同步部分（登记状态、排队）在第一个 await 之前完成，所以只要请求比 turn.end 先到，⏳ 就一定排在 ✅ 前面。
   * 同一轮中途标题变了不刷新分组名，只记下来，轮末再用。
   */
  markWorking(params: ExternalGroupParams): Promise<void> {
    let state = this.turns.get(params.conversationId);
    if (!state) {
      state = { working: false, title: params.title, glowTabs: new Set() };
      this.turns.set(params.conversationId, state);
    }
    state.title = params.title;
    if (state.working) return Promise.resolve();
    state.working = true;
    const title = params.title;
    return this.queueStatus(params.conversationId, () => this.applyStatus(params.conversationId, "⏳", title));
  }

  /**
   * 本轮碰到了这个标签页（开页、读正文、任何调试命令）：从这一刻起亮光晕，到这一轮结束才撤。
   * 这一轮已经结束（状态已清掉）的迟到请求不再亮，免得撤掉之后又亮起来。
   * 返回的只是这个标签自己的光晕任务：调用方等它，不会被同一对话里别的标签卡住的注入拖慢。
   */
  touchTab(conversationId: string, tabId: number): Promise<void> {
    const state = this.turns.get(conversationId);
    if (!state?.working) return Promise.resolve();
    if (state.glowTabs.has(tabId)) return this.glowQueues.get(tabId) ?? Promise.resolve();
    state.glowTabs.add(tabId);
    return this.queueGlow(tabId, true);
  }

  /**
   * 这一页已经不归 agent 了（browser_close 把用户拖进来的页还给用户，或 FtAi 开的页被
   * 「离开此网站？」拦下、移出分组）：撤掉它的光晕，并从本轮亮光晕的标签里删掉，之后页面跳转也不再点亮。
   * 页面已经关掉时只删记录，不再注入。
   */
  private releaseGlow(conversationId: string, tabId: number, stillOpen: boolean): void {
    const state = this.turns.get(conversationId);
    const lit = state?.glowTabs.delete(tabId) === true;
    if (lit && stillOpen) void this.queueGlow(tabId, false);
  }

  /**
   * 这一轮结束（turn.end）：分组名改 ✅、撤掉本轮所有光晕。标题用 turn.end 带来的；没带（坏数据或旧调用）就沿用最近一次的。
   * 内存里没有这一轮的状态（扩展后台重启过）也照样收尾：分组还挂着 ⏳ 就换成 ✅。
   */
  endTurn(conversationId: string, title?: string): Promise<void> {
    const state = this.turns.get(conversationId);
    this.turns.delete(conversationId);
    return Promise.all([
      this.queueStatus(conversationId, () => this.applyStatus(conversationId, "✅", title ?? state?.title)),
      ...[...(state?.glowTabs ?? [])].map(tabId => this.queueGlow(tabId, false)),
    ]).then(() => {});
  }

  /** 断线或心跳失联：所有还在做事的对话一律按这一轮结束收尾（✅ 用最近一次请求带来的标题），撤掉光晕。 */
  async endAllTurns(): Promise<void> {
    const conversations = [...this.turns.keys()];
    await Promise.all(conversations.map(conversationId => this.endTurn(conversationId)));
  }

  /**
   * 扩展后台重启（或断线重连）握手成功后，收拾上一个后台留下的残局。
   * 上一个后台没收到 turn.end 就被回收时，分组名停在 ⏳、页面上的光晕也还亮着，而新后台内存里没有那一轮的状态，
   * turn.end 与断线收尾都够不着它们。这里按存储里记录在案的 FtAi 分组逐个看：标题以「⏳ FtAi - 」开头的改成 ✅，
   * 并撤掉分组里（以及本对话小窗里）标签的光晕。不是记录在案的分组不碰；本后台已经在做的这一轮也不碰。
   * 状态只是提示：分组没了、改名失败都忽略。
   */
  async settleStaleTurns(): Promise<void> {
    const records = await this.load();
    await Promise.all(Object.entries(records).map(([conversationId, record]) => this.queueStatus(conversationId, async () => {
      // 排到时再看一次：握手之后紧跟着到达的请求可能已经开始了新的一轮，它的 ⏳ 不能被改掉
      if (this.turns.has(conversationId)) return;
      let group: ChromeTabGroup;
      try { group = await this.chrome.tabGroups.get(record.groupId); } catch { return; }
      const title = group.title ?? "";
      if (!title.startsWith(`⏳ ${GROUP_TITLE_PREFIX}`)) return;
      await this.chrome.tabGroups.update(record.groupId, { title: `✅ ${title.slice("⏳ ".length)}` }).catch(() => {});
      const tabs = await this.chrome.tabs.query({ groupId: record.groupId }).catch((): ChromeTab[] => []);
      const tabIds = new Set([...tabs.map(tab => tab.id), ...(record.popupTabIds ?? [])]);
      await Promise.all([...tabIds].filter((tabId): tabId is number => tabId !== undefined)
        .map(tabId => this.queueGlow(tabId, false)));
    })));
  }

  private queueStatus(conversationId: string, task: () => Promise<unknown>): Promise<void> {
    const run = (this.statusQueues.get(conversationId) ?? Promise.resolve())
      .then(task, task)
      .then(() => {}, () => {});
    this.statusQueues.set(conversationId, run);
    // 队列跑空后清掉记录，不留一串已完成的 Promise
    void run.then(() => { if (this.statusQueues.get(conversationId) === run) this.statusQueues.delete(conversationId); });
    return run;
  }

  /** 这个标签页的光晕亮 / 撤排进它自己的队（见 glowQueues）。 */
  private queueGlow(tabId: number, show: boolean): Promise<void> {
    const task = () => this.injectGlow(tabId, show);
    const run = (this.glowQueues.get(tabId) ?? Promise.resolve())
      .then(task, task)
      .then(() => {}, () => {});
    this.glowQueues.set(tabId, run);
    void run.then(() => { if (this.glowQueues.get(tabId) === run) this.glowQueues.delete(tabId); });
    return run;
  }

  /**
   * 写分组名。标题缺省时（扩展重启后收到没带标题的 turn.end）只把现有分组名开头的 ⏳ 换成 ✅，不重写标题部分。
   * 分组可能已被用户关掉：状态只是提示，失败不影响操作本身。
   */
  private async applyStatus(conversationId: string, icon: "⏳" | "✅", title: string | undefined): Promise<void> {
    const record = (await this.load())[conversationId];
    if (!record) return;
    try {
      let next: string;
      if (title !== undefined) {
        next = groupTitle(icon, title);
      } else {
        const current = (await this.chrome.tabGroups.get(record.groupId)).title ?? "";
        if (!current.startsWith("⏳ ")) return;
        next = `${icon} ${current.slice("⏳ ".length)}`;
      }
      await this.chrome.tabGroups.update(record.groupId, { title: next });
    } catch { /* 见方法注释 */ }
  }

  /**
   * 光晕是装饰：只在有站点访问权限时注入。网站访问设为「点击时」时 Chrome 会把注入挂起等用户点击
   * （4A-13 的同一机制），不能为了光晕留下一个挂起的请求；注入卡住最多等 3 秒，失败一律忽略。
   */
  private async injectGlow(tabId: number, show: boolean): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const origin = webOrigin((await this.chrome.tabs.get(tabId)).url);
      if (!origin || !await this.chrome.permissions.contains({ origins: [`${origin}/*`] })) return;
      const injecting = show
        ? this.chrome.scripting.executeScript({ target: { tabId }, func: showAgentGlow, args: [AGENT_GLOW_INJECTION_STYLE] })
        : this.chrome.scripting.executeScript({ target: { tabId }, func: hideAgentGlow });
      await Promise.race([
        injecting,
        new Promise<void>((resolve) => { timer = setTimeout(resolve, GLOW_INJECT_MS); }),
      ]);
    } catch { /* 见方法注释 */ } finally { clearTimeout(timer); }
  }

  private async navigationResult(tabId: number, loaded: () => Promise<void>): Promise<ExternalNavigationResult> {
    await loaded();
    let tab: ChromeTab;
    try { tab = await this.chrome.tabs.get(tabId); }
    catch { throw new ExternalBrowserError("tab_not_found"); }
    return { tabId: makeExternalTabId(this.instanceId, tabId), url: tab.url ?? "", title: tab.title ?? "" };
  }

  /**
   * 等页面加载完成，最多 20 秒；超时不算错误，返回当时的状态（读取时还会按实际站点再检查）。
   * checkNow：新开的标签页没有旧页面，可以先看一眼是否已经加载完；导航时不能这样做，否则会读到旧页面的「已完成」。
   */
  private waitForLoad(tabId: number, checkNow: boolean): Promise<void> {
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiters = this.loadWaiters.get(tabId) ?? new Set<() => void>();
      const done = () => { clearTimeout(timer); waiters.delete(done); resolve(); };
      waiters.add(done);
      this.loadWaiters.set(tabId, waiters);
      timer = setTimeout(done, BROWSER_AGENT_COMMAND_TIMEOUT_MS);
      if (checkNow) {
        void this.chrome.tabs.get(tabId).then(tab => { if (tab.status === "complete") done(); }, done);
      }
    });
  }

  /** 最近用过的普通窗口；隐身窗口不用；一个都没有时返回 null。 */
  private async targetWindow(): Promise<number | null> {
    try {
      const window = await this.chrome.windows.getLastFocused({ windowTypes: ["normal"] });
      if (window.id !== undefined && !window.incognito) return window.id;
    } catch { /* 没有窗口时 Chrome 会报错，退到下面的列表 */ }
    const windows = await this.chrome.windows.getAll({ windowTypes: ["normal"] }).catch(() => []);
    return windows.find(window => window.id !== undefined && !window.incognito)?.id ?? null;
  }

  private async validGroup(record: GroupRecord): Promise<ChromeTabGroup | null> {
    try { return await this.chrome.tabGroups.get(record.groupId); }
    catch { return null; }
  }

  /** 本对话当前的分组；记录里的分组已经不在了就删掉记录，当作没有。 */
  private async currentGroup(conversationId: string): Promise<ChromeTabGroup | null> {
    const record = (await this.load())[conversationId];
    if (!record) return null;
    const group = await this.validGroup(record);
    if (!group) {
      await this.mutate((records) => {
        if (records[conversationId]?.groupId === record.groupId) delete records[conversationId];
        return true;
      });
    }
    return group;
  }

  private async load(): Promise<Records> {
    await this.lock.catch(() => {});
    const stored = (await this.chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY];
    return stored && typeof stored === "object" ? stored as Records : {};
  }

  /** 串行的读-改-写，避免拖入事件与操作同时写记录互相覆盖；回调返回 falsy 表示没改动，不写回。 */
  private mutate<T>(change: (records: Records) => T | Promise<T>): Promise<T> {
    const run = this.lock.catch(() => {}).then(async () => {
      const stored = (await this.chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY];
      const records = (stored && typeof stored === "object" ? stored : {}) as Records;
      const result = await change(records);
      if (result) await this.chrome.storage.local.set({ [STORAGE_KEY]: records });
      return result;
    });
    this.lock = run;
    return run;
  }
}
