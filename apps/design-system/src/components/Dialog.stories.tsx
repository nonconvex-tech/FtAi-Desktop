import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconMessage, IconPencil, IconPuzzle, IconTrash } from "@tabler/icons-react"
import { useState } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { Button, IconButton } from "@ftai/design-system"
import { ConfirmDialog, Dialog, DialogBody, DialogClose, DialogContent, DialogFooter, DialogTrigger, type DialogSize } from "./Dialog"
import { Tooltip, TooltipProvider } from "./Tooltip"

const meta = {
  title: "组件/对话框 Dialog",
  decorators: [
    (Story) => (
      <TooltipProvider>
        <Story />
      </TooltipProvider>
    ),
  ],
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms))

const inputClass =
  "h-control-md w-full rounded-md border border-input bg-card px-3 text-control text-foreground outline-none focus-field placeholder:text-faint-foreground"

const SIZES: { size: DialogSize; px: number; title: string; use: string }[] = [
  { size: "sm", px: 400, title: "退出登录", use: "确认框、只有一两项的简单表单" },
  { size: "md", px: 480, title: "新建工作区", use: "默认：常规表单与说明" },
  { size: "lg", px: 640, title: "选择要导入的会话", use: "列表、多段说明、预览" },
]

function SizeDemo({ size, px, title, use }: (typeof SIZES)[number]) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="secondary">
          {size} · {px}px
        </Button>
      </DialogTrigger>
      <DialogContent size={size} title={title} description={`${size} 档，最宽 ${px}px。${use}。`}>
        <DialogBody>
          <p className="text-muted-foreground">窗口变窄时宽度收到「视口 − 32px」，左右各留 16px。</p>
        </DialogBody>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="secondary">取消</Button>
          </DialogClose>
          <DialogClose asChild>
            <Button variant="primary">好的</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ConfirmDemo({ destructive }: { destructive: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button variant={destructive ? "destructive-ghost" : "secondary"} onClick={() => setOpen(true)}>
        {destructive ? "清空回收站" : "退出登录"}
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        destructive={destructive}
        title={destructive ? "清空回收站？" : "退出登录？"}
        description={destructive ? "回收站里的 12 个会话会被永久删除，无法恢复。" : "本机的会话与工作区会保留，下次登录后继续使用。"}
        confirmLabel={destructive ? "清空" : "退出"}
        onConfirm={() => wait(600)}
      />
    </>
  )
}

