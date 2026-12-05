import { createContext, useContext, type ReactNode } from "react"

/**
 * 弹层（Tooltip、菜单、对话框、Toast 等）挂到哪个元素上。不提供时 Radix 照旧挂到 `document.body`。
 * 用途是把界面画进另一个文档的场景（应用的辅助小窗由主窗口的 React 渲染）：不指定挂载点的话，
 * 在小窗里弹出的提示会出现在主窗口里。
 */
const PortalContainerContext = createContext<HTMLElement | undefined>(undefined)

export function PortalContainerProvider({ container, children }: { container: HTMLElement | undefined; children: ReactNode }) {
  return <PortalContainerContext.Provider value={container}>{children}</PortalContainerContext.Provider>
}

export const usePortalContainer = () => useContext(PortalContainerContext)
