import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { createHarness, harnessServices } from "./application-harness";
import { RunTranslator, type RunEntry } from "@/services/rust/chat-events";
import { messagesFromSessionEvents } from "@/services/rust/chat-history";
import type { ChatItem } from "@/types";
import type { SessionEvent } from "@/services/rust/session-events";
import { Tool } from "@/components/react/chat/Blocks";
import "@/styles/index.css";
import "@/styles/react-chat.css";
// 使用生产适配器、卡片与灯箱；仅附件 IO 替换为测试服务，避免访问桌面账号。
let item: ChatItem | undefined;
const fixture = harnessServices();
const context = await createHarness(fixture.services);
await context.app.foundation.preferences.setLocale("zh-CN");
const root = createRoot(document.getElementById("app")!);
const render = () => root.render(context.wrap(item ? h(Tool, { item, sessionId: "images" }) : null));
const reads: string[] = [];
fixture.services.content.chat.readImageAttachment = async (sessionId, attachmentId) => {
  reads.push(`${sessionId}/${attachmentId}`);
  const response = await fetch(`/__attachments/${encodeURIComponent(attachmentId)}`);
  if (!response.ok) throw new Error("fixture attachment unavailable");
  return response.text();
};
function show(events: SessionEvent[], history = false) {
  sessionStorage.setItem("tool-image-events", JSON.stringify(events));
  if (history) {
    const block = messagesFromSessionEvents("images", "/fixture", events)
      .flatMap(message => message.blocks ?? []).find(block => block.type === "tool");
    item = block?.type === "tool" ? block.item : undefined;
  } else {
    const translator = new RunTranslator("images", 0, "/fixture");
    const entries = events.map(event => ({ type: "event", event })) as RunEntry[];
    const event = translator.translate(entries).findLast(event => event.type === "tool-lifecycle");
    item = event?.type === "tool-lifecycle" ? event.event.item : undefined;
  }
  render();
}
Object.assign(window, { toolImageTest: { show, reads, setLocalePreference: context.app.foundation.preferences.setLocale } });
const saved = sessionStorage.getItem("tool-image-events");
if (saved) show(JSON.parse(saved), true);
window.addEventListener("beforeunload", () => { root.unmount(); context.dispose(); }, { once: true });
