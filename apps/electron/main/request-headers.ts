/**
 * 会话级的请求头改写。Electron 的 webRequest 每个事件在一个 session 上只保留最后注册的监听，
 * 各模块各自注册会互相覆盖（MCP App 的地图瓦片与宿主 WebSocket 都在 defaultSession 上），
 * 所以规则统一登记到这里，由一个监听按登记顺序分派。
 */
import type { BeforeSendResponse, OnBeforeSendHeadersListenerDetails, Session } from "electron";

export interface RequestHeaderRule {
  /** 规则关心的地址（Electron 的 URL 匹配模式），并入监听的过滤器。 */
  readonly urls: readonly string[];
  /**
   * 过滤器是全部规则的并集，规则要自己判断请求是否归它管。
   * @returns 改写结果；不归它管时返回 undefined，交给下一条规则。
   */
  rewrite(details: OnBeforeSendHeadersListenerDetails): BeforeSendResponse | undefined;
}

const rulesBySession = new WeakMap<Session, RequestHeaderRule[]>();

/** 登记一条改写规则；重新注册监听即替换旧监听，过滤器随之覆盖全部规则。 */
export function addRequestHeaderRule(target: Session, rule: RequestHeaderRule): void {
  const rules = rulesBySession.get(target) ?? [];
  rules.push(rule);
  rulesBySession.set(target, rules);
  target.webRequest.onBeforeSendHeaders({ urls: rules.flatMap((entry) => [...entry.urls]) }, (details, callback) => {
    for (const entry of rules) {
      const response = entry.rewrite(details);
      if (response !== undefined) {
        callback(response);
        return;
      }
    }
    callback({});
  });
}
