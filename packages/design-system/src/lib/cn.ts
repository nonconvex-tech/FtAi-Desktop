import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"

/**
 * tailwind-merge 读不到 @theme 里的自定义档位，只能靠内置校验器猜，猜错的两种都只在视觉上暴露：
 * - 认不出来：控件高度 h-control-lg 不算高度类，cn("h-control-lg", "h-7") 两个都留下，谁生效取决于样式表里的先后，
 *   而不是后写的胜出；
 * - 认错组：单词型字号（caption、body、nav …）被当成文字颜色、浮层阴影 shadow-overlay 被当成阴影颜色，
 *   cn("text-nav", "text-muted-foreground") 会把字号当冲突项删掉。
 * 所以 theme 里新增的单词型档位（--spacing-*、--shadow-*、--text-*）都要在这里登记。
 * 应用与组件共用这一个 cn：应用传给组件的 className 也按同一份规则合并。
 */
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      // 控件五档高度（extend.css 的 --spacing-control-*），h-、w-、size-、min-h- 等用到间距档的类都认得
      spacing: ["control-xs", "control-sm", "control-md", "control-lg", "control-xl"],
      // 三档阴影（extend.css 的 --shadow-*）
      shadow: ["raised", "overlay", "modal"],
    },
    classGroups: {
      "font-size": [
        {
          text: [
            // 设计系统的 7 档语义字号（theme 里的 --text-*）
            "caption",
            "small",
            "control",
            "body",
            "subtitle",
            "title",
            "headline",
            // 应用旧字号（应用 index.css 的 @theme inline），迁到 7 档后删
            "nav",
            "composer",
            "chat",
            "chat-code",
          ],
        },
      ],
    },
  },
})

/** 合并 Tailwind class，后写的覆盖先写的冲突项。 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
