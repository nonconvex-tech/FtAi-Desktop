import {
  IconBell,
  IconChartLine,
  IconCopy,
  IconDots,
  IconFolder,
  IconInbox,
  IconKey,
  IconMessageCircle,
  IconQuote,
  IconPencil,
  IconPinned,
  IconSearch,
  IconTarget,
  IconTrash,
} from "@tabler/icons-react"
import { useState, type ReactNode } from "react"
import { Badge, Chip, CountBadge, Button, IconButton, InfoHint, NumberField, Checkbox, EmptyState, SegmentedControl, Skeleton, SkeletonText, Tabs, TabsContent, TabsList, TabsTrigger, cn, Card, Field, Input, Kbd, ListRow, Progress, Switch, ConfirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, Tooltip, TooltipProvider } from "@ftai/design-system"
import type { ShowToast } from "../docs/toast-demo"
import { ToastTile } from "./ToastTile"

/** 组件墙的一格：标题 + 可操作的组件。格子本身是内容区卡片，只用描边。 */
function Tile({ title, children, className }: { title: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-4 rounded-lg border border-border bg-background p-5", className)}>
      <h3 className="text-caption font-medium text-faint-foreground">{title}</h3>
      <div className="flex min-w-0 flex-1 flex-col justify-center gap-3">{children}</div>
    </div>
  )
}

const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms))

