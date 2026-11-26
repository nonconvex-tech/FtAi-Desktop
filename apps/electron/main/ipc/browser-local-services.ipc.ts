import type { WebContents } from "electron";
import { browserLocalServicesIpc } from "@shared/ipc/browser-local-services";
import {
  getLocalServiceMonitor,
  type LocalServiceMonitor,
} from "../browser/browser-local-service-monitor.js";
import { emit, handle } from "./handle";

/**
 * 订阅按 webContents + 渲染端给的 token 记账。渲染进程销毁或整页重新加载时，
 * 它的订阅整体退掉，监视器的订阅计数不会因为渲染端没来得及退订而悬空。
 */
export function registerBrowserLocalServicesIpc(
  monitor: LocalServiceMonitor = getLocalServiceMonitor(),
): void {
  const subscriptions = new Map<number, Map<string, () => void>>();
  const watched = new Set<number>();

  function clearSender(id: number) {
    const tokens = subscriptions.get(id);
    if (!tokens) return;
    for (const unsubscribe of tokens.values()) unsubscribe();
    subscriptions.delete(id);
  }

  function tokensOf(sender: WebContents): Map<string, () => void> {
    let tokens = subscriptions.get(sender.id);
    if (tokens) return tokens;
    tokens = new Map();
    subscriptions.set(sender.id, tokens);
    if (!watched.has(sender.id)) {
      watched.add(sender.id);
      const clear = () => clearSender(sender.id);
      sender.on("did-navigate", clear);
      sender.once("destroyed", () => {
        clear();
        watched.delete(sender.id);
      });
    }
    return tokens;
  }

  handle(browserLocalServicesIpc.subscribe, (payload, event) => {
    const token: unknown = payload?.token;
    if (typeof token !== "string" || !token) throw new Error("subscription token required");
    const sender = event.sender;
    const tokens = tokensOf(sender);
    // 同一 token 重复订阅按覆盖处理，不累计
    tokens.get(token)?.();
    const { snapshot, unsubscribe } = monitor.subscribe((next) => {
      emit(sender, browserLocalServicesIpc.changed, next);
    });
    tokens.set(token, unsubscribe);
    return snapshot;
  });

  handle(browserLocalServicesIpc.unsubscribe, (payload, event) => {
    const token: unknown = payload?.token;
    const tokens = subscriptions.get(event.sender.id);
    if (!tokens || typeof token !== "string") return;
    tokens.get(token)?.();
    tokens.delete(token);
  });
}
