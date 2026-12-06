import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconCalendar, IconDownload, IconFileZip, IconMessageCircle, IconPlus, IconSearch, IconStar } from "@tabler/icons-react"
import { useState } from "react"
import { Page, Rule, Rules, Section, Stage } from "../docs/kit"
import { Button } from "./Button"
import { EmptyState } from "./EmptyState"
import { ListRow } from "./ListRow"

const meta = {
  title: "组件/空状态 EmptyState",
  component: EmptyState,
  args: { icon: <IconMessageCircle />, title: "还没有对话" },
} satisfies Meta<typeof EmptyState>

export default meta
type Story = StoryObj<typeof meta>

export const 规格: Story = {
  render: () => (
    <Page
      title="空状态 EmptyState"
      lead="居中排列：40px 圆形 muted 底座里放图标，下面是标题、一句描述和可选的操作。挂载时整体淡入 220ms ease-enter，不位移。窄面板里用紧凑档，整体低一档。"
    >
      <Section title="默认" note="主列与整页。图标 20px，标题 text-body 中粗，描述 text-small，操作按钮用 md。">
        <Stage className="grid grid-cols-2 gap-6">
          <div className="rounded-lg border border-border-subtle">
            <EmptyState
              icon={<IconMessageCircle />}
              title="还没有对话"
              description="问一个问题，或者把文件拖进来开始。"
              action={
                <Button variant="primary" icon={<IconPlus />}>
                  新建对话
                </Button>
              }
            />
          </div>
          <div className="rounded-lg border border-border-subtle">
            <EmptyState icon={<IconCalendar />} title="没有已安排的任务" description="在对话里说「每个交易日 9 点提醒我看盘」，就会出现在这里。" />
          </div>
        </Stage>
      </Section>

      <Section
        title="紧凑"
        note="右栏、弹层等窄面板。底座 32px、图标 16px，标题降到 text-control，操作按钮用 sm。描述仍是 text-small：11px 的 caption 只给时间戳、计数这类元信息，不给成句的说明。"
      >
        <Stage className="items-start gap-6">
          <div className="w-72 rounded-lg border border-border bg-surface">
            <EmptyState
              size="compact"
              icon={<IconStar />}
              title="自选为空"
              description="搜索股票代码或名称，加入后在这里看实时行情。"
              action={
                <Button size="sm" icon={<IconPlus />}>
                  添加自选
                </Button>
              }
            />
          </div>
          <div className="w-72 rounded-lg border border-border bg-surface">
            <EmptyState size="compact" icon={<IconSearch />} title="没有匹配的插件" />
          </div>
        </Stage>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>标题直说什么是空的：「还没有对话」「自选为空」。描述说怎么让它不空，一句话。</Rule>
          <Rule>最多一个操作，就是描述里说的那件事。筛选落空时操作是「清除筛选」。</Rule>
          <Rule>空状态替换原内容时只淡入，不滑入；原内容的退场由列表自己负责。</Rule>
          <Rule kind="dont">不要放插画或大图，也不要写「哎呀」「这里空空如也」这类语气词。</Rule>
          <Rule kind="dont">加载中不是空状态。数据没到时用骨架屏，确认为空后才显示空状态。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

const DOWNLOADS = [
  { name: "FtAi-Desktop-0.15.10-arm64.dmg", size: "186 MB" },
  { name: "宁德时代-2026Q3-财报.pdf", size: "4.2 MB" },
  { name: "持仓明细-202612.xlsx", size: "86 KB" },
]

function DownloadsPanel() {
  const [items, setItems] = useState(DOWNLOADS)
  return (
    <div className="flex w-80 flex-col rounded-lg border border-border bg-surface">
      <div className="flex h-11 items-center justify-between border-b border-border-subtle pr-2 pl-3">
        <span className="text-control font-medium text-foreground">下载</span>
        <Button size="xs" variant="ghost" disabled={items.length === 0} onClick={() => setItems([])}>
          清除全部
        </Button>
      </div>
      {/* 固定高度：列表与空状态互换时面板不跳，空状态在原位置淡入 */}
      <div className="flex h-60 flex-col p-1.5">
        {items.length > 0 ? (
          items.map((item) => (
            <ListRow key={item.name} density="compact" icon={<IconFileZip />} trailing={item.size}>
              {item.name}
            </ListRow>
          ))
        ) : (
          <EmptyState
            size="compact"
            className="my-auto"
            icon={<IconDownload />}
            title="没有下载任务"
            description="对话里生成的文件和应用更新会出现在这里。"
            action={
              <Button size="sm" onClick={() => setItems(DOWNLOADS)}>
                恢复示例
              </Button>
            }
          />
        )}
      </div>
    </div>
  )
}

function SearchPanel() {
  const [query, setQuery] = useState("宁德")
  const matches = query === "" ? ["自选股", "企业微信助手", "内置终端"] : []
  return (
    <div className="flex w-80 flex-col rounded-lg border border-border bg-surface">
      <div className="flex h-11 items-center gap-2 border-b border-border-subtle px-3 text-control">
        <IconSearch size={16} className="text-muted-foreground" aria-hidden />
        <span className={query ? "text-foreground" : "text-faint-foreground"}>{query || "搜索插件"}</span>
      </div>
      <div className="flex h-60 flex-col p-1.5">
        {matches.length > 0 ? (
          matches.map((name) => (
            <ListRow key={name} density="compact">
              {name}
            </ListRow>
          ))
        ) : (
          <EmptyState
            size="compact"
            className="my-auto"
            icon={<IconSearch />}
            title={`没有找到「${query}」相关的插件`}
            description="换个关键词，或清除搜索条件。"
            action={
              <Button size="sm" variant="ghost" onClick={() => setQuery("")}>
                清除搜索
              </Button>
            }
          />
        )}
      </div>
      {matches.length > 0 && (
        <div className="border-t border-border-subtle p-1.5">
          <Button size="xs" variant="ghost" onClick={() => setQuery("宁德")}>
            再搜一次「宁德」
          </Button>
        </div>
      )}
    </div>
  )
}

export const 用法: Story = {
  render: () => (
    <Page
      title="空状态的出现"
      lead="点「清除全部」或「清除搜索」，看空状态与列表互换：空状态原位淡入 220ms，不位移。工具栏「动效 → 慢放 ×5」可以看清淡入过程。"
    >
      <Section title="列表清空与搜索落空" note="面板高度固定，内容互换时面板本身不跳。">
        <Stage className="items-start gap-6">
          <DownloadsPanel />
          <SearchPanel />
        </Stage>
      </Section>
    </Page>
  ),
}
