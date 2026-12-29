/** 生命线页自己画界面用的几样小工具，以及与主进程之间的接口。不用任何框架。 */
import type { LifelineAction, LifelineFeedbackDraft, LifelineState } from "@shared/ipc/lifeline";

/** preload 暴露的接口（apps/electron/preload/lifeline.ts）。 */
interface LifelineBridge {
  state(): Promise<LifelineState>;
  onChange(listener: (state: LifelineState) => void): void;
  act(action: LifelineAction): void;
  sendFeedback(draft: LifelineFeedbackDraft): void;
  saveFeedback(draft: LifelineFeedbackDraft): void;
}

export const lifeline = (globalThis as unknown as { lifeline: LifelineBridge }).lifeline;

export type Child = Node | string | false | undefined;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter((child): child is Node | string => Boolean(child)));
  return node;
}

/** `id` 用来在重画之后把键盘焦点还给同一个按钮。 */
export function button(label: string, id: string, onClick: () => void, className = ""): HTMLButtonElement {
  const node = el("button", className, label);
  node.type = "button";
  node.dataset.action = id;
  node.addEventListener("click", onClick);
  return node;
}

const LOGO = document.getElementById("logo") as HTMLTemplateElement;

export function logo(): Node {
  return LOGO.content.cloneNode(true);
}