export function ComponentWall({ toast }: { toast: ShowToast }) {
  const [period, setPeriod] = useState<"day" | "week" | "month">("week")
  const [autoUpdate, setAutoUpdate] = useState(true)
  const [selected, setSelected] = useState("持仓周报")
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [name, setName] = useState("")
  const [shakeKey, setShakeKey] = useState(0)
  const [touched, setTouched] = useState(false)
  const [keepLimit, setKeepLimit] = useState(20)
  const [chips, setChips] = useState(["goal", "quote"])

  return (
    <TooltipProvider>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Tile title="按钮">
          <div className="flex flex-wrap gap-2">
            <Button variant="primary">保存</Button>
            <Button variant="secondary">取消</Button>
            <Button variant="outline">导出</Button>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <Tooltip content="复制" shortcut="mod+c">
              <IconButton label="复制" icon={<IconCopy />} />
            </Tooltip>
            <Tooltip content="置顶">
              <IconButton label="置顶" icon={<IconPinned />} />
            </Tooltip>
            <Button variant="destructive-ghost" size="sm" icon={<IconTrash />} onClick={() => setConfirmOpen(true)}>
              删除对话
            </Button>
          </div>
        </Tile>

        <Tile title="表单">
          <Field label="工作区名称" error={touched && !name.trim() ? "请填写名称" : undefined}>
            <Input
              value={name}
              placeholder="研究笔记"
              invalid={touched && !name.trim()}
              shakeKey={shakeKey}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return
                setTouched(true)
                if (!name.trim()) setShakeKey((k) => k + 1)
              }}
            />
          </Field>
          <Input size="sm" prefix={<IconSearch />} placeholder="搜索对话" />
          <div className="flex items-center justify-between gap-3 text-small text-foreground">
            <span className="inline-flex items-center gap-1">
              保留数量
              <InfoHint label="保留数量说明" content="超过这个数量时，最久没用过的会被自动清理。" />
            </span>
            <NumberField size="sm" value={keepLimit} onValueChange={setKeepLimit} min={1} max={500} className="w-24" aria-label="保留数量" />
          </div>
        </Tile>

        <Tile title="选择">
          <SegmentedControl
            size="sm"
            value={period}
            onValueChange={setPeriod}
            options={[
              { value: "day", label: "按日" },
              { value: "week", label: "按周" },
              { value: "month", label: "按月" },
            ]}
          />
          <Switch checked={autoUpdate} onChange={(e) => setAutoUpdate(e.target.checked)}>
            自动更新
          </Switch>
          <Checkbox defaultChecked>包含已归档对话</Checkbox>
        </Tile>

        <Tile title="标签页">
          <Tabs defaultValue="overview">
            <TabsList>
              <TabsTrigger value="overview">概览</TabsTrigger>
              <TabsTrigger value="positions">持仓</TabsTrigger>
              <TabsTrigger value="trades">成交</TabsTrigger>
            </TabsList>
            <TabsContent value="overview" className="pt-3 text-small text-muted-foreground">
              组合上周上涨 0.86%。
            </TabsContent>
            <TabsContent value="positions" className="pt-3 text-small text-muted-foreground">
              12 只持仓，3 只停牌。
            </TabsContent>
            <TabsContent value="trades" className="pt-3 text-small text-muted-foreground">
              本周 4 笔成交。
            </TabsContent>
          </Tabs>
        </Tile>

        <Tile title="列表行">
          <nav className="-mx-2 flex flex-col gap-0.5" aria-label="对话">
            {[
              ["持仓周报", <IconChartLine key="i" />, "14:20"],
              ["可转债条款对比", <IconMessageCircle key="i" />, "昨天"],
              ["研究笔记", <IconFolder key="i" />, "周一"],
            ].map(([t, icon, time]) => (
              <ListRow
                key={t as string}
                icon={icon}
                selected={selected === t}
                onClick={() => setSelected(t as string)}
                trailing={<span className="num text-caption text-faint-foreground">{time}</span>}
                actions={<IconButton size="xs" label="更多" icon={<IconDots />} />}
              >
                {t}
              </ListRow>
            ))}
          </nav>
        </Tile>

        <Tile title="菜单">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="secondary" icon={<IconDots />} className="self-start">
                更多操作
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem icon={<IconPencil />} shortcut="mod+r">
                重命名
              </DropdownMenuItem>
              <DropdownMenuItem icon={<IconPinned />}>置顶</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem icon={<IconTrash />} destructive onSelect={() => setConfirmOpen(true)}>
                删除
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <p className="text-small text-muted-foreground">从触发点长出，160ms；右键菜单不做进场动画。</p>
        </Tile>

        <Tile title="徽标、芯片与快捷键">
          <div className="flex flex-wrap gap-1.5">
            <Badge tone="success" dot="pulse">
              运行中
            </Badge>
            <Badge tone="warning">即将过期</Badge>
            <Badge tone="danger">同步失败</Badge>
            <Badge tone="primary">新</Badge>
            <CountBadge count={128} tone="neutral" />
          </div>
          <div className="flex min-h-control-sm flex-wrap gap-1.5">
            {chips.includes("goal") && (
              <Chip icon={<IconTarget />} onRemove={() => setChips((list) => list.filter((id) => id !== "goal"))} removeLabel="移除目标">
                目标
              </Chip>
            )}
            {chips.includes("quote") && (
              <Chip icon={<IconQuote />} className="max-w-40" onRemove={() => setChips((list) => list.filter((id) => id !== "quote"))} removeLabel="移除引用">
                「断线后按指数退避重连」
              </Chip>
            )}
            {!chips.length && (
              <Button variant="link" size="xs" onClick={() => setChips(["goal", "quote"])}>
                恢复芯片
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2 text-small text-muted-foreground">
            新建对话 <Kbd keys={["mod", "n"]} />
            搜索 <Kbd keys={["mod", "k"]} />
          </div>
        </Tile>

        <Tile title="轻提示">
          <ToastTile toast={toast} />
        </Tile>

        <Tile title="进度与骨架">
          <Progress value={64} aria-label="同步进度" />
          <Progress aria-label="正在连接" />
          <div className="flex gap-3">
            <Skeleton className="size-9 shrink-0 rounded-full" />
            <SkeletonText lines={2} className="flex-1 pt-1" />
          </div>
        </Tile>

        <Tile title="卡片">
          <Card variant="interactive" className="items-start text-left">
            <span className="flex items-center gap-2 text-control font-medium">
              <IconKey size={16} aria-hidden className="text-muted-foreground" />
              连接数据源
            </span>
            <span className="text-small text-muted-foreground">接入行情与研报，对话里直接引用。</span>
          </Card>
        </Tile>

        <Tile title="空状态" className="sm:col-span-2">
          <EmptyState
            size="compact"
            icon={<IconInbox />}
            title="还没有已安排的任务"
            description="让 FtAi 每天收盘后整理自选股的异动。"
            action={
              <Button size="sm" variant="secondary" icon={<IconBell />}>
                新建定时任务
              </Button>
            }
          />
        </Tile>
      </div>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="删除这个对话？"
        description="对话与其中的产物会一起删除，无法恢复。"
        confirmLabel="删除"
        destructive
        onConfirm={() => wait(1200)}
      />
    </TooltipProvider>
  )
}
