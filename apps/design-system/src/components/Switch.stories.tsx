import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { Switch, type SwitchProps, type SwitchSize } from "@ftai/design-system"

const meta = {
  title: "组件/开关 Switch",
  component: Switch,
  args: { children: "自动更新", size: "md", disabled: false },
  argTypes: {
    size: { control: "inline-radio", options: ["sm", "md"] },
  },
} satisfies Meta<typeof Switch>

export default meta
type Story = StoryObj<typeof meta>

/** 调参台：右侧面板改尺寸、禁用。 */
export const 调参台: Story = {
  parameters: { layout: "centered" },
}

const SIZES: { size: SwitchSize; track: string; use: string }[] = [
  { size: "md", track: "36 × 20", use: "默认：设置行、面板" },
  { size: "sm", track: "28 × 16", use: "密集列表、表格行内" },
]

/** 设置行：开关放行尾，标题与说明作为 children 放进同一个 label，整行都能点 */
function SettingRow({ title, description, ...props }: { title: string; description: string } & SwitchProps) {
  return (
    <Switch {...props} className="flex w-full flex-row-reverse justify-between gap-6 border-b border-border-subtle py-3 last:border-b-0">
      <span className="flex min-w-0 flex-col">
        <span className="font-medium">{title}</span>
        <span className="text-small text-muted-foreground">{description}</span>
      </span>
    </Switch>
  )
}

export const 规格: Story = {
  render: () => (
    <Page
      title="开关 Switch"
      lead="关闭时轨道是控件描边色（--border-control，两种主题下对底色都 ≥ 3:1），开启时是 primary。切换即时生效：滑块用弹簧曲线滑过去，轨道色同步渐变；按住时滑块横向拉宽，松开弹回。"
    >
      <Section title="尺寸" note="滑块与轨道之间留 2px。sm 只用在行高不够 32px 的地方。">
        <div className="rounded-lg border border-border bg-background px-6">
          {SIZES.map(({ size, track, use }) => (
            <SpecRow key={size} name={size} value={track}>
              <Switch size={size} aria-label={`${use}（关）`} />
              <Switch size={size} aria-label={`${use}（开）`} defaultChecked />
              <span className="text-small text-faint-foreground">{use}</span>
            </SpecRow>
          ))}
        </div>
      </Section>

      <Section title="状态" note="开关没有 hover 态：滑块本身已经说明可操作，轨道颜色只用来表示开或关。">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="关" value="border-strong">
            <Switch>开机时启动</Switch>
          </SpecRow>
          <SpecRow name="开" value="primary">
            <Switch defaultChecked>自动更新</Switch>
          </SpecRow>
          <SpecRow name="禁用" value="opacity 40%">
            <Switch disabled>远程控制</Switch>
            <Switch disabled defaultChecked>
              本地加密存储
            </Switch>
          </SpecRow>
          <SpecRow name="聚焦" value="2px 强调色外框">
            <span className="text-small text-faint-foreground">按 Tab 到上面任一开关查看，外框瞬时出现</span>
          </SpecRow>
        </div>
      </Section>

      <Section title="设置行" note="开关放行尾：标题与说明作为 children，className 加 flex-row-reverse justify-between，整行文字都能点。">
        <div className="w-full max-w-xl rounded-lg border border-border bg-background px-5">
          <SettingRow title="自动更新" description="有新版本时在后台下载，下次启动时安装" defaultChecked />
          <SettingRow title="开机时启动" description="登录系统后在菜单栏常驻" />
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>改动当场生效的设置用开关；要点「保存」才生效的选项用复选框。</Rule>
          <Rule>标签写设置本身（「自动更新」），不写「开启自动更新」，开或关由开关表达。</Rule>
          <Rule kind="dont">不要在开关旁再写「已开启 / 已关闭」。</Rule>
          <Rule kind="dont">不要用开关触发一次性操作（「立即同步」），那是按钮。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

function NotificationSettings() {
  const [enabled, setEnabled] = useState(true)
  return (
    <div className="w-full max-w-xl rounded-lg border border-border bg-background px-5">
      <SettingRow
        title="新消息通知"
        description="Agent 完成任务或需要你确认时提醒"
        checked={enabled}
        onChange={(event) => setEnabled(event.target.checked)}
      />
      <SettingRow title="通知声音" description="随通知播放提示音" defaultChecked disabled={!enabled} />
      <SettingRow title="价格提醒" description="自选标的触及提醒价时通知" disabled={!enabled} />
    </div>
  )
}

export const 交互: Story = {
  render: () => (
    <Page
      title="交互"
      lead="点击或按空格切换。按住不放，滑块会横向拉宽，像被手指压扁；松开时它一边恢复宽度一边滑到另一端。工具栏「动效 → 慢放 ×5」能看清弹簧的过冲与拉宽。"
    >
      <Section title="按住再松开" note="按住期间滑块拉宽 4px（sm 3px），开启态向左长、右端贴住轨道不动。">
        <Stage className="justify-center gap-10 py-12">
          <Switch defaultChecked>自动更新</Switch>
          <Switch>开机时启动</Switch>
          <Switch size="sm">紧凑模式</Switch>
        </Stage>
      </Section>

      <Section title="联动" note="关掉「新消息通知」，下面两项随之禁用（40% 不透明度，瞬时）。">
        <Stage className="justify-center py-10">
          <NotificationSettings />
        </Stage>
      </Section>

      <Section title="动效参数">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="滑块位移" value="160ms · ease-spring">
            <span className="text-small text-muted-foreground">约 4% 过冲后落定；md 位移 16px，sm 12px</span>
          </SpecRow>
          <SpecRow name="轨道色" value="160ms · ease-enter">
            <span className="text-small text-muted-foreground">与滑块同时开始、同时结束；只过渡底色，焦点外框不过渡</span>
          </SpecRow>
          <SpecRow name="按下拉宽" value="60ms · ease-exit">
            <span className="text-small text-muted-foreground">+4px（sm +3px）；减少动态效果时不拉宽，滑块照常滑动</span>
          </SpecRow>
          <SpecRow name="松开回弹" value="160ms · ease-spring">
            <span className="text-small text-muted-foreground">宽度与位移一起回到弹簧曲线</span>
          </SpecRow>
        </div>
      </Section>
    </Page>
  ),
}
