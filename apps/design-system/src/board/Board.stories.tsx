import type { Meta, StoryObj } from "@storybook/react-vite"
import { Board } from "./Board"

const meta = { title: "展板/工作台总览", parameters: { layout: "fullscreen" } } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

/** 汇总样板页对比区与动效实验室的一页展板；也可运行 pnpm build:board 独立构建到 dist/board。 */
export const 工作台展板: Story = { render: () => <Board /> }
