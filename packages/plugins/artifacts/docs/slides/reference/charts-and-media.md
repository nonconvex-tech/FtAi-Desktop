# Charts, Diagrams, Math & Media Reference

All slides run completely offline inside `ftai-artifact://<id>`. Never link external CDNs. Use the built-in same-origin `/_vendor/` libraries and `/_blob/` uploaded assets.

## 1. ECharts (`/_vendor/echarts.min.js`)

Include the script tag inside the slide `<section>` (the runtime deduplicates and caches it across slides) and initialize your chart in a slide `<script>` block using explicit pixel dimensions:

```html
<section id="revenue-chart" class="slide-body">
  <header class="slide-head">
    <span class="eyebrow">FY26 PERFORMANCE</span>
    <h2>Quarterly Revenue Accelerated +42% YoY</h2>
  </header>
  <div id="rev-chart-box" style="width: 1696px; height: 680px;"></div>
  <script src="/_vendor/echarts.min.js"></script>
  <script>
    const el = document.getElementById('rev-chart-box');
    if (el && window.echarts) {
      const chart = window.echarts.init(el, null, { renderer: 'svg' });
      chart.setOption({
        animation: !window.__FTAI_SLIDES_PRINT__,
        grid: { left: 72, right: 40, top: 48, bottom: 56 },
        xAxis: { type: 'category', data: ['Q1', 'Q2', 'Q3', 'Q4'], axisLabel: { fontSize: 18 } },
        yAxis: { type: 'value', axisLabel: { fontSize: 18 } },
        series: [{ type: 'bar', data: [120, 158, 194, 245], barWidth: 56, itemStyle: { borderRadius: [8, 8, 0, 0] } }],
      });
    }
  </script>
  <aside>Walk through Q4 acceleration driven by enterprise renewals.</aside>
</section>
```

Tips:
- Prefer `{ renderer: 'svg' }` for razor-sharp PDF export and crisp scaling.
- Set `animation: !window.__FTAI_SLIDES_PRINT__` so PDF export captures the final chart state immediately.
- Use unique DOM IDs per slide (e.g. `rev-chart-box`) because `print.html` renders all slides in one document.

## 2. Mermaid Diagrams (`/_vendor/mermaid.min.js`)

```html
<section id="arch" class="slide-body">
  <h2>System Architecture</h2>
  <div id="arch-diagram" style="width: 100%; height: 700px; display: flex; align-items: center; justify-content: center;"></div>
  <script src="/_vendor/mermaid.min.js"></script>
  <script>
    const host = document.getElementById('arch-diagram');
    if (host && window.mermaid) {
      window.mermaid.initialize({ startOnLoad: false, theme: 'neutral', securityLevel: 'strict' });
      window.mermaid.render('arch-svg-1', `
        flowchart LR
          A[Client] --> B[Gateway]
          B --> C[Engine]
      `).then(({ svg }) => { host.innerHTML = svg; });
    }
  </script>
</section>
```

## 3. Math Formulas (`/_vendor/katex.min.js` & `/_vendor/katex.min.css`)

```html
<link rel="stylesheet" href="/_vendor/katex.min.css" />
<div id="formula-1" style="font-size: 36px;"></div>
<script src="/_vendor/katex.min.js"></script>
<script>
  const target = document.getElementById('formula-1');
  if (target && window.katex) {
    window.katex.render('\\text{Sharpe} = \\frac{R_p - R_f}{\\sigma_p}', target, { displayMode: true });
  }
</script>
```

## 4. Uploaded Images & Custom Fonts (`/_blob/...`)

- Call `artifact_upload_asset(id, source_path)` first.
- Use the returned URI directly: `<img src="/_blob/<sha256>.png" alt="..." style="width: 640px; height: 420px; object-fit: cover; border-radius: 16px;" />`.
- Photos should use `object-fit: cover`; UI screenshots and architecture diagrams should use `object-fit: contain`.
- Custom uploaded fonts (`woff2`, `woff`, `ttf`, `otf`) can be declared in `project/deck.css` via `@font-face { font-family: '...'; src: url('/_blob/<sha256>.woff2') format('woff2'); }`.
