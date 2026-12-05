import type { Meta, StoryObj } from "@storybook/react-vite"
import {
  IconArchive,
  IconChevronDown,
  IconCopy,
  IconDots,
  IconDownload,
  IconFolder,
  IconFolderSymlink,
  IconLink,
  IconPencil,
  IconPin,
  IconSortDescending,
  IconTrash,
} from "@tabler/icons-react"
import { useState } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { Button, IconButton } from "@ftai/design-system"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./DropdownMenu"
import { Tooltip, TooltipProvider } from "./Tooltip"

const meta = {
  title: "组件/下拉菜单 DropdownMenu",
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

const WORKSPACES = ["个人研究", "量化策略组", "季度复盘", "行业周报", "港股通观察"]

/** 会话「更多」菜单的项：图标、快捷键、子菜单、禁用、危险项。规格页与交互页共用。 */
function SessionMenuItems({ onPick }: { onPick?: (label: string) => void }) {
  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuItem icon={<IconPencil />} shortcut="⌘R" onSelect={() => onPick?.("重命名")}>
          重命名
        </DropdownMenuItem>
        <DropdownMenuItem icon={<IconPin />} onSelect={() => onPick?.("置顶")}>
          置顶
        </DropdownMenuItem>
        <DropdownMenuItem icon={<IconLink />} shortcut="⇧⌘C" onSelect={() => onPick?.("复制链接")}>
          复制链接
        </DropdownMenuItem>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger icon={<IconFolderSymlink />}>移动到工作区</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            {WORKSPACES.map((name) => (
              <DropdownMenuItem key={name} icon={<IconFolder />} onSelect={() => onPick?.(`移动到「${name}」`)}>
                {name}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuItem icon={<IconDownload />} disabled>
          导出 PDF（生成中）
        </DropdownMenuItem>
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuItem icon={<IconArchive />} onSelect={() => onPick?.("归档")}>
        归档
      </DropdownMenuItem>
      <DropdownMenuItem icon={<IconTrash />} shortcut="⌘⌫" destructive onSelect={() => onPick?.("删除会话")}>
        删除会话
      </DropdownMenuItem>
    </>
  )
}

const SORTS = ["最近更新", "最近创建", "名称"]

function ViewMenuItems() {
  const [sort, setSort] = useState(SORTS[0])
  const [showArchived, setShowArchived] = useState(false)
  const [showScheduled, setShowScheduled] = useState(true)
  return (
    <>
      <DropdownMenuLabel inset>排序</DropdownMenuLabel>
      <DropdownMenuRadioGroup value={sort} onValueChange={setSort}>
        {SORTS.map((value) => (
          <DropdownMenuRadioItem key={value} value={value}>
            {value}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator />
      <DropdownMenuLabel inset>显示</DropdownMenuLabel>
      <DropdownMenuCheckboxItem checked={showScheduled} onCheckedChange={setShowScheduled}>
        已安排的会话
      </DropdownMenuCheckboxItem>
      <DropdownMenuCheckboxItem checked={showArchived} onCheckedChange={setShowArchived} shortcut="⇧⌘A">
        已归档的会话
      </DropdownMenuCheckboxItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem inset>恢复默认</DropdownMenuItem>
    </>
  )
}

export const 规格: Story = {
  render: () => (
    <Page
      title="下拉菜单 DropdownMenu"
      lead="点按钮打开的一列操作。从按钮处长出来，菜单项 28px 高，hover 与键盘高亮瞬时变底色，选中后菜单淡出。"
    >
      <Section title="项类型" note="两个菜单固定打开，可以直接悬停、用方向键走、展开子菜单。左边是操作项，右边是勾选与单选。">
        <Stage className="min-h-[360px] items-start gap-[260px] pl-10">
          <DropdownMenu open modal={false}>
            <DropdownMenuTrigger asChild>
              <Button variant="secondary" size="sm" icon={<IconDots />}>
                会话操作
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <SessionMenuItems />
            </DropdownMenuContent>
          </DropdownMenu>
          <DropdownMenu open modal={false}>
            <DropdownMenuTrigger asChild>
              <Button variant="secondary" size="sm" icon={<IconSortDescending />}>
                排序与显示
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <ViewMenuItems />
            </DropdownMenuContent>
          </DropdownMenu>
        </Stage>
      </Section>

      <Section title="规格">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="容器" value="bg-popover · shadow-overlay · rounded-lg 12px · p-1">
            <span className="text-small text-muted-foreground">宽 180–320px，与触发元素相距 6px。</span>
          </SpecRow>
          <SpecRow name="最大高度" value="288px（10 行）">
            <span className="text-small text-muted-foreground">超出在菜单内部滚动；靠近窗口边缘时再收到可用高度。</span>
          </SpecRow>
          <SpecRow name="菜单项" value="h-control-sm 28px · rounded-md 8px · px-2 · 13px">
            <span className="text-small text-muted-foreground">圆角同心：12px 容器减 4px 内边距。图标 16px、次级色。</span>
          </SpecRow>
          <SpecRow name="高亮" value="bg-hover · 瞬时">
            <span className="text-small text-muted-foreground">悬停和方向键走到同一个 data-highlighted，不加过渡。</span>
          </SpecRow>
          <SpecRow name="危险项" value="text-destructive · 高亮 bg-destructive/10">
            <span className="text-small text-muted-foreground">放在最后一组，前面加分隔线。</span>
          </SpecRow>
          <SpecRow name="勾选、单选" value="对勾占图标位">
            <span className="text-small text-muted-foreground">未选中时留空，文字仍与带图标的项对齐。</span>
          </SpecRow>
          <SpecRow name="分组标签" value="text-caption 11px · 24px 高">
            <span className="text-small text-muted-foreground">三级文字色，不可选中。</span>
          </SpecRow>
          <SpecRow name="快捷键" value="text-small 12px · 三级文字色">
            <span className="text-small text-muted-foreground">右对齐，与文字至少隔 16px。</span>
          </SpecRow>
          <SpecRow name="分隔线" value="1px · border-subtle · 通栏">
            <span className="text-small text-muted-foreground">上下各 4px。</span>
          </SpecRow>
          <SpecRow name="子菜单" value="与父菜单隔 2px">
            <span className="text-small text-muted-foreground">第一项与触发项同一行；打开期间触发项保持高亮。</span>
          </SpecRow>
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>同一菜单里只要有一项带图标或勾选，其余项也留出图标位（inset），文字左缘对齐。</Rule>
          <Rule>危险项放在最后，用分隔线隔开；不可撤销的操作选中后再弹确认框。</Rule>
          <Rule>同一对象同时有右键菜单与「更多」菜单时，用同一份菜单内容，右键直接打开它。</Rule>
          <Rule>暂时不可用的项禁用并在文字里说明原因，不要直接藏掉，用户会以为功能没了。</Rule>
          <Rule kind="dont">子菜单不超过一层。</Rule>
          <Rule kind="dont">不要把表单、说明文字放进菜单，用弹出层。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

const STOCK_WORKSPACES = [
  "个人研究",
  "量化策略组",
  "季度复盘",
  "行业周报",
  "港股通观察",
  "新能源产业链",
  "半导体跟踪",
  "消费复苏",
  "红利低波",
  "可转债",
  "海外宏观",
  "医药创新",
  "AI 算力",
  "机器人",
]

function InteractionDemo() {
  const [picked, setPicked] = useState("—")
  const [workspace, setWorkspace] = useState(STOCK_WORKSPACES[0])
  return (
    <>
      <Section title="会话操作" note="点「更多」打开；方向键移动，回车选中，右方向键进子菜单，Esc 关闭。">
        <Stage className="justify-between">
          <div className="flex min-w-0 flex-col">
            <span className="text-control font-medium text-foreground">贵州茅台 2025 年报要点</span>
            <span className="text-small text-faint-foreground">上次选择：{picked}</span>
          </div>
          <DropdownMenu>
            <Tooltip content="更多操作">
              <DropdownMenuTrigger asChild>
                <IconButton label="更多操作" icon={<IconDots />} />
              </DropdownMenuTrigger>
            </Tooltip>
            <DropdownMenuContent align="end">
              <SessionMenuItems onPick={setPicked} />
            </DropdownMenuContent>
          </DropdownMenu>
        </Stage>
      </Section>

      <Section title="勾选与单选" note="勾选项点完菜单会关闭；连续调整多项时，可以在 onSelect 里 preventDefault 让菜单留着。">
        <Stage>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm" icon={<IconSortDescending />}>
                排序与显示
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <ViewMenuItems />
            </DropdownMenuContent>
          </DropdownMenu>
        </Stage>
      </Section>

      <Section title="长列表" note="14 个工作区，菜单停在 288px，内部滚动；方向键走到底部会自动滚动。">
        <Stage>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="sm" icon={<IconFolder />}>
                {workspace}
                <IconChevronDown className="text-faint-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuLabel inset>切换工作区</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={workspace} onValueChange={setWorkspace}>
                {STOCK_WORKSPACES.map((name) => (
                  <DropdownMenuRadioItem key={name} value={name}>
                    {name}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
              <DropdownMenuItem icon={<IconCopy />}>复制当前工作区</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </Stage>
      </Section>
    </>
  )
}

export const 交互: Story = {
  render: () => (
    <Page
      title="菜单的动效"
      lead="菜单从按钮处长出来：朝弹出方向位移 4px、从 96% 放大，同时淡入；关闭只淡出，不缩回去。顶部工具栏「动效 → 慢放 ×5」能看清过程。"
    >
      <InteractionDemo />
      <Section title="动效参数">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="进场" value="160ms · ease-enter">
            <span className="text-small text-muted-foreground">
              淡入 + 位移 4px（--enter-offset）+ 从 96% 放大（--enter-scale），原点在触发元素一侧。
            </span>
          </SpecRow>
          <SpecRow name="退场" value="100ms · ease-exit">
            <span className="text-small text-muted-foreground">只淡出，比进场短一档。</span>
          </SpecRow>
          <SpecRow name="子菜单" value="同上">
            <span className="text-small text-muted-foreground">朝右长出；指针斜着移向子菜单时不会误关（Radix 的指针安全区）。</span>
          </SpecRow>
          <SpecRow name="高亮" value="0ms">
            <span className="text-small text-muted-foreground">悬停与键盘高亮都瞬时。</span>
          </SpecRow>
          <SpecRow name="减少动态效果" value="位移、缩放归零">
            <span className="text-small text-muted-foreground">只剩淡入淡出。</span>
          </SpecRow>
        </div>
      </Section>
    </Page>
  ),
}