export const 规格: Story = {
  render: () => (
    <Page
      title="对话框 Dialog"
      lead="打断当前操作、要用户做决定或填写内容时才用。遮罩压暗背景，内容从下方 8px 上浮并放大到位。"
    >
      <Section title="尺寸" note="三档宽度，高度随内容，最高到视口上下各留 16px。">
        <Stage>
          {SIZES.map((item) => (
            <SizeDemo key={item.size} {...item} />
          ))}
        </Stage>
      </Section>

      <Section title="确认框 ConfirmDialog" note="sm 宽、无右上角关闭、点遮罩不关闭。危险操作打开时聚焦「取消」，普通确认聚焦确认按钮。">
        <Stage>
          <ConfirmDemo destructive={false} />
          <ConfirmDemo destructive />
        </Stage>
      </Section>

      <Section title="结构">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="遮罩" value="bg-overlay · 浅色 28% / 深色 50%">
            <span className="text-small text-muted-foreground">点遮罩关闭普通对话框；确认框不关闭。</span>
          </SpecRow>
          <SpecRow name="容器" value="bg-popover · shadow-modal · rounded-xl 16px">
            <span className="text-small text-muted-foreground">阴影比菜单深一档，表明它在所有浮层之上。</span>
          </SpecRow>
          <SpecRow name="标题区" value="text-subtitle 16px 600 · 说明 text-body 14px">
            <span className="text-small text-muted-foreground">标题必填（DialogContent 的 title），说明可选，一两句。</span>
          </SpecRow>
          <SpecRow name="正文" value="DialogBody · 超出时滚动">
            <span className="text-small text-muted-foreground">标题与底部按钮固定，只有正文滚动。</span>
          </SpecRow>
          <SpecRow name="底部" value="DialogFooter · 按钮 md 32px">
            <span className="text-small text-muted-foreground">右对齐，次要在左、主要在右，间距 8px。</span>
          </SpecRow>
          <SpecRow name="关闭按钮" value="IconButton sm 28px · 右上角">
            <span className="text-small text-muted-foreground">在 DOM 最后：打开时焦点先落到正文的第一个输入框。</span>
          </SpecRow>
          <SpecRow name="内边距" value="20px">
            <span className="text-small text-muted-foreground">标题到正文 16px，正文到按钮 20px。</span>
          </SpecRow>
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>主按钮写动词（删除、保存、退出），不写「确定」「是」。</Rule>
          <Rule>确认框与单值输入框都用 Dialog 组合，不自制遮罩；必须有标题。单值输入打开时聚焦并全选，空值提交就地提示。</Rule>
          <Rule>确认是异步的，就把 Promise 交给 onConfirm：按钮转圈，对话框等完成才关；失败时保持打开。</Rule>
          <Rule>不可撤销的操作用 destructive 确认框；能撤销的（归档、移出列表）直接做，再给一条带「撤销」的轻提示。</Rule>
          <Rule kind="dont">不要在对话框里再打开对话框。</Rule>
          <Rule kind="dont">不要用对话框通知结果，那是轻提示。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

const INITIAL_SESSIONS = ["贵州茅台 2025 年报要点", "宁德时代产能跟踪", "美联储议息前瞻"]

function DeleteSessionDemo() {
  const [sessions, setSessions] = useState(INITIAL_SESSIONS)
  const [open, setOpen] = useState(false)
  // 关闭后保留最后一个目标：退场动画期间标题不会变成空的
  const [target, setTarget] = useState(INITIAL_SESSIONS[0])
  return (
    <Section title="删除确认（异步 1.2 秒）" note="点删除后按钮先被拦住，300ms 后出现转圈；期间 Esc、遮罩、取消都不能关闭，完成后对话框关闭、会话从列表消失。">
      <div className="flex flex-col rounded-lg border border-border bg-surface p-1">
        {sessions.map((name) => (
          <div key={name} className="flex h-control-lg items-center gap-2 rounded-md pr-1 pl-2.5 text-control text-foreground hover:bg-hover">
            <IconMessage className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">{name}</span>
            <Tooltip content="删除会话">
              <IconButton
                label="删除会话"
                size="sm"
                variant="destructive-ghost"
                icon={<IconTrash />}
                onClick={() => {
                  setTarget(name)
                  setOpen(true)
                }}
              />
            </Tooltip>
          </div>
        ))}
        {sessions.length === 0 && (
          <div className="flex h-control-lg items-center justify-between pl-2.5 text-control text-faint-foreground">
            会话都删完了
            <Button size="sm" variant="ghost" onClick={() => setSessions(INITIAL_SESSIONS)}>
              恢复示例
            </Button>
          </div>
        )}
      </div>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        destructive
        title={`删除「${target}」？`}
        description="对话记录会一起删除，无法恢复。工作区里的文件不受影响。"
        confirmLabel="删除"
        onConfirm={async () => {
          await wait(1200)
          setSessions((list) => list.filter((name) => name !== target))
        }}
      />
    </Section>
  )
}

function RenameDemo() {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState("宁德时代产能跟踪")
  const [draft, setDraft] = useState(name)
  return (
    <Section title="表单" note="打开时焦点落在输入框并全选，回车提交。">
      <Stage>
        <span className="text-control text-foreground">{name}</span>
        <Dialog
          open={open}
          onOpenChange={(next) => {
            setOpen(next)
            if (next) setDraft(name)
          }}
        >
          <DialogTrigger asChild>
            <Button variant="secondary" size="sm" icon={<IconPencil />}>
              重命名
            </Button>
          </DialogTrigger>
          <DialogContent size="sm" title="重命名会话">
            {/* contents：表单不生成盒子，正文与底部仍是对话框的直接弹性子项，正文滚动照常 */}
            <form
              className="contents"
              onSubmit={(event) => {
                event.preventDefault()
                setName(draft.trim())
                setOpen(false)
              }}
            >
              <DialogBody>
                <input aria-label="会话名称" className={inputClass} value={draft} onChange={(event) => setDraft(event.target.value)} />
              </DialogBody>
              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="secondary">取消</Button>
                </DialogClose>
                <Button type="submit" variant="primary" disabled={!draft.trim()}>
                  保存
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </Stage>
    </Section>
  )
}

const PERMISSIONS = [
  ["读取自选股列表", "用于在行情卡片里标出已关注的股票。"],
  ["读取当前会话", "只在你调用插件时读取，不在后台读取。"],
  ["联网访问 quote.example.com", "获取实时行情与盘口数据。"],
  ["写入工作区文件", "导出行情快照到当前工作区的 exports 目录。"],
  ["发送系统通知", "价格触及提醒线时通知你。"],
  ["读取剪贴板", "识别你复制的股票代码。"],
  ["在后台定时运行", "每个交易日 9:15 刷新提醒线。"],
  ["读取账户地区", "选择对应市场的交易日历。"],
  ["使用模型额度", "生成每日行情摘要，约每天 2 次调用。"],
  ["读取已安装的数据源", "与已有数据源去重。"],
  ["访问本地缓存", "缓存最近 30 天的日 K 线。"],
  ["注册快捷键 ⇧⌘Q", "在任意页面打开行情面板。"],
]

function LongContentDemo() {
  return (
    <Section title="长内容" note="窗口不够高时，标题与按钮固定，中间滚动；对话框离视口上下各 16px。把浏览器窗口拉矮试试。">
      <Stage>
        <Dialog>
          <DialogTrigger asChild>
            <Button variant="secondary" icon={<IconPuzzle />}>
              安装「行情助手」
            </Button>
          </DialogTrigger>
          <DialogContent title="「行情助手」申请以下权限" description="安装后可以在设置 → 功能与插件里随时停用。">
            <DialogBody>
              <ul className="flex flex-col">
                {PERMISSIONS.map(([name, detail]) => (
                  <li key={name} className="flex flex-col gap-0.5 border-b border-border-subtle py-2.5 last:border-b-0">
                    <span className="text-control font-medium text-foreground">{name}</span>
                    <span className="text-small text-muted-foreground">{detail}</span>
                  </li>
                ))}
              </ul>
            </DialogBody>
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="secondary">取消</Button>
              </DialogClose>
              <DialogClose asChild>
                <Button variant="primary">安装</Button>
              </DialogClose>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </Stage>
    </Section>
  )
}

export const 交互: Story = {
  render: () => (
    <Page
      title="对话框的动效"
      lead="遮罩淡入；内容从下方 8px 上浮、从 97% 放大到位。关闭时淡出并缩回 97%，比进场快一档。顶部工具栏「动效 → 慢放 ×5」能看清过程。"
    >
      <DeleteSessionDemo />
      <RenameDemo />
      <LongContentDemo />
      <Section title="动效参数">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="遮罩进场" value="220ms · ease-enter">
            <span className="text-small text-muted-foreground">只淡入。</span>
          </SpecRow>
          <SpecRow name="内容进场" value="300ms · ease-enter">
            <span className="text-small text-muted-foreground">淡入 + 上浮 8px（--dialog-enter-offset）+ 从 97% 放大（--dialog-enter-scale），原点在中心。</span>
          </SpecRow>
          <SpecRow name="退场" value="160ms · ease-exit">
            <span className="text-small text-muted-foreground">遮罩淡出；内容淡出并缩回 97%，不下沉。</span>
          </SpecRow>
          <SpecRow name="异步确认" value="300ms 后转圈 · 至少 400ms">
            <span className="text-small text-muted-foreground">沿用按钮的 loading 节奏，快操作不闪转圈。</span>
          </SpecRow>
          <SpecRow name="减少动态效果" value="位移、缩放归零">
            <span className="text-small text-muted-foreground">只剩淡入淡出。</span>
          </SpecRow>
        </div>
      </Section>
    </Page>
  ),
}
