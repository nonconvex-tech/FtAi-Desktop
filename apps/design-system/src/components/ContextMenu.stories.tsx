import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconArchive, IconDots, IconFolder, IconFolderSymlink, IconLink, IconMessage, IconPencil, IconPin, IconTrash } from "@tabler/icons-react"
import { useState } from "react"
import { Page, Rule, Rules, Section, SpecRow } from "../docs/kit"
import { IconButton } from "@ftai/design-system"
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "./ContextMenu"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./DropdownMenu"

const meta = {
  title: "组件/右键菜单 ContextMenu",
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

const WORKSPACES = ["个人研究", "量化策略组", "季度复盘", "行业周报"]

export const 规格: Story = {
  render: () => <SpecPage />,
}

function SpecPage() {
  const [density, setDensity] = useState("标准")
  const [showTime, setShowTime] = useState(true)
  return (
    <Page
      title="右键菜单 ContextMenu"
      lead="在指针处直接出现，不播进场动画。外观与下拉菜单完全相同，两者共用同一套类。"
    >
      <Section title="项类型" note="在下面的区域里右键。菜单在指针处出现，靠近窗口边缘时自动翻到另一侧。">
        <ContextMenu>
          <ContextMenuTrigger className="grid h-[240px] select-none place-items-center rounded-lg border border-dashed border-border-strong bg-surface text-control text-muted-foreground data-[state=open]:bg-hover">
            在这里右键
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem icon={<IconPencil />} shortcut="⌘R">
              重命名
            </ContextMenuItem>
            <ContextMenuItem icon={<IconPin />}>置顶</ContextMenuItem>
            <ContextMenuSub>
              <ContextMenuSubTrigger icon={<IconFolderSymlink />}>移动到工作区</ContextMenuSubTrigger>
              <ContextMenuSubContent>
                {WORKSPACES.map((name) => (
                  <ContextMenuItem key={name} icon={<IconFolder />}>
                    {name}
                  </ContextMenuItem>
                ))}
              </ContextMenuSubContent>
            </ContextMenuSub>
            <ContextMenuSeparator />
            <ContextMenuLabel inset>列表密度</ContextMenuLabel>
            <ContextMenuRadioGroup value={density} onValueChange={setDensity}>
              <ContextMenuRadioItem value="紧凑">紧凑</ContextMenuRadioItem>
              <ContextMenuRadioItem value="标准">标准</ContextMenuRadioItem>
            </ContextMenuRadioGroup>
            <ContextMenuCheckboxItem checked={showTime} onCheckedChange={setShowTime}>
              显示更新时间
            </ContextMenuCheckboxItem>
            <ContextMenuSeparator />
            <ContextMenuItem icon={<IconTrash />} shortcut="⌘⌫" destructive>
              删除会话
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      </Section>

      <Section title="与下拉菜单的差别" note="只有动效不同，尺寸、颜色、项类型、子菜单偏移都一样，规格见「下拉菜单」。">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="进场" value="0ms · 无动画">
            <span className="text-small text-muted-foreground">
              右键是高频操作，菜单要「已经在那里」。对齐 macOS：右键菜单不放大、不位移、不淡入。
            </span>
          </SpecRow>
          <SpecRow name="退场" value="100ms · ease-exit · 淡出">
            <span className="text-small text-muted-foreground">与下拉菜单相同；macOS 的菜单关闭时同样会淡出。</span>
          </SpecRow>
          <SpecRow name="定位" value="指针处 · 右下方展开">
            <span className="text-small text-muted-foreground">放不下时翻到左侧或上方，离窗口边缘至少 8px。</span>
          </SpecRow>
          <SpecRow name="触发区" value="data-state=open">
            <span className="text-small text-muted-foreground">菜单打开期间给被右键的行一个选中底色，说明菜单作用在哪一行。</span>
          </SpecRow>
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>右键菜单只是快捷方式。同样的操作必须还有看得见的入口（行尾的「更多」按钮、菜单栏）。</Rule>
          <Rule>与同一对象「更多」菜单的项和顺序保持一致，用户不用记两套。</Rule>
          <Rule kind="dont">不要给右键菜单单独加进场动画，也不要把它做成只有右键才能找到的功能。</Rule>
        </Rules>
      </Section>
    </Page>
  )
}

const SESSIONS = ["贵州茅台 2025 年报要点", "宁德时代产能跟踪", "美联储议息前瞻", "港股通南向资金周报", "半导体设备国产化清单"]

function SessionContextItems({ name, onPick }: { name: string; onPick: (text: string) => void }) {
  return (
    <>
      <ContextMenuItem icon={<IconPencil />} shortcut="⌘R" onSelect={() => onPick(`重命名「${name}」`)}>
        重命名
      </ContextMenuItem>
      <ContextMenuItem icon={<IconPin />} onSelect={() => onPick(`置顶「${name}」`)}>
        置顶
      </ContextMenuItem>
      <ContextMenuItem icon={<IconLink />} onSelect={() => onPick(`复制「${name}」的链接`)}>
        复制链接
      </ContextMenuItem>
      <ContextMenuSub>
        <ContextMenuSubTrigger icon={<IconFolderSymlink />}>移动到工作区</ContextMenuSubTrigger>
        <ContextMenuSubContent>
          {WORKSPACES.map((workspace) => (
            <ContextMenuItem key={workspace} icon={<IconFolder />} onSelect={() => onPick(`把「${name}」移到「${workspace}」`)}>
              {workspace}
            </ContextMenuItem>
          ))}
        </ContextMenuSubContent>
      </ContextMenuSub>
      <ContextMenuSeparator />
      <ContextMenuItem icon={<IconArchive />} onSelect={() => onPick(`归档「${name}」`)}>
        归档
      </ContextMenuItem>
      <ContextMenuItem icon={<IconTrash />} shortcut="⌘⌫" destructive onSelect={() => onPick(`删除「${name}」`)}>
        删除会话
      </ContextMenuItem>
    </>
  )
}

function SessionDropdownItems({ name, onPick }: { name: string; onPick: (text: string) => void }) {
  return (
    <>
      <DropdownMenuItem icon={<IconPencil />} shortcut="⌘R" onSelect={() => onPick(`重命名「${name}」`)}>
        重命名
      </DropdownMenuItem>
      <DropdownMenuItem icon={<IconPin />} onSelect={() => onPick(`置顶「${name}」`)}>
        置顶
      </DropdownMenuItem>
      <DropdownMenuItem icon={<IconLink />} onSelect={() => onPick(`复制「${name}」的链接`)}>
        复制链接
      </DropdownMenuItem>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger icon={<IconFolderSymlink />}>移动到工作区</DropdownMenuSubTrigger>
        <DropdownMenuSubContent>
          {WORKSPACES.map((workspace) => (
            <DropdownMenuItem key={workspace} icon={<IconFolder />} onSelect={() => onPick(`把「${name}」移到「${workspace}」`)}>
              {workspace}
            </DropdownMenuItem>
          ))}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSeparator />
      <DropdownMenuItem icon={<IconArchive />} onSelect={() => onPick(`归档「${name}」`)}>
        归档
      </DropdownMenuItem>
      <DropdownMenuItem icon={<IconTrash />} shortcut="⌘⌫" destructive onSelect={() => onPick(`删除「${name}」`)}>
        删除会话
      </DropdownMenuItem>
    </>
  )
}

function SessionList() {
  const [picked, setPicked] = useState("—")
  return (
    <Section
      title="会话列表"
      note="右键任意一行：菜单立即出现。再点行尾的「更多」：同一组操作，下拉菜单有 160ms 的进场。连续右键不同的行，感受两者的差别。"
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-col rounded-lg border border-border bg-surface p-1">
          {SESSIONS.map((name) => (
            <ContextMenu key={name}>
              <ContextMenuTrigger className="group flex h-control-lg select-none items-center gap-2 rounded-md pr-1 pl-2.5 text-control text-foreground hover:bg-hover data-[state=open]:bg-selected">
                <IconMessage className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{name}</span>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton label="更多操作" size="sm" icon={<IconDots />} />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <SessionDropdownItems name={name} onPick={setPicked} />
                  </DropdownMenuContent>
                </DropdownMenu>
              </ContextMenuTrigger>
              <ContextMenuContent>
                <SessionContextItems name={name} onPick={setPicked} />
              </ContextMenuContent>
            </ContextMenu>
          ))}
        </div>
        <span className="text-small text-faint-foreground">上次选择：{picked}</span>
      </div>
    </Section>
  )
}

export const 交互: Story = {
  render: () => (
    <Page
      title="右键菜单的动效"
      lead="右键菜单不做进场动画，关闭时淡出 100ms。打开顶部工具栏「动效 → 慢放 ×5」后对比：下拉菜单的进场变慢了，右键菜单仍然是瞬间出现。"
    >
      <SessionList />
      <Section title="动效参数">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="进场" value="0ms">
            <span className="text-small text-muted-foreground">无动画，指针处直接出现。</span>
          </SpecRow>
          <SpecRow name="退场" value="100ms · ease-exit">
            <span className="text-small text-muted-foreground">只淡出，与下拉菜单相同。</span>
          </SpecRow>
          <SpecRow name="子菜单" value="进场 0ms · 退场 100ms 淡出">
            <span className="text-small text-muted-foreground">与右键菜单本身一致。</span>
          </SpecRow>
          <SpecRow name="高亮" value="0ms">
            <span className="text-small text-muted-foreground">悬停与键盘高亮都瞬时。</span>
          </SpecRow>
        </div>
      </Section>
    </Page>
  ),
}
