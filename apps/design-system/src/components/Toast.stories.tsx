import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconArchive, IconMessage } from "@tabler/icons-react"
import { useState } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { useToastDemo, type ShowToast } from "../docs/toast-demo"
import { Button, IconButton, ToastCard, Toaster, Tooltip } from "@ftai/design-system"

const meta = {
  title: "组件/轻提示 Toast",
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const 规格: Story = {
  render: () => (
    <Page
      title="轻提示 Toast"
      lead="告诉用户一个操作的结果，几秒后自己消失。出现在窗口顶部居中，最多同时 3 条，新的在最前。"
    >
      <Section title="类型" note="下面是静态外观。想看真实的进出场与堆叠，打开「交互」。">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="普通" value="role=status · 2.4s">
            <ToastCard className="w-[360px]" message="已复制链接" />
          </SpecRow>
          <SpecRow name="成功" value="role=status · 2.4s">
            <ToastCard className="w-[360px]" type="success" message="已保存工作区设置" />
          </SpecRow>
          <SpecRow name="失败" value="role=alert · 2.4s">
            <ToastCard className="w-[360px]" type="error" message="同步自选股失败：网络已断开" />
          </SpecRow>
          <SpecRow name="带操作" value="role=status · 6s">
            <ToastCard className="w-[360px]" message="已归档「季度复盘」" action={{ label: "撤销", onClick: () => {} }} closeButton />
          </SpecRow>
          <SpecRow name="多行" value="超出换行，不截断">
            <ToastCard
              className="w-[360px]"
              type="error"
              message="导入失败：「2025 年报.pdf」超过 50 MB，压缩后重试，或改用链接导入。"
              closeButton
            />
          </SpecRow>
        </div>
      </Section>

      <Section title="规格">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="位置" value="顶部居中 · top 16px">
            <span className="text-small text-muted-foreground">沿用现产品位置。层级 --z-toast，盖过对话框。</span>
          </SpecRow>
          <SpecRow name="外形" value="rounded-lg 12px · 宽 360px">
            <span className="text-small text-muted-foreground">
              不用胶囊：堆叠时各条要同宽，后面的条目才能整齐地从底边露出一截；胶囊按内容撑宽，宽窄不一叠在一起会从两侧穿帮，长报错也只能截断。
            </span>
          </SpecRow>
          <SpecRow name="容器" value="bg-popover · shadow-overlay · ≥ 40px 高">
            <span className="text-small text-muted-foreground">失败类型加 30% 红色描边，文字与图标用 destructive。</span>
          </SpecRow>
          <SpecRow name="文字" value="text-control 13px">
            <span className="text-small text-muted-foreground">成功图标用 success 色；普通提示不带图标。</span>
          </SpecRow>
          <SpecRow name="操作" value="至多一个 · 链接式按钮">
            <span className="text-small text-muted-foreground">点击后提示先关闭再执行。带操作的提示默认带关闭按钮。</span>
          </SpecRow>
          <SpecRow name="时长" value="普通 2.4s · 带操作 6s">
            <span className="text-small text-muted-foreground">沿用现产品。悬停或键盘聚焦时暂停，移开后从剩余时间接着倒数。</span>
          </SpecRow>
          <SpecRow name="数量" value="最多 3 条">
            <span className="text-small text-muted-foreground">
              第 4 条进来时最旧的一条直接退场，不排队。列表由提示的所有者持有（应用里是提示控制器），Toaster 只管展示，到点或关闭时回调所有者移出。
            </span>
          </SpecRow>
          <SpecRow name="堆叠" value="每层下移 8px · 缩小 0.05 · 不透明度降 0.25">
            <span className="text-small text-muted-foreground">悬停时展开成列表，条目间距 8px。</span>
          </SpecRow>
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>一句话说结果：「已归档」「已复制链接」，不用句号。</Rule>
          <Rule>句子里带可点击的词时，用 Intlify 的 renderParts 拼装，不按中文语序手拼字符串。操作失败另发一条错误提示。</Rule>
          <Rule>失败要说原因；能重试的，把「重试」做成操作按钮。</Rule>
          <Rule>能撤销的操作直接执行，再给一条带「撤销」的提示，不弹确认框。</Rule>
          <Rule kind="dont">不要用轻提示让用户做决定，那是对话框。</Rule>
          <Rule kind="dont">不要给用户一眼就能看到结果的操作再弹提示（比如勾选后列表已经变了）。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

const BURST: { text: string; type?: "success" | "error" }[] = [
  { text: "已加入自选：贵州茅台", type: "success" },
  { text: "已加入自选：宁德时代", type: "success" },
  { text: "已复制链接" },
  { text: "行情连接已断开，正在重连", type: "error" },
  { text: "已加入自选：招商银行", type: "success" },
]

function TriggerPanel({ toast, clear }: { toast: ShowToast; clear: () => void }) {
  return (
    <Section
      title="触发"
      note="连点几下或用「连发 5 条」：新的从上方滑入，旧的往下错开、缩小、变淡，第 4 条进来时最旧的淡出。把指针移到顶部的提示上，堆叠展开成列表，计时全部暂停；移开后接着倒数。"
    >
      <Stage>
        <Button variant="secondary" onClick={() => toast("已复制链接")}>
          普通
        </Button>
        <Button variant="secondary" onClick={() => toast("已保存工作区设置", { type: "success" })}>
          成功
        </Button>
        <Button
          variant="secondary"
          onClick={() => toast("同步自选股失败：网络已断开", { type: "error", action: { label: "重试", onClick: () => toast("正在重新同步…") } })}
        >
          失败（可重试）
        </Button>
        <Button
          variant="primary"
          onClick={() => {
            BURST.forEach(({ text, type }, index) => {
              window.setTimeout(() => toast(text, { type }), index * 150)
            })
          }}
        >
          连发 5 条
        </Button>
        <Button variant="ghost" onClick={clear}>
          全部关闭
        </Button>
      </Stage>
    </Section>
  )
}

const SESSIONS = ["贵州茅台 2025 年报要点", "宁德时代产能跟踪", "美联储议息前瞻", "港股通南向资金周报"]

function ArchiveDemo({ toast }: { toast: ShowToast }) {
  const [sessions, setSessions] = useState(SESSIONS)

  function archive(name: string) {
    setSessions((list) => list.filter((item) => item !== name))
    toast(`已归档「${name}」`, {
      action: {
        label: "撤销",
        // 按原顺序放回，而不是追加到末尾
        onClick: () => setSessions((list) => SESSIONS.filter((item) => item === name || list.includes(item))),
      },
    })
  }

  return (
    <Section title="撤销" note="归档能撤销，所以直接执行，再给一条 6 秒的「撤销」提示，不弹确认框。">
      <div className="flex flex-col rounded-lg border border-border bg-surface p-1">
        {sessions.map((name) => (
          <div key={name} className="flex h-control-lg items-center gap-2 rounded-md pr-1 pl-2.5 text-control text-foreground hover:bg-hover">
            <IconMessage className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">{name}</span>
            <Tooltip content="归档">
              <IconButton label="归档" size="sm" icon={<IconArchive />} onClick={() => archive(name)} />
            </Tooltip>
          </div>
        ))}
        {sessions.length === 0 && (
          <div className="flex h-control-lg items-center justify-between pl-2.5 text-control text-faint-foreground">
            会话都归档了
            <Button size="sm" variant="ghost" onClick={() => setSessions(SESSIONS)}>
              恢复示例
            </Button>
          </div>
        )}
      </div>
    </Section>
  )
}

function InteractionPage() {
  const demo = useToastDemo()
  return (
    <Page
      title="轻提示的动效"
      lead="进出场、错开与展开都用 CSS transition：快速连发时每条的目标位置一直在变，transition 能从当前位置中途改向。顶部工具栏「动效 → 慢放 ×5」后连发几条，看它们怎么让位。"
    >
      <TriggerPanel toast={demo.show} clear={demo.clear} />
      <ArchiveDemo toast={demo.show} />
      <Section title="动效参数">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="进场" value="220ms · ease-enter">
            <span className="text-small text-muted-foreground">从上方 8px（--enter-offset × 2）下移 + 淡入。</span>
          </SpecRow>
          <SpecRow name="让位、展开、收起" value="220ms · ease-enter">
            <span className="text-small text-muted-foreground">同一条过渡：起步快，悬停马上有反馈，中途改向也不顿。</span>
          </SpecRow>
          <SpecRow name="退场" value="160ms · ease-exit">
            <span className="text-small text-muted-foreground">淡出 + 缩到当前大小的 96%（--enter-scale），原地退场，淡出结束后卸载。</span>
          </SpecRow>
          <SpecRow name="堆叠" value="下移 8px · 缩小 0.05 · 不透明度 −0.25 / 层">
            <span className="text-small text-muted-foreground">缩放原点在顶边，后面的条目只从底边露出一截。</span>
          </SpecRow>
          <SpecRow name="减少动态效果" value="进场位移、退场缩放归零">
            <span className="text-small text-muted-foreground">只剩淡入淡出；堆叠的错开是布局，不受影响。</span>
          </SpecRow>
        </div>
      </Section>
      <Toaster toasts={demo.toasts} onDismiss={demo.dismiss} />
    </Page>
  )
}

export const 交互: Story = {
  render: () => <InteractionPage />,
}
