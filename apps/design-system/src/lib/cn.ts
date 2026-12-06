import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"

/**
 * tailwind-merge 读不到 @theme 里的自定义档位。字号档是单词（caption、body …），
 * 默认会被当成文字颜色，与 text-muted-foreground 合并时被误删。新增字号档要同步登记。
 */
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [{ text: ["caption", "small", "control", "body", "subtitle", "title", "headline"] }],
    },
  },
})

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
