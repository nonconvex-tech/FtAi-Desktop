import { withThemeByClassName } from "@storybook/addon-themes"
import type { Decorator, Preview, ReactRenderer } from "@storybook/react-vite"
import { TooltipProvider } from "@ftai/design-system"
import { applyMotionSpeed } from "../src/docs/motion-speed"
import "../src/styles/index.css"

/** 工具栏「动效」：把全部时长 token 放慢 5 倍，方便看清按压、弹层与切换的过程 */
const withMotionSpeed: Decorator = (Story, context) => {
  applyMotionSpeed(Number(context.globals.motion ?? 1))
  return <Story />
}

const preview: Preview = {
  decorators: [
    // 应用用 .dark 类切主题（祖先选择器 .dark *），加在 <html> 上
    withThemeByClassName<ReactRenderer>({ themes: { light: "", dark: "dark" }, defaultTheme: "light" }),
    withMotionSpeed,
    // 与应用根部一样挂一个 TooltipProvider：带提示的组件（芯片的移除键、说明提示）都依赖它
    (Story) => (
      <TooltipProvider>
        <Story />
      </TooltipProvider>
    ),
  ],
  globalTypes: {
    motion: {
      description: "动效速度",
      toolbar: {
        title: "动效",
        icon: "timer",
        items: [
          { value: "1", title: "正常速度" },
          { value: "5", title: "慢放 ×5" },
        ],
        dynamicTitle: true,
      },
    },
  },
  initialGlobals: { motion: "1" },
  parameters: {
    layout: "fullscreen",
    controls: { expanded: true },
    a11y: { test: "todo" },
    options: {
      storySort: {
        order: ["介绍", "基础", "组件", "交互模式", "展板"],
      },
    },
  },
}

export default preview
