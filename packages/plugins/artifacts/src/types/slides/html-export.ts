import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ArtifactStore } from '../../core/store.ts'
import type { ArtifactHtmlExport } from '../../types.ts'
import { parseDeckJson, resolveOrderedSlides } from './schema.ts'

const VENDOR_FILE_CANDIDATES: Readonly<Record<string, readonly string[]>> = {
  '/_vendor/echarts.min.js': ['dist-electron/mcp-app-vendor/echarts.min.js', 'node_modules/echarts/dist/echarts.min.js'],
  '/_vendor/mermaid.min.js': ['dist-electron/mcp-app-vendor/mermaid.min.js', 'node_modules/mermaid/dist/mermaid.min.js'],
  '/_vendor/katex.min.js': ['dist-electron/mcp-app-vendor/katex.min.js', 'node_modules/katex/dist/katex.min.js'],
  '/_vendor/katex.min.css': ['dist-electron/mcp-app-vendor/katex.min.css', 'node_modules/katex/dist/katex.min.css'],
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/** 防止内联脚本中出现 `</script>` 提前闭合标签。 */
function escapeInlineScript(code: string): string {
  return code.replace(/<\/script/gi, '<\\/script')
}

function readVendorText(uri: string): string | null {
  const candidates = VENDOR_FILE_CANDIDATES[uri]
  if (!candidates) return null
  const pkgRoot = fileURLToPath(new URL('../../../../../..', import.meta.url))
  const bases = [pkgRoot, process.cwd()]
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (typeof resourcesPath === 'string' && resourcesPath) {
    bases.unshift(join(resourcesPath, 'app.asar'))
    bases.unshift(resourcesPath)
  }
  for (const base of bases) {
    for (const rel of candidates) {
      const full = resolve(base, rel)
      if (existsSync(full)) {
        try {
          return readFileSync(full, 'utf8')
        } catch {
          // 继续尝试下一个候选路径
        }
      }
    }
  }
  return null
}

/**
 * 将整个 Slides 产物打包为单文件离线可播 `.html`：
 * - 内联 `deck.css` 与所有幻灯片 `<section>`；
 * - 将实际引用的 `/_blob/...` 图片/字体转为 Base64 `data:` URI；
 * - 将实际用到的 `/_vendor/` 离线图表库按需内联（不膨胀未使用的库体积）；
 * - 附带极简零依赖自适应播放器（键盘翻页、`.fragment` 分步、演讲者备注 `N`、全屏 `F`）。
 */
export function buildStandaloneSlidesHtml(store: ArtifactStore, artifactId: string): ArtifactHtmlExport {
  const { meta, files } = store.readAllProjectFiles(artifactId)
  const deckRaw = files.get('project/deck.json')
  const parsed = deckRaw ? parseDeckJson(deckRaw) : null
  const deck = parsed?.ok ? parsed.deck : null
  const title = deck?.title || meta.title
  const aspect = deck?.aspect ?? '16:9'
  const canvasW = aspect === '4:3' ? 1440 : 1920
  const canvasH = 1080

  const ordered = resolveOrderedSlides(deck, files).filter((item) => item.exists)
  const rawDeckCss = files.get('project/deck.css') ?? ''

  const referencedVendors = new Set<string>()
  const referencedBlobs = new Set<string>()

  const collectRefs = (text: string): void => {
    for (const match of text.matchAll(/\/_vendor\/[A-Za-z0-9._/-]+/g)) {
      referencedVendors.add(match[0]!)
    }
    for (const match of text.matchAll(/\/_blob\/[a-f0-9]{64}\.(?:png|jpg|jpeg|webp|gif|svg|woff2|woff|ttf|otf)/g)) {
      referencedBlobs.add(match[0]!)
    }
  }

  collectRefs(rawDeckCss)
  const slideFragments: Array<{ id: string; html: string }> = []
  for (const item of ordered) {
    const html = files.get(`project/slides/${item.id}.html`) ?? ''
    collectRefs(html)
    slideFragments.push({ id: item.id, html })
  }

  const blobDataUris = new Map<string, string>()
  for (const uri of referencedBlobs) {
    const blob = store.readBlob(artifactId, uri)
    if (!blob) continue
    blobDataUris.set(uri, `data:${blob.mime};base64,${blob.bytes.toString('base64')}`)
  }

  const rewriteBlobs = (text: string): string => {
    let out = text
    for (const [uri, dataUri] of blobDataUris) {
      out = out.replaceAll(uri, dataUri)
    }
    return out
  }

  const inlinedVendorCss: string[] = []
  const inlinedVendorJs: string[] = []
  for (const uri of referencedVendors) {
    const text = readVendorText(uri)
    if (!text) continue
    if (uri.endsWith('.css')) {
      inlinedVendorCss.push(`/* ${uri} */\n${text}`)
    } else if (uri.endsWith('.js')) {
      inlinedVendorJs.push(`/* ${uri} */\n${escapeInlineScript(text)}`)
    }
  }

  // 去掉幻灯片片段里重复指向 `/_vendor/...` 的外链标签（已统一提升到 `<head>` 内联加载）
  const stripVendorTags = (html: string): string =>
    html
      .replace(/<script\b[^>]*\bsrc\s*=\s*["']\/_vendor\/[^"']+["'][^>]*>\s*<\/script>/gi, '')
      .replace(/<link\b[^>]*\bhref\s*=\s*["']\/_vendor\/[^"']+["'][^>]*\/?>/gi, '')

  const deckCss = rewriteBlobs(rawDeckCss)
  const renderedSlides = slideFragments
    .map(
      (slide, index) =>
        `<div class="ftai-slide-slot" data-slide-index="${String(index)}" data-slide-id="${escapeHtmlAttr(slide.id)}">${stripVendorTags(rewriteBlobs(slide.html))}</div>`,
    )
    .join('\n')

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtmlAttr(title)}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: #111318;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Inter", system-ui, sans-serif;
    }
    #ftai-viewport {
      position: fixed;
      inset: 0;
      overflow: hidden;
    }
    #ftai-stage {
      position: absolute;
      left: 50%;
      top: 50%;
      width: ${String(canvasW)}px;
      height: ${String(canvasH)}px;
      transform-origin: center center;
      transform: translate(-50%, -50%) scale(1);
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
      overflow: hidden;
      background: #ffffff;
    }
    .ftai-slide-slot {
      position: absolute;
      inset: 0;
      width: ${String(canvasW)}px;
      height: ${String(canvasH)}px;
      display: none;
    }
    .ftai-slide-slot.active {
      display: block;
    }
    .ftai-slide-slot > section {
      position: relative;
      width: ${String(canvasW)}px;
      height: ${String(canvasH)}px;
      margin: 0;
      overflow: hidden;
    }
    .ftai-slide-slot > section aside {
      display: none !important;
    }
    .fragment { opacity: 0; transition: opacity 220ms ease, transform 220ms ease; }
    .fragment.visible { opacity: 1; }
    #ftai-hud {
      position: fixed;
      right: 20px;
      bottom: 18px;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 12px;
      border-radius: 999px;
      background: rgba(17, 19, 24, 0.72);
      color: #f3f4f6;
      font-size: 13px;
      backdrop-filter: blur(8px);
      z-index: 9999;
      user-select: none;
    }
    #ftai-hud button {
      border: 0;
      background: transparent;
      color: inherit;
      cursor: pointer;
      padding: 2px 6px;
      border-radius: 6px;
      font-size: 13px;
    }
    #ftai-hud button:hover { background: rgba(255, 255, 255, 0.16); }
    #ftai-notes {
      position: fixed;
      left: 20px;
      right: 20px;
      bottom: 64px;
      max-height: 24vh;
      overflow: auto;
      padding: 12px 16px;
      border-radius: 10px;
      background: rgba(17, 19, 24, 0.88);
      color: #f3f4f6;
      font-size: 14px;
      line-height: 1.6;
      white-space: pre-wrap;
      display: none;
      z-index: 9998;
    }
    #ftai-notes.open { display: block; }
    @media print {
      @page { size: ${String(canvasW)}px ${String(canvasH)}px; margin: 0; }
      html, body { width: auto; height: auto; overflow: visible; background: #fff; }
      #ftai-hud, #ftai-notes { display: none !important; }
      #ftai-viewport { position: static; display: block; }
      #ftai-stage { position: static; width: ${String(canvasW)}px; height: auto; transform: none !important; box-shadow: none; overflow: visible; }
      .ftai-slide-slot { position: relative; display: block !important; page-break-after: always; break-after: page; }
      .ftai-slide-slot:last-child { page-break-after: auto; break-after: auto; }
      .fragment { opacity: 1 !important; transform: none !important; }
    }
  </style>
  ${inlinedVendorCss.map((css) => `<style>${css}</style>`).join('\n  ')}
  <style id="ftai-deck-css">${deckCss}</style>
  ${inlinedVendorJs.map((js) => `<script>${js}</script>`).join('\n  ')}
</head>
<body>
  <div id="ftai-viewport">
    <div id="ftai-stage">
      ${renderedSlides}
    </div>
  </div>
  <div id="ftai-notes" aria-live="polite"></div>
  <div id="ftai-hud">
    <button id="ftai-prev" type="button" title="Previous (←)">◀</button>
    <span id="ftai-counter">1 / ${String(Math.max(slideFragments.length, 1))}</span>
    <button id="ftai-next" type="button" title="Next (→)">▶</button>
    <button id="ftai-notes-btn" type="button" title="Speaker Notes (N)">Notes</button>
    <button id="ftai-fs-btn" type="button" title="Fullscreen (F)">⛶</button>
  </div>
  <script>
    (() => {
      const CANVAS_W = ${String(canvasW)};
      const CANVAS_H = ${String(canvasH)};
      const stage = document.getElementById('ftai-stage');
      const slots = Array.from(document.querySelectorAll('.ftai-slide-slot'));
      const counter = document.getElementById('ftai-counter');
      const notesEl = document.getElementById('ftai-notes');
      let current = 0;
      let notesOpen = false;

      function fit() {
        const scale = Math.min(window.innerWidth / CANVAS_W, window.innerHeight / CANVAS_H);
        stage.style.transform = 'translate(-50%, -50%) scale(' + Math.max(scale, 0.05) + ')';
      }

      function fragmentsOf(slot) {
        return Array.from(slot.querySelectorAll('.fragment')).sort((a, b) => {
          const ai = Number(a.getAttribute('data-fragment-index') || 0);
          const bi = Number(b.getAttribute('data-fragment-index') || 0);
          return ai - bi;
        });
      }

      function updateNotes() {
        const slot = slots[current];
        const aside = slot ? slot.querySelector('section > aside, aside') : null;
        const text = aside ? (aside.textContent || '').trim() : '';
        notesEl.textContent = text || '(No speaker notes for this slide)';
        notesEl.classList.toggle('open', notesOpen);
      }

      function show(index, revealAllFragments) {
        if (!slots.length) return;
        current = Math.max(0, Math.min(slots.length - 1, index));
        slots.forEach((slot, i) => {
          slot.classList.toggle('active', i === current);
          if (i === current) {
            fragmentsOf(slot).forEach((el) => el.classList.toggle('visible', Boolean(revealAllFragments)));
          }
        });
        counter.textContent = (current + 1) + ' / ' + slots.length;
        updateNotes();
        window.dispatchEvent(new Event('resize'));
      }

      function next() {
        const slot = slots[current];
        if (!slot) return;
        const hidden = fragmentsOf(slot).find((el) => !el.classList.contains('visible'));
        if (hidden) {
          hidden.classList.add('visible');
          return;
        }
        if (current < slots.length - 1) show(current + 1, false);
      }

      function prev() {
        const slot = slots[current];
        if (!slot) return;
        const visible = fragmentsOf(slot).filter((el) => el.classList.contains('visible'));
        if (visible.length) {
          visible[visible.length - 1].classList.remove('visible');
          return;
        }
        if (current > 0) show(current - 1, true);
      }

      document.getElementById('ftai-prev').addEventListener('click', prev);
      document.getElementById('ftai-next').addEventListener('click', next);
      document.getElementById('ftai-notes-btn').addEventListener('click', () => {
        notesOpen = !notesOpen;
        updateNotes();
      });
      document.getElementById('ftai-fs-btn').addEventListener('click', () => {
        if (!document.fullscreenElement) document.documentElement.requestFullscreen?.();
        else document.exitFullscreen?.();
      });

      window.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === ' ' || e.key === 'PageDown') {
          e.preventDefault();
          next();
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'PageUp') {
          e.preventDefault();
          prev();
        } else if (e.key === 'f' || e.key === 'F') {
          e.preventDefault();
          if (!document.fullscreenElement) document.documentElement.requestFullscreen?.();
          else document.exitFullscreen?.();
        } else if (e.key === 'n' || e.key === 'N') {
          e.preventDefault();
          notesOpen = !notesOpen;
          updateNotes();
        }
      });

      window.addEventListener('resize', fit);
      fit();
      show(0, false);
    })();
  </script>
</body>
</html>`

  return { title, html }
}
