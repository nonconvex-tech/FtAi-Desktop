import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * tailwind-merge 读不到 `@theme inline` 里注册的自定义字号 token，单词形的名字（如 `text-chat`）
 * 会被归进文字颜色组，`cn("text-chat", "text-muted-foreground")` 就会把字号当冲突项删掉。
 * 所以单词形字号要在这里登记；四档界面字号沿用 Tailwind 的 xs/sm/base/lg，不需要登记。
 * `text-selectable`（允许选中文字）同理，它与 `select-*` 才是一类。
 */
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [{ text: ["chat", "chat-code"] }],
      select: ["text-selectable"],
    },
  },
});

/** 合并 Tailwind class，自动去重冲突项 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** 生成带前缀的随机 id */
export function genId(prefix = "") {
  return prefix + Math.random().toString(36).slice(2, 10);
}

/** 当前时间戳（毫秒） */
export function nowMs() {
  return Date.now();
}

/** 普通对象（非 null、非数组）。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 宿主推送的「有变化」订阅源：第一个订阅者到来时调一次 `start` 建立常驻订阅，之后一直跟随；
 * 订阅方收到通知后自行重读。返回订阅函数，它再返回取消订阅的函数。
 */
export function createChangeFeed(start: (notify: () => void) => void): (handler: () => void) => () => void {
  const handlers = new Set<() => void>();
  let started = false;
  return (handler) => {
    handlers.add(handler);
    if (!started) {
      started = true;
      start(() => {
        for (const item of handlers) item();
      });
    }
    return () => { handlers.delete(handler); };
  };
}
