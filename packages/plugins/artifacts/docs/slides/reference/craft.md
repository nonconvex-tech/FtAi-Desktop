# Presentation Craft & Typography Reference

## 1. Canvas Budget (1920×1080)

- Treat `padding: 88px 112px` as your safe content frame (`1696×904` usable interior).
- Keep footers (page number / source caption) in a single crisp row near the bottom (`bottom: 40px`) and avoid stacking text past `y = 980px`.
- Target ~65–75% visual fill so slides breathe cleanly; whitespace signals confidence and hierarchy.

## 2. Type Scale & CJK / Latin Harmony

Define a consistent 5-step scale in `project/deck.css`:
- Cover Display: `72px–88px`, `font-weight: 700`, `line-height: 1.12`
- Slide Title (`h2`): `44px–52px`, `font-weight: 700`, `line-height: 1.2`
- Card / Block Title (`h3`): `26px–30px`, `font-weight: 600`, `line-height: 1.3`
- Body Text (`p`, `li`): `22px–26px`, `line-height: 1.55` (never smaller than `18px`)
- Eyebrow / Caption / Footnote: `16px–18px`, `letter-spacing: 0.04em`

Cross-platform font stack (macOS + Windows offline consistency):
```css
--font-sans: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Inter", -apple-system, BlinkMacSystemFont, sans-serif;
--font-mono: "JetBrains Mono", "SFMono-Regular", Consolas, Menlo, monospace;
```

## 3. Color Discipline

- Pick one cohesive palette in `:root` in `project/deck.css`:
  - **Editorial Light**: `#F7F6F2` canvas, `#FFFFFF` card surface, `#14181F` ink, `#556070` muted ink, plus 1–2 purposeful accents (e.g. `#1D4ED8` cobalt + `#D97706` amber).
  - **Executive Dark**: `#0E131D` canvas, `#171F2E` surface, `#F4F6FA` ink, `#9AA6BA` muted ink, plus crisp luminous accents (`#38BDF8`, `#34D399`).
- Maintain ≥ 4.5:1 text contrast on body copy. Never rely solely on red vs. green for data series; vary lightness and shape too.

## 4. Layout Variety Across a Deck

Avoid repeating the same 3-bullet layout across consecutive slides. Mix purposeful structures:
1. **Cover**: Bold headline, concise subtitle, metadata bar, subtle geometric/SVG motif.
2. **Hero Metric / KPI Strip**: 3–4 oversized numbers (`64px–76px` `font-variant-numeric: tabular-nums`) with compact delta badges and one takeaway headline.
3. **Asymmetric Split (40/60)**: Left narrative thesis + right ECharts/SVG visual.
4. **Comparison Matrix / Table**: Clean horizontal hairlines, highlighted recommended column.
5. **Process / Timeline**: Numbered milestone cards connected by clean SVG arrows.
6. **Closing / Call to Action**: Clear next steps with owners and dates.

## 5. PDF Print & Export Readiness

- Every slide's static CSS state should represent the finished composition (for animations, start from `@keyframes` `from` and settle into the base rule).
- Never depend on `:hover` states to reveal critical information.
- Always guard chart animations with `animation: !window.__FTAI_SLIDES_PRINT__`.
