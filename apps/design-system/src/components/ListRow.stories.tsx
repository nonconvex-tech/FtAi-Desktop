import type { Meta, StoryObj } from "@storybook/react-vite"
import {
  IconBrain,
  IconDatabase,
  IconDots,
  IconFolder,
  IconKeyboard,
  IconMessageCircle,
  IconPalette,
  IconPin,
  IconPlug,
  IconPlus,
  IconSettings,
} from "@tabler/icons-react"
import { useState, type ReactNode } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { Badge, CountBadge } from "./Badge"
import { IconButton } from "./Button"
import { ListRow } from "./ListRow"
import { Spinner } from "./Spinner"

const meta = {
  title: "组件/列表行 ListRow",
  component: ListRow,
  args: { children: "季度复盘" },
} satisfies Meta<typeof ListRow>

export default meta
type Story = StoryObj<typeof meta>

const ROW_ACTIONS = (
  <>
    <IconButton size="xs" label="置顶" icon={<IconPin />} />
    <IconButton size="xs" label="更多操作" icon={<IconDots />} />
  </>
)

function Panel({ children }: { children: ReactNode }) {
  return <div className="flex w-72 flex-col gap-0.5 rounded-lg bg-surface p-1.5">{children}</div>
}

export const 规格: Story = {
  render: () => (
    <Page
      title="列表行 ListRow"
      lead="侧栏、设置导航、会话列表的行：8px 圆角，左右 8px 内边距。悬停 bg-hover，按下 bg-pressed，选中 bg-selected 加粗；颜色全部瞬时切换，不做按压缩放。"
    >
      <Section title="密度" note="default 32px 用于设置与能力中心；compact 28px 用于侧栏会话列表这类长列表。">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="default" value="h-control-md · 32px">
            <Panel>
              <ListRow icon={<IconMessageCircle />}>季度复盘：持仓变化整理</ListRow>
            </Panel>
          </SpecRow>
          <SpecRow name="compact" value="h-control-sm · 28px">
            <Panel>
              <ListRow density="compact" icon={<IconMessageCircle />}>
                季度复盘：持仓变化整理
              </ListRow>
            </Panel>
          </SpecRow>
        </div>
      </Section>

      <Section title="组成" note="图标 16px，未选中 muted-foreground、选中变 foreground。标题单行截断。带「悬停出操作」的行请把指针移上去，或用 Tab 聚焦。">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="图标 + 标题">
            <Panel>
              <ListRow icon={<IconFolder />}>研究笔记</ListRow>
            </Panel>
          </SpecRow>
          <SpecRow name="行尾：时间" value="text-small · faint">
            <Panel>
              <ListRow icon={<IconMessageCircle />} trailing="14:32">
                宁德时代三季报要点
              </ListRow>
            </Panel>
          </SpecRow>
          <SpecRow name="行尾：徽标 / 进行中">
            <Panel>
              <ListRow icon={<IconMessageCircle />} trailing={<CountBadge count={3} tone="primary" />}>
                企业微信：客户跟进
              </ListRow>
              <ListRow icon={<IconMessageCircle />} trailing={<Spinner size="xs" />}>
                对比三家券商的观点
              </ListRow>
            </Panel>
          </SpecRow>
          <SpecRow name="描述" value="第二行 text-small，行高随内容">
            <Panel>
              <ListRow icon={<IconPlug />} description="实时行情与分时图" trailing={<Badge tone="success">已启用</Badge>}>
                自选股
              </ListRow>
            </Panel>
          </SpecRow>
          <SpecRow name="悬停出操作" value="actions 替换 trailing">
            <Panel>
              <ListRow icon={<IconMessageCircle />} trailing="昨天" actions={ROW_ACTIONS}>
                Python 回测脚本报错排查
              </ListRow>
            </Panel>
          </SpecRow>
          <SpecRow name="选中" value='aria-current="page"'>
            <Panel>
              <ListRow icon={<IconMessageCircle />} trailing="09:47" selected>
                帮我写一份客户周报模板
              </ListRow>
            </Panel>
          </SpecRow>
          <SpecRow name="禁用" value="opacity 40%">
            <Panel>
              <ListRow icon={<IconPlug />} disabled>
                内置终端（管理员已关闭）
              </ListRow>
            </Panel>
          </SpecRow>
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>行尾的操作在悬停、键盘聚焦到这一行、或它打开的菜单还开着时出现，同时藏起时间与徽标；两者占同一个位置，标题不会因此重新截断。</Rule>
          <Rule>选中后再悬停仍是选中底色，不再加深；按下时统一是 pressed。</Rule>
          <Rule>键盘焦点框向内收 2px：行常贴着滚动容器的边，外扩的框会被裁掉。</Rule>
          <Rule kind="dont">不要给行加按压缩放或 hover 位移，大面积的晃动比反馈更显眼。</Rule>
          <Rule kind="dont">trailing 里不放可点的东西，可点的一律放 actions。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

interface Session {
  id: string
  title: string
  group: string
  time: string
  running?: boolean
  unread?: number
}

const SESSIONS: Session[] = [
  { id: "s1", title: "季度复盘：持仓变化整理", group: "今天", time: "14:32", running: true },
  { id: "s2", title: "宁德时代三季报要点", group: "今天", time: "11:05", unread: 3 },
  { id: "s3", title: "帮我写一份客户周报模板", group: "今天", time: "09:47" },
  { id: "s4", title: "对比三家券商对半导体的观点", group: "昨天", time: "昨天" },
  { id: "s5", title: "Python 回测脚本报错排查", group: "昨天", time: "昨天", unread: 128 },
  { id: "s6", title: "整理 12 月路演日程", group: "更早", time: "12月1日" },
]

function SessionSidebar({ onLog }: { onLog: (text: string) => void }) {
  const [selected, setSelected] = useState("s3")
  const [unread, setUnread] = useState(() => Object.fromEntries(SESSIONS.map((s) => [s.id, s.unread ?? 0])))
  const groups = [...new Set(SESSIONS.map((s) => s.group))]

  return (
    <nav aria-label="会话" className="flex w-64 shrink-0 flex-col gap-3 rounded-lg border border-border bg-surface p-1.5">
      <div className="flex items-center justify-between pl-2">
        <span className="text-small font-medium text-muted-foreground">会话</span>
        <IconButton size="xs" label="新建对话" icon={<IconPlus />} onClick={() => onLog("新建对话")} />
      </div>
      {groups.map((group) => (
        <div key={group} className="flex flex-col gap-0.5">
          <span className="px-2 pb-0.5 text-caption text-faint-foreground">{group}</span>
          {SESSIONS.filter((s) => s.group === group).map((session) => (
            <ListRow
              key={session.id}
              density="compact"
              selected={selected === session.id}
              onClick={() => {
                setSelected(session.id)
                // 打开即已读：未读徽标随选中立即消失
                setUnread((prev) => ({ ...prev, [session.id]: 0 }))
              }}
              trailing={
                session.running ? (
                  <Spinner size="xs" label="运行中" />
                ) : unread[session.id] > 0 ? (
                  <CountBadge count={unread[session.id]} tone="primary" />
                ) : (
                  session.time
                )
              }
              actions={
                <>
                  <IconButton size="xs" label="置顶" icon={<IconPin />} onClick={() => onLog(`置顶「${session.title}」`)} />
                  <IconButton size="xs" label="更多操作" icon={<IconDots />} onClick={() => onLog(`更多操作「${session.title}」`)} />
                </>
              }
            >
              {session.title}
            </ListRow>
          ))}
        </div>
      ))}
    </nav>
  )
}

const SETTINGS = [
  { id: "general", label: "通用", icon: <IconSettings /> },
  { id: "models", label: "模型", icon: <IconBrain /> },
  { id: "data", label: "数据源", icon: <IconDatabase /> },
  { id: "plugins", label: "功能与插件", icon: <IconPlug />, badge: 2 },
  { id: "appearance", label: "外观", icon: <IconPalette /> },
  { id: "shortcuts", label: "快捷键", icon: <IconKeyboard /> },
]

function SettingsNav() {
  const [selected, setSelected] = useState("appearance")
  return (
    <nav aria-label="设置" className="flex w-56 shrink-0 flex-col gap-0.5 rounded-lg border border-border bg-surface p-1.5">
      {SETTINGS.map((item) => (
        <ListRow
          key={item.id}
          icon={item.icon}
          selected={selected === item.id}
          trailing={item.badge ? <CountBadge count={item.badge} tone="primary" /> : undefined}
          onClick={() => setSelected(item.id)}
        >
          {item.label}
        </ListRow>
      ))}
    </nav>
  )
}

export const 交互: Story = {
  render: function Render() {
    const [log, setLog] = useState("")
    return (
      <Page
        title="可点选的侧栏"
        lead="点行切换选中（打开会话即已读，未读数消失）；悬停时行尾的时间换成操作按钮；Tab 逐行聚焦，聚焦行同样显示操作，再 Tab 进入操作按钮。颜色与显隐都是瞬时的，慢放 ×5 下只有行尾图标按钮的按压缩放会变慢。"
      >
        <Section title="会话列表（compact）与设置导航（default）">
          <Stage className="items-start gap-6">
            <SessionSidebar onLog={setLog} />
            <SettingsNav />
            <p className="min-w-0 flex-1 text-small text-muted-foreground" aria-live="polite">
              {log ? `最近操作：${log}` : "点行尾的操作按钮，这里会显示它触发了什么，行的选中不受影响。"}
            </p>
          </Stage>
        </Section>
      </Page>
    )
  },
}
