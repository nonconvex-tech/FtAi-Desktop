/** 浏览器里的页面接口：产物以 `<script>` 加载，执行完即移除标签，替换多少轮页面上都只留着当前的样式。 */
import type { Page } from './entries.ts'

export function browserPage(document: Document): Page {
  return {
    loadScript: url => new Promise((resolve, reject) => {
      const script = document.createElement('script')
      script.src = url
      script.onload = () => {
        script.remove()
        resolve()
      }
      script.onerror = () => {
        script.remove()
        reject(new Error(`cannot load ${url}`))
      }
      document.head.append(script)
    }),
    removeStyles(id) {
      for (const style of document.querySelectorAll(`style[data-plugin="${CSS.escape(id)}"]`)) style.remove()
    },
  }
}
