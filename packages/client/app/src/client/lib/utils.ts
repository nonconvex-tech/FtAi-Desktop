import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * tailwind-merge 读不到 `@theme inline` 里注册的自定义字号 token，
 * 只能靠内置的 t-shirt size 校验器猜。`text-2xs` / `text-3xs` 形如 `2xs`
 * 能被猜中，但 `text-nav`（侧栏专用字号）是个单词，会被归进**文字颜色**组——
 * 于是 `cn("text-nav", "text-muted-foreground")` 会把 `text-nav` 当成冲突项删掉，
 * 元素静默回落到继承字号。这类 bug 只在视觉上暴露，类型检查和构建都发现不了，
 * 所以必须在这里显式告知 tailwind-merge 它属于字号组。
 * 新增自定义字号 token 时，记得同步加进下面这份清单。
 */
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [{ text: ["nav", "composer", "chat", "chat-code"] }],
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
