//! 内联可视化四个设计模块（`diagram`、`mockup`、`interactive`、`chart`）的模型按需指南。
//!
//! 只在模型调用 `visualize_read_guide` 时拼成工具结果返回，不常驻系统提示词；其中的 CSS 变量、离线库路径与
//! CSP 白名单域名与 `widget/styles.css`、`widget/runtime.ts` 及插件登记的 `_meta.ui.csp` 严格一一对应。

use std::collections::BTreeSet;

pub const VALID_MODULES: [&str; 4] = ["diagram", "mockup", "interactive", "chart"];

// 仅保留画布尺寸、CSS token、内置离线库与 sendPrompt 约束，避免重复 show_widget 工具参数规则与路由说明
const CORE_PREAMBLE: &str = r#"# FtAi Inline Visualization Core Rules

## Layout & Sandbox Constraints
- Use a single root `<svg viewBox="0 0 W H" ...>...</svg>` or a bare HTML fragment, keeping the extreme top-right corner (`~136px × 44px`) free of primary buttons because the inline hover action bar overlays there.
- Design for the inline chat column (`~680–736px` wide) and avoid nested scrollbars: the inline container auto-fits up to `1440px` tall and scrolls beyond that. Keep default inline layouts compact (`<= 760px` tall when possible) using concise multi-column grids or hover/click details instead of long vertical lists, letting users open the side panel for deeper exploration.

## FtAi Semantic CSS Tokens (Auto-Adaptive Light & Dark)
Never hardcode white (`#fff`) or black (`#000`) page backgrounds. The sandbox sets `data-theme="light" | "dark"` automatically and exposes:
- Typography & Radii: `var(--font-sans)`, `var(--font-mono)`, `var(--radius-sm)` (8px), `var(--radius-md)` (10px), `var(--radius-lg)` (12px), `var(--radius-xl)` (16px).
- Surfaces (inline root background is transparent; cards use layered surfaces):
  - `var(--surface-1)` — primary card surface (pure white in light, `#212121` graphite in dark)
  - `var(--surface-2)` — secondary / subtle container (`#f7f7f8` light, `#282828` dark)
  - `var(--surface-3)` — tertiary pill / header / code well (`#eff0f2` light, `#303030` dark)
- Text & Borders:
  - `var(--text-primary)`, `var(--text-secondary)`, `var(--text-tertiary)`
  - `var(--border)` (hairline card border), `var(--border-strong)`, `var(--border-subtle)`
  - `var(--scrim-hover)`, `var(--scrim-active)` (instant state feedback; do NOT animate hover colors)
- Semantic Accents:
  - `var(--primary)`, `var(--primary-soft)`, `var(--primary-foreground)`
  - `var(--success)`, `var(--success-soft)`
  - `var(--warning)`, `var(--warning-soft)`
  - `var(--danger)`, `var(--danger-soft)`
  - `var(--info)`, `var(--info-soft)`
- 6 Diagram Node Color Ramps (`blue`, `teal`, `purple`, `amber`, `coral`, `slate`):
  - `var(--node-blue-fill)`, `var(--node-blue-stroke)`, `var(--node-blue-text)` (same pattern for `teal`, `purple`, `amber`, `coral`, `slate`)
- 6 Categorical Chart Series Colors:
  - `var(--chart-1)` through `var(--chart-6)`

## Libraries & Sandbox Capabilities
- Bundled offline same-origin assets (prefer these first — zero network latency, works offline):
  - Mermaid: `<script src="/vendor/mermaid.min.js"></script>` (`window.mermaid`)
  - Apache ECharts: `<script src="/vendor/echarts.min.js"></script>` (`window.echarts`)
  - KaTeX: `<link rel="stylesheet" href="/vendor/katex.min.css">` + `<script src="/vendor/katex.min.js"></script>` (`window.katex`)
