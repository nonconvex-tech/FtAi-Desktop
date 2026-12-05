import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconCircleCheck, IconKey } from "@tabler/icons-react"
import { useRef, useState, type ReactNode } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { Button } from "@ftai/design-system"
import { Field } from "./Field"
import { Input, Textarea } from "./Input"

const meta = { title: "组件/表单字段 Field" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

/** 「可选」标记：必填是常态，只标出例外 */
function Optional({ children }: { children: ReactNode }) {
  return (
    <>
      {children}
      <span className="ml-1.5 font-normal text-faint-foreground">可选</span>
    </>
  )
}

export const 规格: Story = {
  render: () => (
    <Page
      title="表单字段 Field"
      lead="标签、控件、提示三段，上下间距 6px。Field 生成控件 id，把 label 的 htmlFor、控件的 aria-describedby 与 aria-invalid 连到里面的 Input 或 Textarea 上，调用方不用自己拼 id。"
    >
      <Section title="结构" note="有错误时，错误文字替换提示文字，控件描边同步变红；错误文字以 160ms 淡入出现。">
        <div className="grid grid-cols-[minmax(0,320px)_minmax(0,1fr)] items-start gap-8 rounded-lg border border-border bg-background p-6">
          <div className="flex flex-col gap-6">
            <Field label="工作区名称" hint="显示在侧栏顶部，最多 32 个字">
              <Input defaultValue="量化研究组" />
            </Field>
            <Field label="工作区名称" error="名称不能包含 /">
              <Input defaultValue="研究组/2026" />
            </Field>
          </div>
          <div className="rounded-lg border border-border-subtle px-4">
            <SpecRow name="标签" value="13px · 500 · foreground" />
            <SpecRow name="间距" value="6px" />
            <SpecRow name="提示" value="12px · muted-foreground" />
            <SpecRow name="错误" value="12px · destructive · 淡入 160ms" />
          </div>
        </div>
      </Section>

      <Section title="组合">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="带前缀">
            <Field label="API Key" hint="以 sk- 开头，只保存在本机" className="w-80">
              <Input prefix={<IconKey />} placeholder="sk-…" spellCheck={false} />
            </Field>
          </SpecRow>
          <SpecRow name="可选字段" value="只标例外">
            <Field label={<Optional>描述</Optional>} className="w-80">
              <Textarea autoGrow rows={2} placeholder="这个工作区用来做什么" />
            </Field>
          </SpecRow>
          <SpecRow name="禁用">
            <Field label="所属团队" hint="个人空间不能更改团队" className="w-80">
              <Input defaultValue="个人空间" disabled />
            </Field>
          </SpecRow>
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>提示写格式与限制（「最多 32 个字」「以 sk- 开头」），不写「请输入名称」这类重复标签的话。</Rule>
          <Rule>错误文字说清怎么改：「名称不能包含 /」，不写「输入有误」。</Rule>
          <Rule>错误在提交时一次给全；之后用户改哪一项，就当场清掉那一项的错误。</Rule>
          <Rule kind="dont">不要用占位符代替标签，也不要把错误写进占位符。</Rule>
          <Rule kind="dont">不要在用户还在输入时就报错，除非格式错误已经确定（如超出字数）。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

type FieldKey = "name" | "apiKey"
type Values = Record<FieldKey | "description", string>
const EMPTY: Values = { name: "", apiKey: "", description: "" }

function validate(values: Values): Partial<Record<FieldKey, string>> {
  const name = values.name.trim()
  const apiKey = values.apiKey.trim()
  return {
    name: !name ? "填写工作区名称" : name.includes("/") ? "名称不能包含 /" : undefined,
    apiKey: !apiKey ? "填写 API Key" : !apiKey.startsWith("sk-") ? "API Key 以 sk- 开头" : undefined,
  }
}

function CreateWorkspaceForm() {
  const [values, setValues] = useState<Values>(EMPTY)
  const [errors, setErrors] = useState<Partial<Record<FieldKey, string>>>({})
  const [shake, setShake] = useState<Record<FieldKey, number>>({ name: 0, apiKey: 0 })
  const [saving, setSaving] = useState(false)
  const [created, setCreated] = useState<string | null>(null)
  const refs = { name: useRef<HTMLInputElement>(null), apiKey: useRef<HTMLInputElement>(null) }

  const change = (key: keyof Values, value: string) => {
    setValues((v) => ({ ...v, [key]: value }))
    setCreated(null)
    // 改哪一项就清哪一项的错误，其余错误留着
    if (key !== "description") setErrors((e) => ({ ...e, [key]: undefined }))
  }

  const submit = () => {
    const next = validate(values)
    const failed = (Object.keys(next) as FieldKey[]).filter((key) => next[key])
    setErrors(next)
    if (failed.length > 0) {
      setShake((s) => ({ ...s, ...Object.fromEntries(failed.map((key) => [key, s[key] + 1])) }))
      refs[failed[0]].current?.focus()
      return
    }
    setSaving(true)
    window.setTimeout(() => {
      setSaving(false)
      setCreated(values.name.trim())
      setValues(EMPTY)
    }, 900)
  }

  return (
    <form
      noValidate
      className="flex w-[360px] flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <Field label="工作区名称" hint="显示在侧栏顶部，最多 32 个字" error={errors.name}>
        <Input
          ref={refs.name}
          maxLength={32}
          placeholder="量化研究组"
          value={values.name}
          shakeKey={shake.name}
          onChange={(event) => change("name", event.target.value)}
        />
      </Field>
      <Field label="API Key" hint="以 sk- 开头，只保存在本机" error={errors.apiKey}>
        <Input
          ref={refs.apiKey}
          prefix={<IconKey />}
          placeholder="sk-…"
          spellCheck={false}
          autoComplete="off"
          value={values.apiKey}
          shakeKey={shake.apiKey}
          onChange={(event) => change("apiKey", event.target.value)}
        />
      </Field>
      <Field label={<Optional>描述</Optional>}>
        <Textarea
          autoGrow
          rows={2}
          maxRows={5}
          placeholder="这个工作区用来做什么"
          value={values.description}
          onChange={(event) => change("description", event.target.value)}
        />
      </Field>
      <div className="flex items-center gap-3 pt-1">
        <Button type="submit" variant="primary" loading={saving}>
          创建工作区
        </Button>
        {created && (
          <span className="inline-flex items-center gap-1 text-small text-success animate-appear">
            <IconCircleCheck className="size-4" />
            已创建「{created}」
          </span>
        )}
      </div>
    </form>
  )
}

export const 交互: Story = {
  render: () => (
    <Page
      title="交互"
      lead="空着点「创建工作区」：必填项抖一下并显示错误，焦点落到第一个出错的字段。改动某一项，它的错误当场消失。名称里带 /、Key 不以 sk- 开头也会报错。"
    >
      <Section
        title="创建工作区"
        note="错误文字淡入 160ms（ease-enter）；输入框抖动 320ms（ease-move，4px → 2px）。工具栏「动效 → 慢放 ×5」能看清淡入，抖动时长固定不随慢放。"
      >
        <Stage className="justify-center py-10">
          <CreateWorkspaceForm />
        </Stage>
      </Section>

      <Section title="动效参数">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="错误文字出现" value="160ms · ease-enter">
            <span className="text-small text-muted-foreground">只动透明度，不下滑；换一句错误会重新淡入</span>
          </SpecRow>
          <SpecRow name="错误文字消失" value="0ms">
            <span className="text-small text-muted-foreground">改动即清，不留淡出</span>
          </SpecRow>
          <SpecRow name="控件抖动" value="320ms · ease-move">
            <span className="text-small text-muted-foreground">只抖提交时出错的那几项</span>
          </SpecRow>
        </div>
      </Section>
    </Page>
  ),
}
