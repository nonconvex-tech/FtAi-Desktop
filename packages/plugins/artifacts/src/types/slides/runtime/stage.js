(() => {
  'use strict'

  const query = new URLSearchParams(window.location.search)
  const mode = query.get('mode') === 'thumb' ? 'thumb' : 'stage'
  const artifactId = window.location.hostname
  const expectedHostOrigin = query.get('hostOrigin') || ''
  const targetOrigin = expectedHostOrigin || '*'

  if (mode === 'thumb') {
    document.body.classList.add('ftai-thumb')
  }

  const stageFrame = document.getElementById('ftai-stage-frame')
  const canvas = document.getElementById('ftai-canvas')
  const overlayCanvas = document.getElementById('ftai-overlay-canvas')
  const hoverBox = document.getElementById('ftai-hover-box')
  const dragBox = document.getElementById('ftai-drag-box')
  const pinsLayer = document.getElementById('ftai-pins-layer')

  let canvasW = query.get('aspect') === '4:3' ? 1440 : 1920
  let canvasH = 1080
  let currentZoom = 1
  let currentSlideId = query.get('slide') || ''
  let currentVersion = Number(query.get('v') || '1') || 1
  let currentDeckCssVersion = -1
  let renderToken = 0
  /** 上一次画出的页：换页时新页淡入，同一页的流式刷新原地替换不闪。 */
  let shownSlideId = ''
  let zoomAnimTimer = 0

  /** 系统开了「减少动态效果」时不播放换页与缩放过渡。 */
  function reducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  }

  let isPresenting = false
  let commentMode = false
  let syncedComments = []
  let activeCommentId = null
  let pendingDraftAnchor = null
  let activeEditingEl = null
  let dragState = null

  /** 与服务端 `text-patch.ts` 100% 同构的可编辑标签与跳过子树规则。 */
  const EDITABLE_TEXT_TAGS = new Set([
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'p', 'li', 'td', 'th', 'blockquote', 'figcaption', 'span', 'div',
  ])
  const SKIP_SUBTREE_TAGS = new Set([
    'aside', 'script', 'style', 'svg', 'canvas', 'noscript', 'template',
  ])
  const SINGLE_LINE_HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

  /** 缓存已加载的同源离线库（如 `/_vendor/echarts.min.js`），避免换页重复下载执行。 */
  const loadedScripts = new Map()

  function postToHost(payload) {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ source: 'ftai-slides-stage', artifactId, mode, ...payload }, targetOrigin)
    }
  }

  function applyCanvasSize() {
    if (mode === 'thumb' || !stageFrame) {
      const availW = window.innerWidth || canvasW
      const availH = window.innerHeight || canvasH
      const scale = Math.max(Math.min(availW / canvasW, availH / canvasH), 0.02)
      const transform = 'translate(-50%, -50%) scale(' + scale + ')'
      canvas.style.width = canvasW + 'px'
      canvas.style.height = canvasH + 'px'
      canvas.style.transform = transform
      if (overlayCanvas) {
        overlayCanvas.style.width = canvasW + 'px'
        overlayCanvas.style.height = canvasH + 'px'
        overlayCanvas.style.transform = transform
      }
      return
    }

    // 舞台模式：宿主 iframe 铺满容器，等比适配与缩放都在舞台内按自身视口计算，
    // 拖动面板时不必等宿主 React 重算尺寸再改 iframe 大小（少一轮跨进程往返）；放大后由 #ftai-viewport 自身滚动。
    const pad = isPresenting ? 0 : 24
    const availW = Math.max(120, (window.innerWidth || canvasW) - pad * 2)
    const availH = Math.max(80, (window.innerHeight || canvasH) - pad * 2)
    const baseScale = Math.min(availW / canvasW, availH / canvasH)
    const effectiveZoom = isPresenting ? 1 : currentZoom
    const scale = Math.max(baseScale * effectiveZoom, 0.02)
    const renderedW = Math.max(120, Math.floor(canvasW * scale))
    const renderedH = Math.max(80, Math.floor(canvasH * scale))

    stageFrame.style.width = renderedW + 'px'
    stageFrame.style.height = renderedH + 'px'

    const transform = 'translate(-50%, -50%) scale(' + scale + ')'
    canvas.style.width = canvasW + 'px'
    canvas.style.height = canvasH + 'px'
    canvas.style.transform = transform
    if (overlayCanvas) {
      overlayCanvas.style.width = canvasW + 'px'
      overlayCanvas.style.height = canvasH + 'px'
      overlayCanvas.style.transform = transform
    }
  }

  function reportDiagnostic(kind, detail) {
    if (mode !== 'stage') return
    postToHost({
      type: 'diagnostic',
      diagnostic: {
        artifactId,
        slideId: currentSlideId || 'unknown',
        kind,
        detail: String(detail).slice(0, 400),
      },
    })
  }

  window.addEventListener('error', (event) => {
    const target = event.target
    if (target && target !== window && target instanceof HTMLElement) {
      const tag = target.tagName.toLowerCase()
      const src = target.getAttribute('src') || target.getAttribute('href') || ''
      if (tag === 'link' && src.startsWith('/project/deck.css')) return
      reportDiagnostic('asset_error', `<${tag}> failed to load: ${src}`)
      return
    }
    reportDiagnostic('script_error', event.message || 'Uncaught script error')
  }, true)

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason instanceof Error ? event.reason.message : String(event.reason)
    reportDiagnostic('script_error', `Unhandled rejection: ${reason}`)
  })

  function ensureDeckCss(version) {
    if (currentDeckCssVersion === version) return
    currentDeckCssVersion = version
    let link = document.getElementById('ftai-deck-css')
    if (!link) {
      link = document.createElement('link')
      link.id = 'ftai-deck-css'
      link.rel = 'stylesheet'
      document.head.appendChild(link)
    }
    link.href = '/project/deck.css?v=' + encodeURIComponent(String(version))
  }

  function loadExternalScript(src) {
    if (loadedScripts.has(src)) return loadedScripts.get(src)
    const promise = new Promise((resolve, reject) => {
      const el = document.createElement('script')
      el.src = src
      el.async = false
      el.onload = () => resolve()
      el.onerror = () => reject(new Error('Failed to load script: ' + src))
      document.head.appendChild(el)
    })
    loadedScripts.set(src, promise)
    return promise
  }

  async function executeSlideScripts(scripts, token) {
    for (const orig of scripts) {
      if (token !== renderToken) return
      const src = orig.getAttribute('src')
      if (src) {
        try {
          await loadExternalScript(src)
        } catch (err) {
          reportDiagnostic('asset_error', err instanceof Error ? err.message : String(err))
        }
        continue
      }
      const code = orig.textContent || ''
      if (!code.trim()) continue
      const runner = document.createElement('script')
      const typeAttr = orig.getAttribute('type')
      if (typeAttr && typeAttr !== 'text/javascript') {
        runner.type = typeAttr
        runner.textContent = code
      } else {
        runner.textContent = `(() => {\n${code}\n})();`
      }
      canvas.appendChild(runner)
    }
  }

  function getFragments() {
    return Array.from(canvas.querySelectorAll('.fragment')).sort((a, b) => {
      const ai = Number(a.getAttribute('data-fragment-index') || 0)
      const bi = Number(b.getAttribute('data-fragment-index') || 0)
      return ai - bi
    })
  }

  function notifyFragmentState() {
    if (mode !== 'stage') return
    const list = getFragments()
    const visibleCount = list.filter((el) => el.classList.contains('visible')).length
    postToHost({
      type: 'fragments',
      slideId: currentSlideId,
      total: list.length,
      visible: visibleCount,
    })
  }

  function checkOverflow(token) {
    if (mode !== 'stage' || token !== renderToken) return
    const section = canvas.querySelector(':scope > section')
    if (!section) return
    const overflowX = Math.round(section.scrollWidth - canvasW)
    const overflowY = Math.round(section.scrollHeight - canvasH)
    if (overflowX > 4 || overflowY > 4) {
      reportDiagnostic('overflow', `scroll=${section.scrollWidth}x${section.scrollHeight} canvas=${canvasW}x${canvasH} (+${Math.max(0, overflowX)}x, +${Math.max(0, overflowY)}y)`)
    }
  }

  /**
   * 在脚本执行前按源码 DOM 树 DFS 顺序标注静态纯文本叶子节点：
   * 脚本动态插入的节点不会带 `data-ftai-text-path`，从而天然禁止误编辑。
   */
  function tagStaticEditableTextNodes(section) {
    if (!section || mode !== 'stage') return
    function walk(parent, prefix) {
      const children = parent.children
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i]
        const tag = child.tagName.toLowerCase()
        if (SKIP_SUBTREE_TAGS.has(tag)) continue
        const path = prefix ? prefix + '/' + String(i) : String(i)
        if (child.children.length === 0) {
          if (EDITABLE_TEXT_TAGS.has(tag) && (child.textContent || '').trim().length > 0) {
            child.setAttribute('data-ftai-text-path', path)
            child.setAttribute('data-ftai-orig-text', child.textContent || '')
          }
        } else {
          walk(child, path)
        }
      }
    }
    walk(section, '')
  }

  // ── 静态文本双击就地编辑 ──────────────────────────────────────────────────

  function finishInlineEdit(commit) {
    const el = activeEditingEl
    if (!el) return
    activeEditingEl = null
    const textPath = el.getAttribute('data-ftai-text-path') || ''
    const origText = el.getAttribute('data-ftai-orig-text') || ''
    el.classList.remove('ftai-inline-editing')
    el.removeAttribute('contenteditable')

    if (!commit) {
      el.textContent = origText
      return
    }

    const nextText = (el.textContent || '').replace(/\r\n/g, '\n')
    if (nextText === origText) return
    el.setAttribute('data-ftai-orig-text', nextText)
    postToHost({
      type: 'text-commit',
      slideId: currentSlideId,
      version: currentVersion,
      textPath,
      newText: nextText,
      expectedText: origText,
    })
  }

  function startInlineEdit(el) {
    if (mode !== 'stage' || isPresenting || commentMode) return
    if (activeEditingEl === el) return
    if (activeEditingEl) finishInlineEdit(true)

    activeEditingEl = el
    el.setAttribute('data-ftai-orig-text', el.textContent || '')
    try {
      el.setAttribute('contenteditable', 'plaintext-only')
      if (el.contentEditable !== 'plaintext-only') {
        el.contentEditable = 'true'
      }
    } catch {
      el.contentEditable = 'true'
    }
    el.classList.add('ftai-inline-editing')
    el.focus()

    // 选中全部文本便于快速改字
    try {
      const range = document.createRange()
      range.selectNodeContents(el)
      const sel = window.getSelection()
      if (sel) {
        sel.removeAllRanges()
        sel.addRange(range)
      }
    } catch {}
  }

  if (mode === 'stage') {
    canvas.addEventListener('dblclick', (event) => {
      if (isPresenting || commentMode) return
      const target = event.target instanceof Element ? event.target.closest('[data-ftai-text-path]') : null
      if (!target || !(target instanceof HTMLElement)) return
      event.preventDefault()
      event.stopPropagation()
      startInlineEdit(target)
    })

    canvas.addEventListener('paste', (event) => {
      if (!activeEditingEl) return
      event.preventDefault()
      const plain = event.clipboardData ? event.clipboardData.getData('text/plain') : ''
      document.execCommand('insertText', false, plain)
    })

    canvas.addEventListener('keydown', (event) => {
      if (!activeEditingEl) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        finishInlineEdit(false)
        return
      }
      const tag = activeEditingEl.tagName.toLowerCase()
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey || SINGLE_LINE_HEADING_TAGS.has(tag))) {
        event.preventDefault()
        event.stopPropagation()
        finishInlineEdit(true)
      }
    })

    canvas.addEventListener('focusout', (event) => {
      if (!activeEditingEl) return
      if (event.target === activeEditingEl) {
        finishInlineEdit(true)
      }
    })
  }

  // ── 批注浮层与元素锚点抓取 ───────────────────────────────────────────────

  function clientToLogical(clientX, clientY) {
    const rect = canvas.getBoundingClientRect()
    if (!rect.width || !rect.height) return { x: 0, y: 0 }
    const x = Math.max(0, Math.min(canvasW, ((clientX - rect.left) / rect.width) * canvasW))
    const y = Math.max(0, Math.min(canvasH, ((clientY - rect.top) / rect.height) * canvasH))
    return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 }
  }

  function rectToLogicalBox(el) {
    const canvasRect = canvas.getBoundingClientRect()
    const elRect = el.getBoundingClientRect()
    if (!canvasRect.width || !canvasRect.height) return null
    const x = ((elRect.left - canvasRect.left) / canvasRect.width) * canvasW
    const y = ((elRect.top - canvasRect.top) / canvasRect.height) * canvasH
    const w = (elRect.width / canvasRect.width) * canvasW
    const h = (elRect.height / canvasRect.height) * canvasH
    if (w <= 0 || h <= 0) return null
    return { x, y, w, h }
  }

  function buildElementSelector(el, section) {
    const parts = []
    let curr = el
    while (curr && curr !== section && curr instanceof Element && parts.length < 5) {
      const tag = curr.tagName.toLowerCase()
      let part = tag
      if (curr.id) {
        part += '#' + curr.id
        parts.unshift(part)
        break
      }
      const classes = Array.from(curr.classList)
        .filter((c) => !c.startsWith('ftai-'))
        .slice(0, 2)
      if (classes.length > 0) {
        part += '.' + classes.join('.')
      }
      const parent = curr.parentElement
      if (parent) {
        const sameTag = Array.from(parent.children).filter((s) => s.tagName === curr.tagName)
        if (sameTag.length > 1) {
          part += ':nth-of-type(' + String(sameTag.indexOf(curr) + 1) + ')'
        }
      }
      parts.unshift(part)
      curr = curr.parentElement
    }
    return parts.join(' > ').slice(0, 200)
  }

  function captureElementSnapshot(el, section) {
    if (!el || !(el instanceof Element)) return undefined
    const tag = el.tagName.toLowerCase()
    const selector = buildElementSelector(el, section)
    const excerpt = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80)
    let outerHtmlSnippet = ''
    try {
      const clone = el.cloneNode(true)
      if (clone instanceof Element) {
        clone.removeAttribute('data-ftai-text-path')
        clone.removeAttribute('data-ftai-orig-text')
        for (const inner of clone.querySelectorAll('[data-ftai-text-path]')) {
          inner.removeAttribute('data-ftai-text-path')
          inner.removeAttribute('data-ftai-orig-text')
        }
        outerHtmlSnippet = clone.outerHTML.replace(/\s+/g, ' ').trim().slice(0, 300)
      }
    } catch {}
    return {
      tag,
      ...(selector ? { selector } : {}),
      ...(excerpt ? { excerpt } : {}),
      ...(outerHtmlSnippet ? { outerHtmlSnippet } : {}),
    }
  }

  function hitSlideElementAt(clientX, clientY) {
    const section = canvas.querySelector(':scope > section')
    if (!section) return null
    const list = document.elementsFromPoint(clientX, clientY)
    for (const el of list) {
      if (!section.contains(el) || el === section) continue
      const tag = el.tagName.toLowerCase()
      if (tag === 'style' || tag === 'script' || tag === 'aside') continue
      return el
    }
    return null
  }

  function collectElementsInLogicalBox(box) {
    const section = canvas.querySelector(':scope > section')
    if (!section) return []
    const candidates = []
    const all = section.querySelectorAll('*')
    for (const el of all) {
      const tag = el.tagName.toLowerCase()
      if (tag === 'style' || tag === 'script' || tag === 'aside') continue
      // 跳过 SVG 内部碎图形，保留整个 <svg> 作为视觉单元
      if (el instanceof SVGElement && tag !== 'svg') continue
      const elBox = rectToLogicalBox(el)
      if (!elBox) continue
      const ix1 = Math.max(box.x, elBox.x)
      const iy1 = Math.max(box.y, elBox.y)
      const ix2 = Math.min(box.x + box.w, elBox.x + elBox.w)
      const iy2 = Math.min(box.y + box.h, elBox.y + elBox.h)
      if (ix2 <= ix1 || iy2 <= iy1) continue
      const overlapArea = (ix2 - ix1) * (iy2 - iy1)
      const elArea = elBox.w * elBox.h
      if (overlapArea / Math.max(elArea, 1) < 0.2 && overlapArea < 1600) continue
      // 优先叶子或独立图表/媒体块，避免选区只命中外层布局容器
      const isLeafOrMedia = el.children.length === 0 || tag === 'svg' || tag === 'canvas' || tag === 'img' || tag === 'table'
      if (!isLeafOrMedia) continue
      candidates.push({ el, overlapArea })
    }
    candidates.sort((a, b) => b.overlapArea - a.overlapArea)
    const snapshots = []
    for (const item of candidates.slice(0, 4)) {
      const snap = captureElementSnapshot(item.el, section)
      if (snap) snapshots.push(snap)
    }
    return snapshots
  }

  function updateHoverBox(el) {
    if (!hoverBox) return
    if (!el || !commentMode || dragState) {
      hoverBox.style.display = 'none'
      return
    }
    const box = rectToLogicalBox(el)
    if (!box) {
      hoverBox.style.display = 'none'
      return
    }
    hoverBox.style.display = 'block'
    hoverBox.style.left = box.x + 'px'
    hoverBox.style.top = box.y + 'px'
    hoverBox.style.width = box.w + 'px'
    hoverBox.style.height = box.h + 'px'
  }

  function renderCommentOverlays() {
    if (!pinsLayer || mode !== 'stage') return
    pinsLayer.innerHTML = ''
    if (isPresenting) return

    const slideComments = syncedComments.filter((c) => c.anchor && c.anchor.slideId === currentSlideId)

    for (const thread of slideComments) {
      const anchor = thread.anchor
      if (anchor.kind === 'point') {
        const pin = document.createElement('button')
        pin.type = 'button'
        pin.className = `ftai-pin status-${thread.status}${thread.id === activeCommentId ? ' is-active' : ''}`
        pin.dataset.commentId = thread.id
        pin.style.left = anchor.x + 'px'
        pin.style.top = anchor.y + 'px'
        pin.textContent = String(thread.number)
        pin.title = `#${thread.number}`
        pin.addEventListener('click', (event) => {
          event.preventDefault()
          event.stopPropagation()
          postToHost({ type: 'comment-pin-click', commentId: thread.id })
        })
        pinsLayer.appendChild(pin)
      } else if (anchor.kind === 'area') {
        const area = document.createElement('div')
        area.className = `ftai-area status-${thread.status}${thread.id === activeCommentId ? ' is-active' : ''}`
        area.dataset.commentId = thread.id
        area.style.left = anchor.x + 'px'
        area.style.top = anchor.y + 'px'
        area.style.width = anchor.w + 'px'
        area.style.height = anchor.h + 'px'
        const badge = document.createElement('span')
        badge.className = 'ftai-area-badge'
        badge.textContent = String(thread.number)
        area.appendChild(badge)
        area.addEventListener('click', (event) => {
          event.preventDefault()
          event.stopPropagation()
          postToHost({ type: 'comment-pin-click', commentId: thread.id })
        })
        pinsLayer.appendChild(area)
      }
    }

    // 正在撰写但尚未保存的新批注临时锚点预览
    if (pendingDraftAnchor && pendingDraftAnchor.slideId === currentSlideId) {
      if (pendingDraftAnchor.kind === 'point') {
        const pin = document.createElement('div')
        pin.className = 'ftai-pin is-pending'
        pin.style.left = pendingDraftAnchor.x + 'px'
        pin.style.top = pendingDraftAnchor.y + 'px'
        pin.textContent = '+'
        pinsLayer.appendChild(pin)
      } else if (pendingDraftAnchor.kind === 'area') {
        const area = document.createElement('div')
        area.className = 'ftai-area is-pending'
        area.style.left = pendingDraftAnchor.x + 'px'
        area.style.top = pendingDraftAnchor.y + 'px'
        area.style.width = pendingDraftAnchor.w + 'px'
        area.style.height = pendingDraftAnchor.h + 'px'
        pinsLayer.appendChild(area)
      }
    }
  }

  function pulseCommentMarker(commentId) {
    if (!pinsLayer || !commentId) return
    const target = pinsLayer.querySelector(`[data-comment-id="${CSS.escape(commentId)}"]`)
    if (!target) return
    target.classList.remove('ftai-pulse')
    // 强制重排以重新触发脉冲动画
    void target.offsetWidth
    target.classList.add('ftai-pulse')
  }

  if (mode === 'stage' && overlayCanvas) {
    overlayCanvas.addEventListener('pointermove', (event) => {
      if (!commentMode) return
      if (dragState) {
        const pt = clientToLogical(event.clientX, event.clientY)
        const x = Math.min(dragState.startX, pt.x)
        const y = Math.min(dragState.startY, pt.y)
        const w = Math.abs(pt.x - dragState.startX)
        const h = Math.abs(pt.y - dragState.startY)
        dragState.curX = pt.x
        dragState.curY = pt.y
        if (w > 12 || h > 12) {
          dragState.isArea = true
          if (hoverBox) hoverBox.style.display = 'none'
          if (dragBox) {
            dragBox.style.display = 'block'
            dragBox.style.left = x + 'px'
            dragBox.style.top = y + 'px'
            dragBox.style.width = w + 'px'
            dragBox.style.height = h + 'px'
          }
        }
        return
      }
      const hit = hitSlideElementAt(event.clientX, event.clientY)
      updateHoverBox(hit)
    })

    overlayCanvas.addEventListener('pointerleave', () => {
      if (!dragState) updateHoverBox(null)
    })

    overlayCanvas.addEventListener('pointerdown', (event) => {
      if (!commentMode || event.button !== 0) return
      // 点击已有图钉/区域框时优先选中该线程，不新建锚点
      if (event.target instanceof Element && event.target.closest('[data-comment-id]')) return
      event.preventDefault()
      const pt = clientToLogical(event.clientX, event.clientY)
      dragState = {
        pointerId: event.pointerId,
        startX: pt.x,
        startY: pt.y,
        curX: pt.x,
        curY: pt.y,
        startClientX: event.clientX,
        startClientY: event.clientY,
        isArea: false,
      }
      try {
        overlayCanvas.setPointerCapture(event.pointerId)
      } catch {}
    })

    overlayCanvas.addEventListener('pointerup', (event) => {
      if (!dragState || event.pointerId !== dragState.pointerId) return
      const state = dragState
      dragState = null
      if (dragBox) dragBox.style.display = 'none'
      try {
        overlayCanvas.releasePointerCapture(event.pointerId)
      } catch {}

      if (!currentSlideId) return
      const section = canvas.querySelector(':scope > section')
      if (state.isArea) {
        const x = Math.round(Math.min(state.startX, state.curX) * 10) / 10
        const y = Math.round(Math.min(state.startY, state.curY) * 10) / 10
        const w = Math.round(Math.abs(state.curX - state.startX) * 10) / 10
        const h = Math.round(Math.abs(state.curY - state.startY) * 10) / 10
        const elements = collectElementsInLogicalBox({ x, y, w, h })
        postToHost({
          type: 'comment-anchor-picked',
          anchor: {
            kind: 'area',
            slideId: currentSlideId,
            x,
            y,
            w,
            h,
            ...(elements.length > 0 ? { elements } : {}),
          },
        })
      } else {
        const hit = hitSlideElementAt(state.startClientX, state.startClientY)
        const element = hit && section ? captureElementSnapshot(hit, section) : undefined
        postToHost({
          type: 'comment-anchor-picked',
          anchor: {
            kind: 'point',
            slideId: currentSlideId,
            x: state.startX,
            y: state.startY,
            ...(element ? { element } : {}),
          },
        })
      }
    })

    overlayCanvas.addEventListener('pointercancel', () => {
      dragState = null
      if (dragBox) dragBox.style.display = 'none'
      updateHoverBox(null)
    })
  }

  async function renderSlide(slideId, version, aspect, revealAllFragments) {
    if (activeEditingEl) finishInlineEdit(false)
    const token = ++renderToken
    currentSlideId = slideId
    currentVersion = version
    if (aspect === '4:3' || aspect === '16:9') {
      canvasW = aspect === '4:3' ? 1440 : 1920
      applyCanvasSize()
    }
    ensureDeckCss(version)

    if (!slideId) {
      canvas.innerHTML = ''
      renderCommentOverlays()
      return
    }

    let html = ''
    try {
      const res = await fetch('/project/slides/' + encodeURIComponent(slideId) + '.html?v=' + encodeURIComponent(String(version)), {
        cache: 'no-store',
      })
      if (!res.ok) {
        if (token === renderToken) {
          canvas.innerHTML = ''
          renderCommentOverlays()
        }
        return
      }
      html = await res.text()
    } catch {
      return
    }
    if (token !== renderToken) return

    const template = document.createElement('template')
    template.innerHTML = html
    const scripts = Array.from(template.content.querySelectorAll('script'))
    for (const s of scripts) s.remove()

    canvas.innerHTML = ''
    canvas.appendChild(template.content)
    if (mode === 'stage' && slideId !== shownSlideId && !reducedMotion() && typeof canvas.animate === 'function') {
      canvas.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' })
    }
    shownSlideId = slideId

    // 先对静态 DOM 标注路径，再执行页面脚本，确保动态生成节点不会被误标为静态可编辑文本
    const rootSection = canvas.querySelector(':scope > section')
    tagStaticEditableTextNodes(rootSection)

    if (mode === 'thumb' || revealAllFragments) {
      for (const el of getFragments()) {
        el.classList.add('visible')
      }
    }

    await executeSlideScripts(scripts, token)
    if (token !== renderToken) return

    renderCommentOverlays()
    notifyFragmentState()
    postToHost({ type: 'rendered', slideId, version })

    if (mode === 'stage') {
      const ready = document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve()
      ready.then(() => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => checkOverflow(token))
        })
      })
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return
    if (expectedHostOrigin && event.origin !== expectedHostOrigin) return
    const msg = event.data
    if (!msg || typeof msg !== 'object') return

    if (msg.type === 'render') {
      void renderSlide(
        typeof msg.slideId === 'string' ? msg.slideId : currentSlideId,
        typeof msg.version === 'number' ? msg.version : currentVersion,
        msg.aspect,
        Boolean(msg.revealAllFragments),
      )
      return
    }

    if (msg.type === 'set-zoom' && mode === 'stage') {
      const nextZoom = Math.max(0.5, Math.min(3, typeof msg.zoom === 'number' && Number.isFinite(msg.zoom) ? msg.zoom : 1))
      // 缩放的那一下才开过渡（见 stage.html 的 .ftai-zoom-anim）；拖动面板引起的尺寸变化仍即时跟随
      if (nextZoom !== currentZoom && !reducedMotion()) {
        document.body.classList.add('ftai-zoom-anim')
        window.clearTimeout(zoomAnimTimer)
        zoomAnimTimer = window.setTimeout(() => document.body.classList.remove('ftai-zoom-anim'), 200)
      }
      currentZoom = nextZoom
      applyCanvasSize()
      return
    }

    if (msg.type === 'set-presentation-mode' && mode === 'stage') {
      isPresenting = Boolean(msg.presenting)
      document.body.classList.toggle('ftai-presenting', isPresenting)
      if (isPresenting && activeEditingEl) finishInlineEdit(false)
      applyCanvasSize()
      renderCommentOverlays()
      return
    }

    if (msg.type === 'set-comment-mode' && mode === 'stage') {
      commentMode = Boolean(msg.enabled)
      document.body.classList.toggle('ftai-comment-mode', commentMode)
      if (commentMode && activeEditingEl) finishInlineEdit(true)
      if (!commentMode) {
        dragState = null
        if (dragBox) dragBox.style.display = 'none'
        updateHoverBox(null)
      }
      return
    }

    if (msg.type === 'sync-comments' && mode === 'stage') {
      syncedComments = Array.isArray(msg.comments) ? msg.comments : []
      activeCommentId = typeof msg.activeCommentId === 'string' ? msg.activeCommentId : null
      pendingDraftAnchor = msg.draftAnchor && typeof msg.draftAnchor === 'object' ? msg.draftAnchor : null
      renderCommentOverlays()
      return
    }

    if (msg.type === 'highlight-comment' && mode === 'stage' && typeof msg.commentId === 'string') {
      activeCommentId = msg.commentId
      renderCommentOverlays()
      pulseCommentMarker(msg.commentId)
      return
    }

    if (msg.type === 'text-revert' && mode === 'stage' && typeof msg.textPath === 'string') {
      const el = canvas.querySelector(`[data-ftai-text-path="${CSS.escape(msg.textPath)}"]`)
      if (el && typeof msg.originalText === 'string') {
        el.textContent = msg.originalText
        el.setAttribute('data-ftai-orig-text', msg.originalText)
      }
      return
    }

    if (msg.type === 'step-fragment' && mode === 'stage') {
      const list = getFragments()
      if (msg.direction === 'next') {
        const nextHidden = list.find((el) => !el.classList.contains('visible'))
        if (nextHidden) {
          nextHidden.classList.add('visible')
          notifyFragmentState()
          postToHost({ type: 'step-result', handled: true, direction: 'next' })
          return
        }
        postToHost({ type: 'step-result', handled: false, direction: 'next' })
      } else if (msg.direction === 'prev') {
        const visible = list.filter((el) => el.classList.contains('visible'))
        if (visible.length > 0) {
          visible[visible.length - 1].classList.remove('visible')
          notifyFragmentState()
          postToHost({ type: 'step-result', handled: true, direction: 'prev' })
          return
        }
        postToHost({ type: 'step-result', handled: false, direction: 'prev' })
      }
    }
  })

  if (mode === 'stage') {
    window.addEventListener('keydown', (event) => {
      // 静态文本内联编辑期间不拦截键盘，避免空格/方向键/快捷键干扰打字；
      // 面板快捷键都是单键，带 ⌘/Ctrl/Alt 的组合留给应用（视图菜单的整窗缩放）与系统（复制、查找）
      if (activeEditingEl || event.metaKey || event.ctrlKey || event.altKey) return
      if (['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown', ' ', 'PageUp', 'PageDown', 'Escape', 'f', 'F', 'c', 'C', '+', '=', '-', '0'].includes(event.key)) {
        event.preventDefault()
        postToHost({ type: 'keydown', key: event.key })
      }
    })

    // 转发触控板捏合缩放与 Ctrl/Cmd + 滚轮给外层舞台，避免浏览器整体缩放或无响应
    window.addEventListener(
      'wheel',
      (event) => {
        if (event.ctrlKey || event.metaKey) {
          event.preventDefault()
          postToHost({ type: 'wheel-zoom', deltaY: event.deltaY })
        }
      },
      { passive: false },
    )
  }

  window.addEventListener('resize', applyCanvasSize)
  applyCanvasSize()
  postToHost({ type: 'ready' })
  if (currentSlideId) {
    void renderSlide(currentSlideId, currentVersion, query.get('aspect') || '16:9', false)
  }
})()
