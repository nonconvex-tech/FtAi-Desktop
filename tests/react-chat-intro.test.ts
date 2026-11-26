// @vitest-environment jsdom
import { act, createElement as h, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ChatIntro } from "@/components/react/chat/ChatIntro";
import { CoreMessagesProvider } from "@/composables/react/useCoreMessages";
import { createMessages } from "@/i18n/react";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0)) await run();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});
async function fixture(reduced = false) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: reduced }));
  const messages = createMessages("zh-CN"),
    el = document.createElement("div"),
    root = createRoot(el);
  document.body.append(el);
  cleanup.push(async () => {
    await act(async () => root.unmount());
    messages.dispose();
  });
  await act(async () =>
    root.render(
      h(
        StrictMode,
        null,
        h(CoreMessagesProvider, { messages }, h(ChatIntro), h(ChatIntro)),
      ),
    ),
  );
  return { el, messages, button: el.querySelector("button")! };
}
async function event(
  node: Element,
  name: string,
  fields: Record<string, unknown> = {},
) {
  await act(async () => {
    const event = new Event(name, { bubbles: true });
    Object.assign(event, fields);
    node.dispatchEvent(event);
    // jsdom 未实现 AnimationEvent 时，React 会选择 WebKit 事件名；两种 DOM 环境验证同一结束语义。
    if (name === "animationend") {
      const prefixed = new Event("webkitAnimationEnd", { bubbles: true });
      Object.assign(prefixed, fields);
      node.dispatchEvent(prefixed);
    }
  });
}
it("品牌按压取消不播放，松手仅播放一次；键盘触发与结束事件可恢复", async () => {
  const { button } = await fixture();
  await event(button, "pointerdown");
  expect(button.classList.contains("is-pressed")).toBe(true);
  await event(button, "pointercancel");
  await event(button, "pointerup");
  expect(button.classList.contains("is-playing")).toBe(false);
  await event(button, "pointerdown");
  await event(button, "pointerup");
  expect(button.classList.contains("is-playing")).toBe(true);
  await event(button.querySelector(".part-2")!, "animationend", {
    animationName: "react-ftai-base-expand",
  });
  expect(button.classList.contains("is-playing")).toBe(true);
  await event(button.querySelector(".part-1")!, "animationend", {
    animationName: "react-ftai-cap-jump",
  });
  expect(button.classList.contains("is-playing")).toBe(false);
  await act(async () => button.click());
  expect(button.classList.contains("is-playing")).toBe(true);
});
it("减少动态效果不留下播放锁；多个标记裁剪独立，中英文同步", async () => {
  const { el, messages, button } = await fixture(true);
  await act(async () => button.click());
  expect(button.classList.contains("is-playing")).toBe(false);
  const ids = [...el.querySelectorAll("clipPath")].map((el) => el.id);
  expect(new Set(ids).size).toBe(2);
  for (const [i, stage] of [
    ...el.querySelectorAll("[data-chat-intro]"),
  ].entries())
    expect(
      [...stage.querySelectorAll("path[clip-path]")].every(
        (path) => path.getAttribute("clip-path") === `url(#${ids[i]})`,
      ),
    ).toBe(true);
  await act(async () => messages.apply("en-US"));
  expect(button.getAttribute("aria-label")).toBe(
    messages.t("chat.view.markPlayLabel"),
  );
  expect(el.textContent).toContain(messages.t("chat.view.introTitle"));
});
