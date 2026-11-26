/**
 * 辅助小窗的文档同步。小窗是主窗口打开的同源 about:blank 子窗口，界面由主窗口的 React 以 portal 画进去，
 * 样式与主题却按文档生效：主窗口 `<head>` 里的样式表（应用与插件注入的 `<style>`）和 `<html>` 上的主题、语言标记，
 * 小窗都要有一份，并跟着主窗口变（插件开关与热替换会增删样式，切深浅色、切语言会改 `<html>`）。
 */

const MIRROR_ATTRIBUTE = 'data-aux-mirror'

const isStyleNode = (node: Node): boolean =>
  node instanceof Element && (node.localName === 'style' || (node.localName === 'link' && (node as HTMLLinkElement).rel === 'stylesheet'))

/** 把 from 上的全部属性照搬到 to：多出来的删掉，其余覆盖。 */
function copyAttributes(from: Element, to: Element): void {
  for (const { name } of [...to.attributes]) if (!from.hasAttribute(name)) to.removeAttribute(name)
  for (const { name, value } of from.attributes) to.setAttribute(name, value)
}

/**
 * 让 target 文档持续跟随 source 的样式表、`<html>` 的属性与 `<body>` 的 class。
 * `<body>` 只同步 class：Radix 在主窗口开模态框时会给 body 加 `pointer-events: none` 等内联样式，照搬会让小窗点不动。
 * @returns 停止同步。
 */
export function mirrorDocument(source: Document, target: Document): () => void {
  const copyStyles = () => {
    for (const node of target.head.querySelectorAll(`[${MIRROR_ATTRIBUTE}]`)) node.remove()
    for (const node of source.head.children) {
      if (!isStyleNode(node)) continue
      const clone = target.importNode(node, true)
      clone.setAttribute(MIRROR_ATTRIBUTE, '')
      target.head.append(clone)
    }
  }
  const copyRoot = () => {
    copyAttributes(source.documentElement, target.documentElement)
    target.body.className = source.body.className
  }
  copyStyles()
  copyRoot()
  // 整份重抄比逐条对账简单：样式只在插件开关、热替换时变，一次重抄在同一任务里完成，中间不会绘制出无样式的帧
  const styles = new MutationObserver((records) => {
    const touched = records.some((record) =>
      isStyleNode(record.target) || record.target.parentNode?.nodeName === 'STYLE' ||
      [...record.addedNodes, ...record.removedNodes].some(isStyleNode))
    if (touched) copyStyles()
  })
  styles.observe(source.head, { childList: true, subtree: true, characterData: true, attributes: true })
  const root = new MutationObserver(copyRoot)
  root.observe(source.documentElement, { attributes: true })
  root.observe(source.body, { attributes: true, attributeFilter: ['class'] })
  return () => {
    styles.disconnect()
    root.disconnect()
  }
}