- Allowlisted HTTPS CDNs when an additional library (e.g., D3, Three.js, Chart.js) is genuinely needed:
  - `https://esm.sh`, `https://cdn.jsdelivr.net`, `https://cdnjs.cloudflare.com`
  - All other external origins, images, and fonts are blocked by CSP.
- Conversation follow-up bridge:
  - Call `window.sendPrompt("...")` from a direct user click handler on interactive buttons or drill-down actions to send a follow-up user message. It only succeeds with transient user activation inside an active click/key event while the session is idle (not during streaming or page load).
"#;

const DIAGRAM_GUIDE: &str = r#"## Module: `diagram` (Architecture, Flowcharts, Sequence & Concept Maps)
- Prefer clean hand-crafted `<svg>` for architecture diagrams, system topologies, state machines, timelines, and annotated flows; use `/vendor/mermaid.min.js` only when dense automatic graph layout (e.g., large sequence or ER diagrams) is clearer.
- Always set `viewBox="0 0 W H"` with `width="100%"` (typically `W` between `680` and `920`) and leave at least `24px` outer padding on all four sides so strokes, shadows, and labels never clip.
- Geometry & spacing:
  - Use rounded rectangles (`rx="10"`) with `stroke-width="1.25"` or `"1.5"`.
  - Pair fill, stroke, and label tokens from the same ramp (e.g., `fill="var(--node-blue-fill)" stroke="var(--node-blue-stroke)"` and `<text fill="var(--node-blue-text)">`). Use at most 3–4 node color ramps per diagram so color encodes category or layer rather than decoration.
  - Size node boxes generously for CJK and English text (`width >= text_chars * 9 + 36` for ASCII, `width >= cjk_chars * 15 + 36` for Chinese; `height >= 44` for single-line, `>= 64` for title + subtitle).
  - Leave `>= 48px` gap between connected ranks so orthogonal or curved connectors and edge labels never collide with boxes.
- Connectors & arrowheads:
  - Define a crisp `<marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 1 1.5 L 8.5 5 L 1 8.5" fill="none" stroke="var(--border-strong)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></marker>`.
  - Route paths around intermediate boxes; place edge labels on a small `<rect fill="var(--surface-1)" rx="4">` backing pill when crossing lines.
- Grouping / swimlanes:
  - Render swimlanes or subsystem boundaries with `fill="var(--surface-2)" stroke="var(--border)" stroke-dasharray="5 4" rx="14"` and a top-left caption in `var(--text-secondary)` (`font-size="12" font-weight="600"`).
"#;

const MOCKUP_GUIDE: &str = r#"## Module: `mockup` (UI Wireframes, Product Prototypes & Component Previews)
- Build realistic, scannable interface previews inside a framed container (`background: var(--surface-1); border: 1px solid var(--border); border-radius: var(--radius-xl); overflow: hidden;`).
- Follow FtAi's restrained desktop aesthetic:
  - Typography hierarchy: page/card title `16px–18px` (`font-weight: 600`), section title `14px` (`font-weight: 600`), body/control text `13px–14px`, auxiliary metadata/badges `12px` in `var(--text-secondary)`. Use `font-variant-numeric: tabular-nums` for numbers, prices, and timestamps.
  - Elevation by surface ramp, not heavy drop shadows: outer frame `var(--surface-1)`, sidebars/toolbars/table headers `var(--surface-2)`, badges/segmented controls/inputs `var(--surface-3)`.
  - Zero hover color transitions: apply `background: var(--scrim-hover)` on `:hover` immediately without `transition: background` or `transition: color`.
- Interactive polish:
  - Make tabs, segmented filters, drawers, and toggles genuinely switchable with small vanilla `<script>` handlers so the user can inspect every state of the proposed UI inline.
  - Populate realistic domain copy in the user's language instead of `Lorem ipsum` or `Item 1 / Item 2`.
"#;

