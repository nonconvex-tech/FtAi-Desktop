import type { Meta, StoryObj } from "@storybook/react-vite"
import { useId, useState } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { Button } from "./Button"
import { Checkbox } from "./Checkbox"

const meta = {
  title: "组件/复选框 Checkbox",
  component: Checkbox,
  args: { children: "记住登录状态", disabled: false, indeterminate: false, invalid: false },
} satisfies Meta<typeof Checkbox>

export default meta
type Story = StoryObj<typeof meta>

/** 调参台：右侧面板改禁用、部分选中、错误。 */
export const 调参台: Story = {
  parameters: { layout: "centered" },
}

export const 规格: Story = {
  render: () => (
    <Page
      title="复选框 Checkbox"
      lead="16px 方框、4px 圆角。勾选后底色换成 primary，对勾沿路径画出；按下时方框缩到 92%。语义由原生 checkbox 承载：空格切换、读屏、表单提交都照原生。"
    >
      <Section title="状态" note="hover 时未选的描边加深、已选的底色加深，瞬时切换。点文字与点方框效果相同。">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="未选" value="border-input · card">
            <Checkbox>接收价格提醒</Checkbox>
          </SpecRow>
          <SpecRow name="已选" value="primary">
            <Checkbox defaultChecked>接收价格提醒</Checkbox>
          </SpecRow>
          <SpecRow name="部分选中" value="indeterminate">
            <Checkbox indeterminate>全部数据源</Checkbox>
            <span className="text-small text-faint-foreground">下级选了一部分；读屏读作「部分选中」</span>
          </SpecRow>
          <SpecRow name="禁用" value="opacity 40%">
            <Checkbox disabled>同步到团队空间</Checkbox>
            <Checkbox disabled defaultChecked>
              本地加密存储
            </Checkbox>
          </SpecRow>
          <SpecRow name="错误" value="border-destructive">
            <Checkbox invalid>我已阅读并同意《数据使用说明》</Checkbox>
          </SpecRow>
          <SpecRow name="无文字" value="aria-label 必填">
            <Checkbox aria-label="选择「沪深 300 ETF」" />
            <Checkbox aria-label="选择「黄金 ETF」" defaultChecked />
            <span className="text-small text-faint-foreground">表格行首的选择框</span>
          </SpecRow>
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>多个互不影响的选项，或要点「保存」才生效的单个选项，用复选框；当场生效的设置用开关。</Rule>
          <Rule>标签写成肯定句：「接收价格提醒」，不写「不接收价格提醒」。</Rule>
          <Rule>列表的全选框在只选了一部分时显示部分选中，点击后全选。</Rule>
          <Rule kind="dont">不要只靠红色描边说明错误，旁边要有一句文字说明原因。</Rule>
          <Rule kind="dont">不要给勾选加弹跳放大；落定感由对勾的描画给出。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

const SOURCES = ["行情快照", "上市公司公告", "研报摘要", "资金流向"]

function SelectAllDemo() {
  const [selected, setSelected] = useState<string[]>(["行情快照", "研报摘要"])
  const all = selected.length === SOURCES.length
  const some = selected.length > 0 && !all
  return (
    <div className="flex w-72 flex-col gap-3">
      <Checkbox
        checked={all}
        indeterminate={some}
        onChange={() => setSelected(all ? [] : SOURCES)}
        className="font-medium"
      >
        全部数据源
      </Checkbox>
      <div className="flex flex-col gap-2.5 border-l border-border-subtle pl-6">
        {SOURCES.map((source) => (
          <Checkbox
            key={source}
            checked={selected.includes(source)}
            onChange={(event) =>
              setSelected((list) => (event.target.checked ? [...list, source] : list.filter((s) => s !== source)))
            }
          >
            {source}
          </Checkbox>
        ))}
      </div>
    </div>
  )
}

function ConsentDemo() {
  const [agreed, setAgreed] = useState(false)
  const [invalid, setInvalid] = useState(false)
  const [done, setDone] = useState(false)
  const errorId = useId()
  return (
    <div className="flex flex-col gap-3">
      <Checkbox
        checked={agreed}
        invalid={invalid}
        aria-describedby={invalid ? errorId : undefined}
        onChange={(event) => {
          setAgreed(event.target.checked)
          setInvalid(false)
          setDone(false)
        }}
      >
        我已阅读并同意《数据使用说明》
      </Checkbox>
      {invalid && (
        <p id={errorId} className="text-small text-destructive animate-appear">
          勾选后才能继续
        </p>
      )}
      <div className="flex items-center gap-3">
        <Button
          variant="primary"
          onClick={() => {
            setInvalid(!agreed)
            setDone(agreed)
          }}
        >
          继续
        </Button>
        {done && <span className="text-small text-success">已开通</span>}
      </div>
    </div>
  )
}

export const 交互: Story = {
  render: () => (
    <Page
      title="交互"
      lead="勾选时对勾沿路径画出，取消时快速淡出。按住方框或文字不放，看方框缩小；松开弹回。工具栏「动效 → 慢放 ×5」能看清描画与回弹。"
    >
      <Section
        title="全选与部分选中"
        note="点下面几项看全选框在未选、部分选中、全选之间切换；从部分选中点全选框会直接全选。"
      >
        <Stage className="justify-center py-10">
          <SelectAllDemo />
        </Stage>
      </Section>

      <Section title="必须勾选" note="不勾就点「继续」：方框描边变红，下方淡入一句原因。勾上后错误立即消失。">
        <Stage className="justify-center py-10">
          <ConsentDemo />
        </Stage>
      </Section>

      <Section title="动效参数">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="勾选：对勾描画" value="160ms · ease-enter">
            <span className="text-small text-muted-foreground">stroke-dashoffset 1 → 0，同时淡入；底色瞬时换成 primary</span>
          </SpecRow>
          <SpecRow name="取消：对勾淡出" value="100ms · ease-exit">
            <span className="text-small text-muted-foreground">淡出后描线复位，不倒着擦掉</span>
          </SpecRow>
          <SpecRow name="按下" value="60ms · ease-exit">
            <span className="text-small text-muted-foreground">缩到 --press-scale-icon（92%），减少动态效果时不缩</span>
          </SpecRow>
          <SpecRow name="松开回弹" value="160ms · ease-spring">
            <span className="text-small text-muted-foreground">约 4% 过冲</span>
          </SpecRow>
          <SpecRow name="hover" value="0ms">
            <span className="text-small text-muted-foreground">描边或底色瞬时加深</span>
          </SpecRow>
        </div>
      </Section>
    </Page>
  ),
}
