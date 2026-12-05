import type { Meta, StoryObj } from "@storybook/react-vite"
import { AppPreview } from "./AppPreview"
import { Board } from "./Board"

const meta = { title: "展板/总览", parameters: { layout: "fullscreen" } } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

/** 一页看完目标设计系统。也可单独构建：pnpm build:board，产物在 dist/board。 */
export const 展板: Story = { render: () => <Board /> }

export const 应用示意: Story = {
  render: () => (
    <div className="grid grid-cols-1 gap-4 p-6 xl:grid-cols-2">
      <AppPreview className="h-[560px]" />
      <div className="dark">
        <AppPreview className="h-[560px]" />
      </div>
    </div>
  ),
}
