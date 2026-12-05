import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { Board } from "../src/board/Board"
import "../src/styles/index.css"

/*
 * 主题：宿主页面在根元素上写 data-theme="dark" / "light"，没写时跟随系统。
 * 设计系统用 .dark 类切主题，这里把两种来源统一换算成 .dark。
 */
const root = document.documentElement
const media = window.matchMedia("(prefers-color-scheme: dark)")
const syncTheme = () => {
  const theme = root.getAttribute("data-theme")
  root.classList.toggle("dark", theme === "dark" || (theme !== "light" && media.matches))
}
syncTheme()
media.addEventListener("change", syncTheme)
new MutationObserver(syncTheme).observe(root, { attributes: true, attributeFilter: ["data-theme"] })

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Board />
  </StrictMode>,
)
