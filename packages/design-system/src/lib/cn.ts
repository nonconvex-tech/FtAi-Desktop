import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"

/**
 * tailwind-merge 读不到 @theme 里的自定义档位，只能靠内置校验器猜：单词型字号（caption、body、nav …）会被当成文字颜色，
 * 于是 cn("text-nav", "text-muted-foreground") 把字号当冲突项删掉，元素静默回落到继承字号。这类问题只在视觉上暴露，
 * 所以单词型字号都要在这里登记。应用与组件共用这一个 cn：应用传给组件的 className 也按同一份规则合并。
 */
const twMerge = extendTailwindMerge({
  extend: {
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
