# Rich Blocks, Charts, Formulas & Pagination

The `document` runtime supports standard GFM Markdown plus the following offline blocks, all rendered in the viewer and preserved in PDF / Word (`.docx`) / Markdown exports.

## 1. ECharts Data Visualizations

Use a fenced `echarts` block containing a valid JSON ECharts option object (no JS functions or comments — pure JSON):

````markdown
```echarts
{
  "title": { "text": "Quarterly Revenue (RMB 100M)", "left": "center", "textStyle": { "fontSize": 14 } },
  "tooltip": { "trigger": "axis" },
  "grid": { "left": 48, "right": 24, "top": 48, "bottom": 36 },
  "xAxis": { "type": "category", "data": ["Q1", "Q2", "Q3", "Q4"] },
  "yAxis": { "type": "value" },
  "series": [
    { "name": "Revenue", "type": "bar", "data": [1.2, 1.58, 1.94, 2.45], "itemStyle": { "color": "#1d4ed8", "borderRadius": [4, 4, 0, 0] } }
  ]
}
```
````

## 2. Mermaid Diagrams

````markdown
```mermaid
flowchart LR
  A[Data Ingestion] --> B[Model Scoring]
  B --> C[Risk Review]
  C --> D[Final Allocation]
```
````

## 3. KPI Metric Cards

Use `:::kpi` with either a JSON array or pipe-separated lines (`Label | Value | Delta`):

```markdown
:::kpi
Annual Revenue | ¥7.17B | +38.2% YoY
Q4 Revenue | ¥2.45B | +26.3% QoQ
Gross Margin | 41.5% | +2.1pp
Net Retention | 118% | Industry top quartile
:::
```

## 4. Callout Boxes

Variants: `info`, `tip`, `warning`, `danger`.

```markdown
:::callout[warning] Key Risk Factor
Channel expansion in lower-tier cities may temporarily compress operating margin by 1–2pp in H1.
:::
```

## 5. Math Formulas (KaTeX)

- Inline math: `$NPV = \sum_{t=1}^{n} \frac{CF_t}{(1+r)^t}$`
- Display math:
  ```markdown
  $$
  \text{WACC} = \frac{E}{V} R_e + \frac{D}{V} R_d (1 - T_c)
  $$
  ```

## 6. Explicit Page Breaks (PDF & DOCX)

Place `<!-- pagebreak -->` on its own line between sections when you want a guaranteed page break in PDF and Word exports.
