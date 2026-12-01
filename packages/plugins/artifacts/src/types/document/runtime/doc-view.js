/* Document Artifact 沙箱渲染运行时（阅读视图、纸张视图、PDF 打印共用同一排版引擎） */
(() => {
  'use strict'

  const CHANNEL = 'ftai-doc'
  const IS_PRINT = Boolean(window.__FTAI_DOC_PRINT_MODE__)
  // 宿主源由宿主经查询参数交来：只收宿主发来的消息、只把消息发给宿主（同幻灯片舞台）
  const expectedHostOrigin = new URLSearchParams(window.location.search).get('hostOrigin') || ''
  const targetOrigin = expectedHostOrigin || '*'
  const sheetEl = document.getElementById('doc-sheet')
  const selectionBarEl = document.getElementById('doc-selection-bar')

  const state = {
    doc: null,
    sections: [], // [{ id, markdown, lines }]
    comments: [],
    hasDocCss: IS_PRINT,
    viewMode: IS_PRINT ? 'paper' : 'flow',
    zoom: 1,
    locale: 'zh-CN',
    chartInstances: [], // [{ key, instance, el }]
    mermaidNodes: [], // [{ key, el }]
    editingBlock: null,
    pendingSelectionAnchor: null,
    renderSeq: 0,
  }

  let vendorLoadPromises = {}
  let customStyleEl = null
  let dynamicPageStyleEl = null
  let mermaidInitialized = false

  /** 系统开了「减少动态效果」时跳转不做平滑滚动。 */
  function scrollBehavior() {
    return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
  }

  function postToHost(payload) {
    if (IS_PRINT || window.parent === window) return
    try {
      window.parent.postMessage({ channel: CHANNEL, ...payload }, targetOrigin)
    } catch {
      // 忽略宿主页已卸载时的消息错误
    }
  }

  function loadVendorScript(src) {
    if (vendorLoadPromises[src]) return vendorLoadPromises[src]
    vendorLoadPromises[src] = new Promise((resolve, reject) => {
      const script = document.createElement('script')
      script.src = src
      script.onload = () => resolve()
      script.onerror = () => reject(new Error('Failed to load ' + src))
      document.head.appendChild(script)
    })
    return vendorLoadPromises[src]
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  }

  function createMarkdownRenderer() {
    const md = window.markdownit({
      html: true,
      linkify: true,
      typographer: false,
    })

    // 给顶层块元素挂载基于原始行号的映射，支撑双击块级就地编辑
    const blockRules = [
      'heading_open',
      'paragraph_open',
      'blockquote_open',
      'bullet_list_open',
      'ordered_list_open',
      'table_open',
    ]
    for (const ruleName of blockRules) {
      const prev = md.renderer.rules[ruleName]
      md.renderer.rules[ruleName] = (tokens, idx, options, env, self) => {
        const token = tokens[idx]
        if (token.level === 0 && Array.isArray(token.map) && env && env.sectionId) {
          const offset = env.lineOffset || 0
          const startLine = offset + token.map[0]
          const endLine = offset + token.map[1]
          token.attrSet('data-doc-section', env.sectionId)
          token.attrSet('data-doc-start-line', String(startLine))
          token.attrSet('data-doc-end-line', String(endLine))
          token.attrSet('data-doc-block-index', String(env.nextBlockIndex()))
          if (!IS_PRINT) {
            token.attrSet('data-doc-editable', 'true')
          }
        }
        return prev ? prev(tokens, idx, options, env, self) : self.renderToken(tokens, idx, options)
      }
    }

    // 标题挂载稳定目录锚点 ID
    const origHeadingOpen = md.renderer.rules.heading_open
    md.renderer.rules.heading_open = (tokens, idx, options, env, self) => {
      const token = tokens[idx]
      const level = Number(token.tag.slice(1))
      if (env && env.sectionId && level >= 1 && level <= 4) {
        const hid = `sec-${env.sectionId}-h-${String(env.nextHeadingIndex())}`
        token.attrSet('id', hid)
      }
      return origHeadingOpen
        ? origHeadingOpen(tokens, idx, options, env, self)
        : self.renderToken(tokens, idx, options)
    }

    // 表格外包横向滚动容器，防止窄侧栏撑破文档宽
    const origTableOpen = md.renderer.rules.table_open
    const origTableClose = md.renderer.rules.table_close
    md.renderer.rules.table_open = (tokens, idx, options, env, self) => {
      const inner = origTableOpen
        ? origTableOpen(tokens, idx, options, env, self)
        : self.renderToken(tokens, idx, options)
      return '<div class="doc-table-wrap">' + inner
    }
    md.renderer.rules.table_close = (tokens, idx, options, env, self) => {
      const inner = origTableClose
        ? origTableClose(tokens, idx, options, env, self)
        : self.renderToken(tokens, idx, options)
      return inner + '</div>'
    }

    // 识别 ```echarts 与 ```mermaid 围栏，延迟由离线库接管渲染
    const origFence = md.renderer.rules.fence
    md.renderer.rules.fence = (tokens, idx, options, env, self) => {
      const token = tokens[idx]
      const lang = (token.info || '').trim().split(/\s+/)[0].toLowerCase()
      if ((lang === 'echarts' || lang === 'mermaid') && env && env.sectionId) {
        const key = `${env.sectionId}:${String(env.nextVisualSeq())}`
        const encoded = encodeURIComponent(token.content)
        if (lang === 'echarts') {
          return `<div class="doc-visual" data-visual-kind="echarts" data-visual-key="${escapeHtml(key)}" data-visual-code="${escapeHtml(encoded)}"><div class="doc-echarts-host"></div></div>`
        }
        return `<div class="doc-visual" data-visual-kind="mermaid" data-visual-key="${escapeHtml(key)}" data-visual-code="${escapeHtml(encoded)}"><div class="doc-mermaid-host"></div></div>`
      }
      return origFence ? origFence(tokens, idx, options, env, self) : self.renderToken(tokens, idx, options)
    }

    return md
  }

  const md = createMarkdownRenderer()

  function parseKpiItems(body) {
    const trimmed = body.trim()
    if (!trimmed) return []
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item) => item && typeof item === 'object')
          .map((item) => ({
            label: String(item.label ?? ''),
            value: String(item.value ?? ''),
            delta: item.delta !== undefined && String(item.delta).trim() ? String(item.delta).trim() : '',
          }))
          .filter((item) => item.label || item.value)
      }
    } catch {
      // 回落按竖线行语法解析
    }
    const items = []
    for (const rawLine of trimmed.split('\n')) {
      const line = rawLine.trim().replace(/^[-*]\s+/, '')
      if (!line) continue
      const parts = line.split('|').map((part) => part.trim())
      if (parts.length >= 2) {
        items.push({ label: parts[0], value: parts[1], delta: parts[2] || '' })
      }
    }
    return items
  }

  /** 将单章 Markdown 按自定义容器与分页符拆段，同时保留每段在原文件中的起始行偏移量。 */
  function splitSectionSegments(markdown) {
    const lines = markdown.replace(/\r\n/g, '\n').split('\n')
    const segments = []
    let buffer = []
    let bufferStart = 0
    let inCodeFence = false
    let fenceChar = ''
    let fenceLen = 0

    const flush = () => {
      if (buffer.length > 0) {
        segments.push({ kind: 'markdown', startLine: bufferStart, content: buffer.join('\n') })
        buffer = []
      }
    }

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      const trimmed = line.trim()

      const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)
      if (fenceMatch) {
        const marker = fenceMatch[1]
        if (!inCodeFence) {
          inCodeFence = true
          fenceChar = marker[0]
          fenceLen = marker.length
        } else if (marker[0] === fenceChar && marker.length >= fenceLen && trimmed.slice(marker.length).trim() === '') {
          inCodeFence = false
        }
        if (buffer.length === 0) bufferStart = i
        buffer.push(line)
        continue
      }
      if (inCodeFence) {
        if (buffer.length === 0) bufferStart = i
        buffer.push(line)
        continue
      }

      if (/^<!--\s*pagebreak\s*-->$/i.test(trimmed)) {
        flush()
        segments.push({ kind: 'pagebreak', startLine: i })
        continue
      }

      const containerMatch = /^:::(\w+)(?:\[([^\]]+)\])?(?:\s+(.*))?$/.exec(trimmed)
      if (containerMatch && (containerMatch[1] === 'callout' || containerMatch[1] === 'kpi')) {
        const kind = containerMatch[1]
        const variant = (containerMatch[2] || 'info').trim().toLowerCase()
        const title = (containerMatch[3] || '').trim()
        const innerLines = []
        let closed = false
        for (let j = i + 1; j < lines.length; j += 1) {
          if (lines[j].trim() === ':::') {
            flush()
            if (kind === 'callout') {
              segments.push({
                kind: 'callout',
                variant,
                title,
                body: innerLines.join('\n').trim(),
                startLine: i,
                endLine: j + 1,
              })
            } else {
              segments.push({
                kind: 'kpi',
                items: parseKpiItems(innerLines.join('\n')),
                startLine: i,
                endLine: j + 1,
              })
            }
            i = j
            closed = true
            break
          }
          innerLines.push(lines[j])
        }
        if (closed) continue
      }

      if (buffer.length === 0) bufferStart = i
      buffer.push(line)
    }

    flush()
    return segments
  }

  /** 将数学公式片段替换为占位标记，Markdown 渲染后再交 KaTeX 渲染，避免下划线与星号被 Markdown 吃掉。 */
  function extractMathPlaceholders(markdown, mathStore) {
    // 跳过围栏代码块，仅处理正文中的 $$...$$ 与 $...$
    const parts = markdown.split(/(```[\s\S]*?```|`[^`\n]+`)/g)
    return parts
      .map((part, idx) => {
        if (idx % 2 === 1) return part
        let out = part.replace(/\$\$([\s\S]+?)\$\$/g, (_m, expr) => {
          const token = `FTAI_MATH_BLOCK_${String(mathStore.length)}_TOKEN`
          mathStore.push({ display: true, expr: expr.trim() })
          return `\n\n${token}\n\n`
        })
        out = out.replace(/(?<!\\)\$([^$\n]+?)(?<!\\)\$/g, (_m, expr) => {
          const trimmed = expr.trim()
          if (!trimmed || /^\d+(?:[.,]\d+)?$/.test(trimmed)) return _m
          const token = `FTAI_MATH_INLINE_${String(mathStore.length)}_TOKEN`
          mathStore.push({ display: false, expr: trimmed })
          return token
        })
        return out
      })
      .join('')
  }

  async function hydrateMathPlaceholders(container, mathStore) {
    if (mathStore.length === 0) return
    let katexReady = typeof window.katex !== 'undefined'
    if (!katexReady) {
      try {
        await loadVendorScript('/_vendor/katex.min.js')
        katexReady = typeof window.katex !== 'undefined'
      } catch {
        katexReady = false
      }
    }
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
    const nodes = []
    let cur
    while ((cur = walker.nextNode())) {
      if (cur.nodeValue && cur.nodeValue.includes('FTAI_MATH_')) {
        nodes.push(cur)
      }
    }
    const tokenRe = /FTAI_MATH_(BLOCK|INLINE)_(\d+)_TOKEN/g
    for (const node of nodes) {
      const text = node.nodeValue || ''
      const frag = document.createDocumentFragment()
      let lastIndex = 0
      let match
      tokenRe.lastIndex = 0
      while ((match = tokenRe.exec(text)) !== null) {
        if (match.index > lastIndex) {
          frag.appendChild(document.createTextNode(text.slice(lastIndex, match.index)))
        }
        const entry = mathStore[Number(match[2])]
        if (entry) {
          const el = document.createElement(entry.display ? 'div' : 'span')
          if (entry.display) el.className = 'doc-math-block'
          if (katexReady) {
            try {
              el.innerHTML = window.katex.renderToString(entry.expr, {
                displayMode: entry.display,
                throwOnError: false,
              })
            } catch {
              el.textContent = entry.expr
            }
          } else {
            el.textContent = entry.expr
          }
          frag.appendChild(el)
        }
        lastIndex = match.index + match[0].length
      }
      if (lastIndex < text.length) {
        frag.appendChild(document.createTextNode(text.slice(lastIndex)))
      }
      node.parentNode.replaceChild(frag, node)
    }
  }

  function disposeCharts() {
    for (const item of state.chartInstances) {
      try {
        item.instance.dispose()
      } catch {}
    }
    state.chartInstances = []
    state.mermaidNodes = []
  }

  async function hydrateVisualBlocks(container) {
    disposeCharts()
    const echartsEls = Array.from(container.querySelectorAll('.doc-visual[data-visual-kind="echarts"]'))
    const mermaidEls = Array.from(container.querySelectorAll('.doc-visual[data-visual-kind="mermaid"]'))

    if (echartsEls.length > 0) {
      try {
        await loadVendorScript('/_vendor/echarts.min.js')
      } catch {}
      for (const wrap of echartsEls) {
        const key = wrap.getAttribute('data-visual-key') || ''
        const code = decodeURIComponent(wrap.getAttribute('data-visual-code') || '')
        const host = wrap.querySelector('.doc-echarts-host')
        if (!host) continue
        if (typeof window.echarts === 'undefined') {
          host.innerHTML = '<div class="doc-visual-error">ECharts library unavailable</div>'
          continue
        }
        try {
          const option = JSON.parse(code)
          if (IS_PRINT) {
            option.animation = false
          }
          const chart = window.echarts.init(host, null, { renderer: 'canvas' })
          chart.setOption(option)
          state.chartInstances.push({ key, instance: chart, el: host })
        } catch (err) {
          host.innerHTML = `<div class="doc-visual-error">ECharts error: ${escapeHtml(err && err.message ? err.message : String(err))}</div>`
        }
      }
    }

    if (mermaidEls.length > 0) {
      try {
        await loadVendorScript('/_vendor/mermaid.min.js')
      } catch {}
      if (typeof window.mermaid !== 'undefined' && !mermaidInitialized) {
        window.mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'default' })
        mermaidInitialized = true
      }
      for (let i = 0; i < mermaidEls.length; i += 1) {
        const wrap = mermaidEls[i]
        const key = wrap.getAttribute('data-visual-key') || ''
        const code = decodeURIComponent(wrap.getAttribute('data-visual-code') || '')
        const host = wrap.querySelector('.doc-mermaid-host')
        if (!host) continue
        if (typeof window.mermaid === 'undefined') {
          host.innerHTML = '<div class="doc-visual-error">Mermaid library unavailable</div>'
          continue
        }
        try {
          const renderId = `ftai-doc-mmd-${String(state.renderSeq)}-${String(i)}`
          const result = await window.mermaid.render(renderId, code)
          host.innerHTML = result.svg
          state.mermaidNodes.push({ key, el: host })
        } catch (err) {
          host.innerHTML = `<div class="doc-visual-error">Mermaid error: ${escapeHtml(err && err.message ? err.message : String(err))}</div>`
        }
      }
    }
  }

  function renderSectionHtml(sectionId, markdown, mathStore) {
    const segments = splitSectionSegments(markdown)
    let blockCounter = 0
    let headingCounter = 0
    let visualCounter = 0
    const env = {
      sectionId,
      lineOffset: 0,
      nextBlockIndex: () => blockCounter++,
      nextHeadingIndex: () => headingCounter++,
      nextVisualSeq: () => visualCounter++,
    }

    const parts = []
    for (const seg of segments) {
      if (seg.kind === 'pagebreak') {
        parts.push('<div class="doc-pagebreak" aria-hidden="true"></div>')
      } else if (seg.kind === 'callout') {
        const bodyPrepared = extractMathPlaceholders(seg.body, mathStore)
        const renderedBody = md.render(bodyPrepared, { sectionId: '', lineOffset: 0, nextBlockIndex: () => 0, nextHeadingIndex: () => 0, nextVisualSeq: () => 0 })
        const titleHtml = seg.title ? `<div class="doc-callout-title">${escapeHtml(seg.title)}</div>` : ''
        parts.push(
          `<div class="doc-callout" data-variant="${escapeHtml(seg.variant)}" data-doc-section="${escapeHtml(sectionId)}" data-doc-start-line="${String(seg.startLine)}" data-doc-end-line="${String(seg.endLine)}" data-doc-block-index="${String(blockCounter++)}"${IS_PRINT ? '' : ' data-doc-editable="true"'}>${titleHtml}<div class="doc-callout-body">${renderedBody}</div></div>`,
        )
      } else if (seg.kind === 'kpi') {
        const cards = seg.items
          .map(
            (item) =>
              `<div class="doc-kpi-card"><div class="doc-kpi-label">${escapeHtml(item.label)}</div><div class="doc-kpi-value">${escapeHtml(item.value)}</div>${item.delta ? `<div class="doc-kpi-delta">${escapeHtml(item.delta)}</div>` : ''}</div>`,
          )
          .join('')
        parts.push(
          `<div class="doc-kpi-grid" data-doc-section="${escapeHtml(sectionId)}" data-doc-start-line="${String(seg.startLine)}" data-doc-end-line="${String(seg.endLine)}" data-doc-block-index="${String(blockCounter++)}"${IS_PRINT ? '' : ' data-doc-editable="true"'}>${cards}</div>`,
        )
      } else {
        env.lineOffset = seg.startLine
        const prepared = extractMathPlaceholders(seg.content, mathStore)
        parts.push(md.render(prepared, env))
      }
    }
    return parts.join('\n')
  }

  function applyDocStyling(doc) {
    const root = document.documentElement
    const theme = doc && doc.theme ? doc.theme : 'research'
    const paper = doc && doc.paper ? doc.paper : 'a4'
    root.setAttribute('data-theme', theme)
    root.setAttribute('data-paper', paper)
    root.setAttribute('data-view', IS_PRINT ? 'paper' : state.viewMode)
    root.setAttribute('data-has-cover', doc && doc.cover ? 'true' : 'false')

    if (!IS_PRINT && sheetEl) {
      sheetEl.style.zoom = String(state.zoom)
    }

    if (IS_PRINT) {
      if (!dynamicPageStyleEl) {
        dynamicPageStyleEl = document.createElement('style')
        document.head.appendChild(dynamicPageStyleEl)
      }
      const sizeDecl = paper === 'letter' ? 'letter portrait' : 'A4 portrait'
      const footerDecl = doc && doc.pageNumbers === false
        ? '@bottom-center { content: none; } @top-right { content: none; }'
        : ''
      dynamicPageStyleEl.textContent = `@media print { @page { size: ${sizeDecl}; ${footerDecl} } }`
    }
  }

  async function fetchTextIfOk(url) {
    try {
      const resp = await fetch(url, { cache: 'no-store' })
      if (!resp.ok) return null
      return await resp.text()
    } catch {
      return null
    }
  }

  async function loadAndRender() {
    const seq = ++state.renderSeq
    const docRaw = await fetchTextIfOk('/project/doc.json')
    let doc = null
    if (docRaw) {
      try {
        doc = JSON.parse(docRaw)
      } catch {
        doc = null
      }
    }
    state.doc = doc
    applyDocStyling(doc)

    // 可选自定义 project/doc.css（仅在确认存在或打印态拉取，避免无 doc.css 时产生 404 控制台噪声）
    const docCss = state.hasDocCss ? await fetchTextIfOk('/project/doc.css') : null
    if (docCss) {
      if (!customStyleEl) {
        customStyleEl = document.createElement('style')
        document.head.appendChild(customStyleEl)
      }
      customStyleEl.textContent = docCss
    } else if (customStyleEl) {
      customStyleEl.textContent = ''
    }

    const order = Array.isArray(doc && doc.order) ? doc.order : []
    const loadedSections = []
    for (const id of order) {
      const mdText = await fetchTextIfOk(`/project/sections/${encodeURIComponent(id)}.md`)
      if (mdText !== null) {
        loadedSections.push({
          id,
          markdown: mdText,
          lines: mdText.replace(/\r\n/g, '\n').split('\n'),
        })
      }
    }
    if (loadedSections.length === 0) {
      const single = await fetchTextIfOk('/project/document.md')
      if (single !== null) {
        loadedSections.push({
          id: 'document',
          markdown: single,
          lines: single.replace(/\r\n/g, '\n').split('\n'),
        })
      }
    }
    if (seq !== state.renderSeq) return
    state.sections = loadedSections

    if (loadedSections.length === 0) {
      sheetEl.innerHTML = `<div class="doc-empty-state">${state.locale.startsWith('zh') ? '正在生成文档内容…' : 'Generating document content…'}</div>`
      if (!IS_PRINT) {
        postToHost({ type: 'ready', sectionCount: 0 })
      }
      return
    }

    const title = (doc && doc.title) || 'Document'
    const subtitle = (doc && doc.subtitle) || ''
    const author = (doc && doc.author) || ''
    const date = (doc && doc.date) || ''
    const metaItems = [author, date].filter(Boolean)

    const firstStartsWithH1 = /^#\s+/.test((loadedSections[0].markdown || '').trimStart())
    const chunks = []

    if (doc && doc.cover) {
      chunks.push(
        `<header class="doc-cover"><div class="doc-cover-accent"></div><h1 class="doc-header-title">${escapeHtml(title)}</h1>${subtitle ? `<p class="doc-header-subtitle">${escapeHtml(subtitle)}</p>` : ''}${metaItems.length > 0 ? `<div class="doc-header-meta">${metaItems.map((m) => `<span>${escapeHtml(m)}</span>`).join('')}</div>` : ''}</header>`,
      )
    } else if (!firstStartsWithH1) {
      chunks.push(
        `<header class="doc-header"><h1 class="doc-header-title">${escapeHtml(title)}</h1>${subtitle ? `<p class="doc-header-subtitle">${escapeHtml(subtitle)}</p>` : ''}${metaItems.length > 0 ? `<div class="doc-header-meta">${metaItems.map((m) => `<span>${escapeHtml(m)}</span>`).join('')}</div>` : ''}</header>`,
      )
    }

    const mathStore = []
    const sectionHtmls = loadedSections.map((section) => {
      const bodyHtml = renderSectionHtml(section.id, section.markdown, mathStore)
      return `<section class="doc-section" data-section-id="${escapeHtml(section.id)}">${bodyHtml}</section>`
    })

    // 打印态按需在正文前生成静态目录摘要
    if (IS_PRINT && doc && doc.toc) {
      const temp = document.createElement('div')
      temp.innerHTML = sectionHtmls.join('\n')
      const headings = Array.from(temp.querySelectorAll('h1, h2, h3')).map((el) => ({
        level: Number(el.tagName.slice(1)),
        text: (el.textContent || '').trim(),
      })).filter((h) => h.text)
      if (headings.length >= 2) {
        const tocTitle = /[\u4e00-\u9fff]/.test(title) ? '目录' : 'Contents'
        chunks.push(
          `<nav class="doc-print-toc"><div class="doc-print-toc-title">${tocTitle}</div><ul>${headings.map((h) => `<li data-level="${String(h.level)}">${escapeHtml(h.text)}</li>`).join('')}</ul></nav>`,
        )
      }
    }

    chunks.push(...sectionHtmls)
    sheetEl.innerHTML = chunks.join('\n')

    await hydrateMathPlaceholders(sheetEl, mathStore)
    if (seq !== state.renderSeq) return
    await hydrateVisualBlocks(sheetEl)
    if (seq !== state.renderSeq) return

    if (!IS_PRINT) {
      renderQuoteHighlights()
      postToHost({ type: 'ready', sectionCount: loadedSections.length })
    }
  }

  /* ── 划词批注高亮与重定位（W3C TextQuote: prefix + exact + suffix） ── */

  function clearQuoteHighlights() {
    const marks = Array.from(sheetEl.querySelectorAll('mark.doc-quote-mark'))
    for (const mark of marks) {
      const parent = mark.parentNode
      if (!parent) continue
      while (mark.firstChild) {
        parent.insertBefore(mark.firstChild, mark)
      }
      parent.removeChild(mark)
      parent.normalize()
    }
  }

  function buildSectionTextIndex(sectionEl) {
    const walker = document.createTreeWalker(sectionEl, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue) return NodeFilter.FILTER_REJECT
        const parent = node.parentElement
        if (!parent || parent.closest('.doc-visual, .doc-inline-editor-wrap, script, style')) {
          return NodeFilter.FILTER_REJECT
        }
        return NodeFilter.FILTER_ACCEPT
      },
    })
    const segments = []
    let fullText = ''
    let cur
    while ((cur = walker.nextNode())) {
      const text = cur.nodeValue
      segments.push({ node: cur, start: fullText.length, end: fullText.length + text.length })
      fullText += text
    }
    return { fullText, segments }
  }

  function findQuoteOffset(fullText, exact, prefix, suffix) {
    if (!exact) return -1
    const candidates = []
    let pos = fullText.indexOf(exact)
    while (pos !== -1) {
      candidates.push(pos)
      pos = fullText.indexOf(exact, pos + 1)
    }
    if (candidates.length === 0) return -1
    if (candidates.length === 1) return candidates[0]

    let bestPos = candidates[0]
    let bestScore = -1
    for (const idx of candidates) {
      let score = 0
      if (prefix) {
        const before = fullText.slice(Math.max(0, idx - prefix.length - 8), idx).replace(/\s+/g, ' ')
        if (before.endsWith(prefix)) score += 3
        else if (before.includes(prefix.slice(-12))) score += 1
      }
      if (suffix) {
        const after = fullText.slice(idx + exact.length, idx + exact.length + suffix.length + 8).replace(/\s+/g, ' ')
        if (after.startsWith(suffix)) score += 3
        else if (after.includes(suffix.slice(0, 12))) score += 1
      }
      if (score > bestScore) {
        bestScore = score
        bestPos = idx
      }
    }
    return bestPos
  }

  function wrapRangeWithMark(segments, startOffset, endOffset, thread) {
    const touched = segments.filter((seg) => seg.end > startOffset && seg.start < endOffset)
    // 从后往前替换，避免前序节点拆分影响后续偏移
    for (let i = touched.length - 1; i >= 0; i -= 1) {
      const seg = touched[i]
      const localStart = Math.max(0, startOffset - seg.start)
      const localEnd = Math.min(seg.node.nodeValue.length, endOffset - seg.start)
      if (localEnd <= localStart) continue
      const range = document.createRange()
      range.setStart(seg.node, localStart)
      range.setEnd(seg.node, localEnd)
      const mark = document.createElement('mark')
      mark.className = 'doc-quote-mark'
      mark.setAttribute('data-comment-id', thread.id)
      mark.setAttribute('data-status', thread.status)
      mark.setAttribute('title', `#${String(thread.number)}`)
      try {
        range.surroundContents(mark)
      } catch {
        // 忽略跨非文本边界的极端拆分异常
      }
    }
  }

  function renderQuoteHighlights() {
    if (IS_PRINT) return
    clearQuoteHighlights()
    const quoteThreads = state.comments.filter((c) => c && c.anchor && c.anchor.kind === 'text-quote')
    for (const thread of quoteThreads) {
      const sectionEl = sheetEl.querySelector(`.doc-section[data-section-id="${CSS.escape(thread.anchor.sectionId)}"]`)
      if (!sectionEl) continue
      const { fullText, segments } = buildSectionTextIndex(sectionEl)
      const start = findQuoteOffset(fullText, thread.anchor.exact, thread.anchor.prefix, thread.anchor.suffix)
      if (start < 0) continue
      wrapRangeWithMark(segments, start, start + thread.anchor.exact.length, thread)
    }
  }

  /* ── 划词浮条交互 ── */

  function hideSelectionBar() {
    if (selectionBarEl) selectionBarEl.style.display = 'none'
    state.pendingSelectionAnchor = null
  }

  function computeSelectionQuoteAnchor() {
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null
    const range = sel.getRangeAt(0)
    const exact = sel.toString().replace(/\s+/g, ' ').trim()
    if (exact.length < 2 || exact.length > 500) return null

    const startNode = range.startContainer
    const startEl = startNode.nodeType === 1 ? startNode : startNode.parentElement
    if (!startEl || startEl.closest('.doc-inline-editor-wrap, .doc-visual, #doc-selection-bar')) return null
    const sectionEl = startEl.closest('.doc-section[data-section-id]')
    if (!sectionEl) return null
    const endEl = range.endContainer.nodeType === 1 ? range.endContainer : range.endContainer.parentElement
    if (!endEl || endEl.closest('.doc-section[data-section-id]') !== sectionEl) return null

    const sectionId = sectionEl.getAttribute('data-section-id')
    const blockEl = startEl.closest('[data-doc-block-index]')
    const blockIndex = blockEl ? Number(blockEl.getAttribute('data-doc-block-index')) : undefined

    const { fullText } = buildSectionTextIndex(sectionEl)
    const rawRangeText = range.toString()
    let prefix = ''
    let suffix = ''
    const idx = fullText.indexOf(rawRangeText)
    if (idx >= 0) {
      prefix = fullText.slice(Math.max(0, idx - 32), idx).replace(/\s+/g, ' ').trim()
      suffix = fullText.slice(idx + rawRangeText.length, idx + rawRangeText.length + 32).replace(/\s+/g, ' ').trim()
    }

    const rect = range.getBoundingClientRect()
    return {
      rect,
      anchor: {
        kind: 'text-quote',
        sectionId,
        exact,
        ...(prefix ? { prefix } : {}),
        ...(suffix ? { suffix } : {}),
        ...(Number.isInteger(blockIndex) ? { blockIndex } : {}),
      },
    }
  }

  if (!IS_PRINT) {
    document.addEventListener('mouseup', () => {
      if (state.editingBlock) return
      window.setTimeout(() => {
        const result = computeSelectionQuoteAnchor()
        if (!result || !selectionBarEl) {
          hideSelectionBar()
          return
        }
        state.pendingSelectionAnchor = result.anchor
        selectionBarEl.textContent = state.locale.startsWith('zh') ? '💬 批注选中内容' : '💬 Comment'
        const left = Math.max(12, Math.min(window.innerWidth - 140, result.rect.left + result.rect.width / 2 - 56))
        const top = Math.max(8, result.rect.top - 36)
        selectionBarEl.style.left = `${String(Math.round(left))}px`
        selectionBarEl.style.top = `${String(Math.round(top))}px`
        selectionBarEl.style.display = 'inline-flex'
      }, 10)
    })

    document.addEventListener('mousedown', (event) => {
      if (selectionBarEl && event.target !== selectionBarEl && !selectionBarEl.contains(event.target)) {
        hideSelectionBar()
      }
    })

    if (selectionBarEl) {
      selectionBarEl.addEventListener('mousedown', (event) => {
        event.preventDefault()
      })
      selectionBarEl.addEventListener('click', () => {
        const anchor = state.pendingSelectionAnchor
        hideSelectionBar()
        const sel = window.getSelection()
        if (sel) sel.removeAllRanges()
        if (anchor) {
          postToHost({ type: 'quote-select', anchor })
        }
      })
    }

    /* ── 点击批注高亮通知宿主定位线程 ── */
    sheetEl.addEventListener('click', (event) => {
      const mark = event.target && event.target.closest ? event.target.closest('mark.doc-quote-mark') : null
      if (mark) {
        const commentId = mark.getAttribute('data-comment-id')
        if (commentId) {
          postToHost({ type: 'comment-click', commentId })
        }
      }
    })

    /* ── 双击块级就地编辑（直接编辑该块原始 Markdown 行） ── */
    sheetEl.addEventListener('dblclick', (event) => {
      if (state.editingBlock) return
      const target = event.target && event.target.closest
        ? event.target.closest('[data-doc-editable="true"][data-doc-section]')
        : null
      if (!target) return

      const sectionId = target.getAttribute('data-doc-section')
      const startLine = Number(target.getAttribute('data-doc-start-line'))
      const endLine = Number(target.getAttribute('data-doc-end-line'))
      if (!sectionId || !Number.isInteger(startLine) || !Number.isInteger(endLine) || endLine <= startLine) return

      const section = state.sections.find((s) => s.id === sectionId)
      if (!section) return
      const originalSlice = section.lines.slice(startLine, endLine).join('\n')

      hideSelectionBar()
      const sel = window.getSelection()
      if (sel) sel.removeAllRanges()

      const wrap = document.createElement('div')
      wrap.className = 'doc-inline-editor-wrap'
      const textarea = document.createElement('textarea')
      textarea.className = 'doc-inline-editor-textarea'
      textarea.value = originalSlice
      textarea.rows = Math.min(14, Math.max(2, endLine - startLine + 1))

      const actions = document.createElement('div')
      actions.className = 'doc-inline-editor-actions'
      const isZh = state.locale.startsWith('zh')
      const hint = document.createElement('span')
      hint.textContent = isZh ? '⌘/Ctrl+Enter 保存 · Esc 取消' : '⌘/Ctrl+Enter Save · Esc Cancel'
      const btns = document.createElement('div')
      btns.className = 'doc-inline-editor-btns'
      const cancelBtn = document.createElement('button')
      cancelBtn.type = 'button'
      cancelBtn.className = 'doc-inline-editor-btn'
      cancelBtn.textContent = isZh ? '取消' : 'Cancel'
      const saveBtn = document.createElement('button')
      saveBtn.type = 'button'
      saveBtn.className = 'doc-inline-editor-btn primary'
      saveBtn.textContent = isZh ? '保存' : 'Save'
      btns.append(cancelBtn, saveBtn)
      actions.append(hint, btns)
      wrap.append(textarea, actions)

      const originalDisplay = target.style.display
      target.style.display = 'none'
      target.parentNode.insertBefore(wrap, target.nextSibling)

      let closed = false
      const closeEditor = (commit) => {
        if (closed) return
        closed = true
        state.editingBlock = null
        const nextValue = textarea.value
        wrap.remove()
        target.style.display = originalDisplay
        if (commit && nextValue.trim() !== originalSlice.trim()) {
          postToHost({
            type: 'block-commit',
            sectionId,
            startLine,
            endLine,
            newMarkdown: nextValue,
            expectedSlice: originalSlice,
          })
        }
      }

      state.editingBlock = { closeEditor }
      cancelBtn.addEventListener('mousedown', (e) => e.preventDefault())
      saveBtn.addEventListener('mousedown', (e) => e.preventDefault())
      cancelBtn.addEventListener('click', () => closeEditor(false))
      saveBtn.addEventListener('click', () => closeEditor(true))
      textarea.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          closeEditor(false)
        } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault()
          closeEditor(true)
        }
      })
      textarea.addEventListener('blur', () => {
        closeEditor(true)
      })
      textarea.focus()
    })

    /* ── 面板快捷键转给宿主（同幻灯片舞台）：缩放键与 Esc ──
       只收不带 ⌘/Ctrl/Alt 的单键：组合键留给应用（视图菜单的整窗缩放）与系统（复制、查找）；
       就地编辑与输入时不拦，选中文字时 Esc 先收起「批注选中内容」浮条。 */
    const HOST_KEYS = new Set(['+', '=', '-', '0', 'Escape'])
    window.addEventListener('keydown', (event) => {
      if (state.editingBlock || event.metaKey || event.ctrlKey || event.altKey) return
      if (!HOST_KEYS.has(event.key)) return
      const target = event.target
      if (target instanceof HTMLElement && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      if (event.key === 'Escape' && selectionBarEl && selectionBarEl.style.display === 'inline-flex') {
        hideSelectionBar()
        return
      }
      event.preventDefault()
      postToHost({ type: 'keydown', key: event.key })
    })

    // 触控板捏合与 Ctrl/Cmd + 滚轮交给宿主缩放，不让页面自己缩放或无响应
    window.addEventListener(
      'wheel',
      (event) => {
        if (!event.ctrlKey && !event.metaKey) return
        event.preventDefault()
        postToHost({ type: 'wheel-zoom', deltaY: event.deltaY })
      },
      { passive: false },
    )

    /* ── 滚动监听：同步当前可见章节给左侧目录大纲 ── */
    let scrollTimer = 0
    window.addEventListener('scroll', () => {
      hideSelectionBar()
      if (scrollTimer) window.clearTimeout(scrollTimer)
      scrollTimer = window.setTimeout(() => {
        const secs = Array.from(sheetEl.querySelectorAll('.doc-section[data-section-id]'))
        let currentId = secs[0] ? secs[0].getAttribute('data-section-id') : null
        for (const el of secs) {
          const rect = el.getBoundingClientRect()
          if (rect.top <= 120) {
            currentId = el.getAttribute('data-section-id')
          }
        }
        if (currentId) {
          postToHost({ type: 'active-section', sectionId: currentId })
        }
      }, 120)
    }, { passive: true })

    // 拖动面板时同一帧内的多次 resize 合并成一次图表重排
    let resizeRaf = 0
    window.addEventListener('resize', () => {
      if (resizeRaf) return
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0
        for (const item of state.chartInstances) {
          try {
            item.instance.resize()
          } catch {}
        }
      })
    })
  }

  /* ── 离屏抓取已渲染的 ECharts / Mermaid 2x PNG 供 Word (.docx) 导出嵌入 ── */
  function rasterizeSvgToPng(svgEl) {
    return new Promise((resolve) => {
      try {
        const rect = svgEl.getBoundingClientRect()
        const width = Math.max(320, Math.round(rect.width || 640))
        const height = Math.max(160, Math.round(rect.height || 320))
        const cloned = svgEl.cloneNode(true)
        cloned.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
        cloned.setAttribute('width', String(width))
        cloned.setAttribute('height', String(height))
        const svgString = new XMLSerializer().serializeToString(cloned)
        const blob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' })
        const url = URL.createObjectURL(blob)
        const img = new Image()
        img.onload = () => {
          try {
            const canvas = document.createElement('canvas')
            const scale = 2
            canvas.width = width * scale
            canvas.height = height * scale
            const ctx = canvas.getContext('2d')
            ctx.fillStyle = '#ffffff'
            ctx.fillRect(0, 0, canvas.width, canvas.height)
            ctx.scale(scale, scale)
            ctx.drawImage(img, 0, 0, width, height)
            const dataUrl = canvas.toDataURL('image/png')
            URL.revokeObjectURL(url)
            resolve({ dataUrl, width, height })
          } catch {
            URL.revokeObjectURL(url)
            resolve(null)
          }
        }
        img.onerror = () => {
          URL.revokeObjectURL(url)
          resolve(null)
        }
        img.src = url
      } catch {
        resolve(null)
      }
    })
  }

  async function captureVisualSnapshots() {
    const visuals = {}
    for (const item of state.chartInstances) {
      try {
        const dataUrl = item.instance.getDataURL({
          type: 'png',
          pixelRatio: 2,
          backgroundColor: '#ffffff',
        })
        const rect = item.el.getBoundingClientRect()
        visuals[item.key] = {
          dataUrl,
          width: Math.max(320, Math.round(rect.width || 680)),
          height: Math.max(180, Math.round(rect.height || 320)),
        }
      } catch {}
    }
    for (const item of state.mermaidNodes) {
      const svg = item.el.querySelector('svg')
      if (!svg) continue
      const snap = await rasterizeSvgToPng(svg)
      if (snap) visuals[item.key] = snap
    }
    return visuals
  }

  /* ── 宿主 postMessage 协议 ── */
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return
    if (expectedHostOrigin && event.origin !== expectedHostOrigin) return
    const data = event.data
    if (!data || data.channel !== CHANNEL) return

    if (data.type === 'reload') {
      if (data.viewMode === 'flow' || data.viewMode === 'paper') state.viewMode = data.viewMode
      if (typeof data.zoom === 'number' && Number.isFinite(data.zoom)) state.zoom = data.zoom
      if (typeof data.locale === 'string') state.locale = data.locale
      if (typeof data.hasDocCss === 'boolean') state.hasDocCss = data.hasDocCss
      if (Array.isArray(data.comments)) state.comments = data.comments
      void loadAndRender()
      return
    }

    if (data.type === 'set-view') {
      if (data.viewMode === 'flow' || data.viewMode === 'paper') {
        state.viewMode = data.viewMode
        document.documentElement.setAttribute('data-view', state.viewMode)
      }
      if (typeof data.zoom === 'number' && Number.isFinite(data.zoom)) {
        state.zoom = data.zoom
        if (sheetEl) sheetEl.style.zoom = String(state.zoom)
      }
      if (typeof data.locale === 'string') state.locale = data.locale
      window.setTimeout(() => {
        for (const item of state.chartInstances) {
          try {
            item.instance.resize()
          } catch {}
        }
      }, 60)
      return
    }

    if (data.type === 'sync-comments') {
      state.comments = Array.isArray(data.comments) ? data.comments : []
      renderQuoteHighlights()
      return
    }

    if (data.type === 'scroll-to-heading') {
      const target = data.headingId ? document.getElementById(data.headingId) : null
      if (target) {
        target.scrollIntoView({ behavior: scrollBehavior(), block: 'start' })
      } else if (data.sectionId) {
        const sec = sheetEl.querySelector(`.doc-section[data-section-id="${CSS.escape(data.sectionId)}"]`)
        if (sec) sec.scrollIntoView({ behavior: scrollBehavior(), block: 'start' })
      }
      return
    }

    if (data.type === 'focus-comment') {
      const mark = data.commentId
        ? sheetEl.querySelector(`mark.doc-quote-mark[data-comment-id="${CSS.escape(data.commentId)}"]`)
        : null
      if (mark) {
        mark.scrollIntoView({ behavior: scrollBehavior(), block: 'center' })
        mark.classList.remove('active-pulse')
        void mark.offsetWidth
        mark.classList.add('active-pulse')
      } else if (data.sectionId) {
        const sec = sheetEl.querySelector(`.doc-section[data-section-id="${CSS.escape(data.sectionId)}"]`)
        if (sec) sec.scrollIntoView({ behavior: scrollBehavior(), block: 'start' })
      }
      return
    }

    if (data.type === 'capture-visuals') {
      void captureVisualSnapshots().then((visuals) => {
        postToHost({
          type: 'visuals-captured',
          requestId: data.requestId,
          visuals,
        })
      })
    }
  })

  /* ── 无头 PDF 打印就绪钩子 ── */
  const initialRenderPromise = loadAndRender()
  window.__FTAI_DOC_PRINT_READY__ = async () => {
    await initialRenderPromise
    if (document.fonts && document.fonts.ready) {
      await document.fonts.ready.catch(() => {})
    }
    const imgs = Array.from(document.querySelectorAll('img'))
    await Promise.all(
      imgs.map((img) =>
        img.complete
          ? Promise.resolve()
          : new Promise((resolve) => {
              img.addEventListener('load', resolve, { once: true })
              img.addEventListener('error', resolve, { once: true })
            }),
      ),
    )
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  }
})()
