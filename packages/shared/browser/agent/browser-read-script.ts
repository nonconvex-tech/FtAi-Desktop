/**
 * 内置浏览器与 Chrome 共用的主文档读取函数。
 *
 * Chrome 会序列化 func 后在隔离环境重建；所有辅助函数必须定义在函数体内，
 * 不能引用模块变量或打包器辅助函数。地址与正文同步捕获，来自同一份文档。
 * 可见输入框的当前值临时插入文本节点，读取 innerText 后在 finally 中原样清理；
 * 内置浏览器只取 text。
 */
export function readBrowserDocument(): { url: string; title: string; contentType: string; text: string } {
  if (!document.body) return { url: location.href, title: document.title, contentType: document.contentType, text: "" };

  /**
   * 控件内容在渲染上是否被遮盖。遮盖的值一律不进模型上下文。
   *
   * @param type 控件的 type 属性
   * @param textSecurity `-webkit-text-security` 的计算值；属性不被支持时为空字符串
   */
  function shouldMaskControl(type: string, textSecurity: string): boolean {
    // 空字符串意味着浏览器不认识这个属性，不能当成"设了遮盖"
    return type === "password" || (textSecurity.length > 0 && textSecurity !== "none");
  }

  /**
   * 决定某个输入框该插入什么文本。
   *
   * 遮盖判断排在类型过滤之前：被遮盖的控件哪怕类型不在白名单里，也要留下一个占位标记。
   * "这里藏着一个看不见的值"本身是模型需要知道的信息，比"这个类型我不管"优先。
   *
   * @param masked 由 shouldMaskControl 判定的遮盖结果
   * @returns 要插入的文本；null 表示这个控件跳过，不插入任何东西
   */
  function formatFormControlValue(
    type: string,
    value: string,
    masked: boolean,
  ): string | null {
    if (masked) return "<browser__redacted_form_control />";
    switch (type) {
      case "email":
      case "number":
      case "search":
      case "tel":
      case "text":
      case "url":
        // 空值跳过，避免往页面里插入无意义的空文本节点
        return value.length > 0 ? value : null;
      default:
        return null;
    }
  }

  const inserted: Text[] = [];
  try {
    for (const element of document.body.querySelectorAll("input")) {
      // 老内核没有 checkVisibility，宁可整个跳过也不要输出看不见的值
      if (typeof element.checkVisibility !== "function") continue;

      // 祖先链上任何一层被隐藏，这个控件在页面上就是看不见的
      let visible = true;
      for (let ancestor: Element | null = element; ancestor != null; ancestor = ancestor.parentElement) {
        const style = getComputedStyle(ancestor);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.visibility === "collapse" ||
          Number.parseFloat(style.opacity) === 0
        ) {
          visible = false;
          break;
        }
      }
      if (!visible) continue;
      if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;

      const textSecurity = getComputedStyle(element)
        .getPropertyValue("-webkit-text-security")
        .trim();
      const text = formatFormControlValue(
        element.type,
        element.value,
        shouldMaskControl(element.type, textSecurity),
      );
      if (text == null) continue;

      const textNode = document.createTextNode(text);
      element.after(textNode);
      inserted.push(textNode);
    }

    return { url: location.href, title: document.title, contentType: document.contentType, text: document.body.innerText };
  } finally {
    for (const textNode of inserted) textNode.remove();
  }
}

// 内置调用只返回正文，保持原工具的对外输出与类型不变。
export const BROWSER_READ_SCRIPT = `(${readBrowserDocument.toString()})().text`;
