import { createContext, useContext } from 'react'

/**
 * 弹层（Tooltip、菜单、对话框等）挂到哪个元素上。主窗口里不提供，Radix 照旧挂到 `document.body`；
 * 辅助小窗（AuxWindow）提供小窗自己的根元素：小窗的界面由主窗口的 React 画进另一个文档，
 * 不这样做的话，在小窗里弹出的提示会出现在主窗口里。
 */
export const PortalContainerContext = createContext<HTMLElement | undefined>(undefined)
export const usePortalContainer = () => useContext(PortalContainerContext)
