/** jsdom 没有排版，缺 Range 的矩形接口；CodeMirror 量文字时按「没有矩形」处理。用到编辑区的界面测试引入本文件即可。 */
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList
