import { createContext, useContext, type ReactNode } from "react"

/** 组件自带的文字：关闭按钮的读屏名称、确认框的默认按钮、Toast 区域的名称、下拉选择的占位、数字输入框步进键的读屏名称。 */
export interface ComponentText {
  close: string
  cancel: string
  confirm: string
  notifications: string
  select: string
  increment: string
  decrement: string
}

/** 不提供时的默认值（简体中文，与 Storybook 一致）。应用按当前语言填入自己的文案。 */
const DEFAULT_TEXT: ComponentText = {
  close: "关闭",
  cancel: "取消",
  confirm: "确认",
  notifications: "通知",
  select: "请选择",
  increment: "增加",
  decrement: "减少",
}

const ComponentTextContext = createContext<ComponentText>(DEFAULT_TEXT)

export function ComponentTextProvider({ text, children }: { text: ComponentText; children: ReactNode }) {
  return <ComponentTextContext.Provider value={text}>{children}</ComponentTextContext.Provider>
}

export const useComponentText = () => useContext(ComponentTextContext)
