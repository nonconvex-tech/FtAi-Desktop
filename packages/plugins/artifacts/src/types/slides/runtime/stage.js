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

  const canvas = document.getElementById('ftai-canvas')
  let canvasW = query.get('aspect') === '4:3' ? 1440 : 1920
  let canvasH = 1080
  let currentSlideId = query.get('slide') || ''
  let currentVersion = Number(query.get('v') || '1') || 1
  let currentDeckCssVersion = -1
  let renderToken = 0

  /** 缓存已加载的同源离线库（如 /_vendor/echarts.min.js），避免换页重复下载执行。 */
  const loadedScripts = new Map()

  function postToHost(payload) {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ source: 'ftai-slides-stage', artifactId, mode, ...payload }, targetOrigin)
    }
  }

  function applyCanvasSize() {
    canvas.style.width = canvasW + 'px'
    canvas.style.height = canvasH + 'px'
    const availW = window.innerWidth || canvasW
    const availH = window.innerHeight || canvasH
    const scale = Math.min(availW / canvasW, availH / canvasH)
    canvas.style.transform = 'translate(-50%, -50%) scale(' + Math.max(scale, 0.02) + ')'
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
    // 捕获阶段监听 <img>/<script>/<link> 资源加载失败
    const target = event.target
    if (target && target !== window && target instanceof HTMLElement) {
      const tag = target.tagName.toLowerCase()
      const src = target.getAttribute('src') || target.getAttribute('href') || ''
      // deck.css 是可选文件，缺失不视作故障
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

  /**
   * 按文档顺序激活幻灯片片段内的脚本：
   * - 同源外链脚本（如 `/_vendor/echarts.min.js`）按需加载并去重缓存；
   * - 内联脚本使用独立 IIFE 包裹执行，防止换页时 `const`/`let` 顶层重定义冲突。
   */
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

  async function renderSlide(slideId, version, aspect, revealAllFragments) {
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
      return
    }

    let html = ''
    try {
      const res = await fetch('/project/slides/' + encodeURIComponent(slideId) + '.html?v=' + encodeURIComponent(String(version)), {
        cache: 'no-store',
      })
      if (!res.ok) {
        if (token === renderToken) canvas.innerHTML = ''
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

    if (mode === 'thumb' || revealAllFragments) {
      for (const el of getFragments()) {
        el.classList.add('visible')
      }
    }

    await executeSlideScripts(scripts, token)
    if (token !== renderToken) return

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
      if (['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown', ' ', 'PageUp', 'PageDown', 'Escape', 'f', 'F', '+', '=', '-', '0'].includes(event.key)) {
        event.preventDefault()
        postToHost({
          type: 'keydown',
          key: event.key,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
        })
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