const INTERACTIVE_GUIDE: &str = r#"## Module: `interactive` (Explainers, Calculators, Step-Through Simulators)
- Structure interactive widgets into three clear zones inside a `var(--surface-1)` card (`border: 1px solid var(--border); border-radius: var(--radius-xl); padding: 18px 20px;`):
  1. **Control bar**: sliders (`<input type="range">`), segmented presets, or play/step buttons with live numeric readouts (`var(--font-mono)`, `tabular-nums`).
  2. **Primary stage**: live SVG visualization, canvas, formula breakdown (KaTeX via `/vendor/katex.min.js` + `/vendor/katex.min.css`), or comparison grid that updates synchronously on input.
  3. **Summary strip**: 2–4 KPI callouts in `var(--surface-2)` tiles (`border-radius: var(--radius-md); padding: 10px 12px;`) highlighting computed outcomes.
- Script & layout safety:
  - Scripts run once when streaming finishes; initialize the default state immediately at the end of `<script>` so the widget never appears blank before user interaction.
  - Keep controls and the primary stage compact enough to stay visible together at default state so sliders and outputs can be compared without scrolling.
  - Optionally add concise action chips calling `window.sendPrompt(...)` for natural follow-up explorations.
"#;

const CHART_GUIDE: &str = r#"## Module: `chart` (Data Charts, Dashboards & Quantitative Comparisons)
- Prefer `/vendor/echarts.min.js` (`window.echarts`) for multi-series line, bar, area, candlestick, scatter, heatmap, radar, sankey, or funnel charts; use crisp `<svg>` or HTML bars for compact sparklines and KPI scorecards.
- Always wrap the chart in a `var(--surface-1)` card (`border: 1px solid var(--border); border-radius: var(--radius-xl); padding: 16px 18px;`) with a concise header (metric title + unit/timeframe subtitle in `var(--text-secondary)`) and an explicit chart container height (e.g., `style="width: 100%; height: 340px;"`).
- Theme-adaptive ECharts styling:
  - Read computed CSS tokens from `getComputedStyle(document.documentElement)` (`--text-primary`, `--text-secondary`, `--border`, `--surface-1`, `--surface-2`, `--chart-1` .. `--chart-6`) so axis labels, split lines, legends, and tooltips stay legible in both light and dark themes.
  - `--chart-1` through `--chart-6` resolve to `#rrggbb` hex strings; for translucent area fills pass ECharts `opacity` directly (e.g., `areaStyle: { color: c1, opacity: 0.12 }`) rather than parsing CSS color strings by hand.
  - Re-apply theme colors when `MutationObserver` sees `document.documentElement.dataset.theme` change, and attach `new ResizeObserver(() => chart.resize()).observe(container)` so inline and fullscreen panel transitions resize smoothly.
  - Format axis ticks and tooltip numbers with units (`%`, `$`, `ms`, `K/M/B`) and `grid: { left: 12, right: 16, top: 32, bottom: 12, containLabel: true }` so labels never clip.
"#;

/// 按请求的模块顺序拼出指南，自动去重且只带一份公共前缀。未知模块名返回 `Err`。
pub fn render_guides(modules: &[String]) -> Result<String, String> {
    if modules.is_empty() {
        return Err("at least one module is required".into());
    }
    let mut seen = BTreeSet::new();
    let mut sections = Vec::with_capacity(modules.len() + 1);
    sections.push(CORE_PREAMBLE.trim());
    for raw in modules {
        let name = raw.trim();
        let body = match name {
            "diagram" => DIAGRAM_GUIDE,
            "mockup" => MOCKUP_GUIDE,
            "interactive" => INTERACTIVE_GUIDE,
            "chart" => CHART_GUIDE,
            other => {
                return Err(format!(
                    "unknown module \"{other}\"; expected one of diagram, mockup, interactive, chart"
                ));
            }
        };
        if seen.insert(name) {
            sections.push(body.trim());
        }
    }
    Ok(sections.join("\n\n"))
}
