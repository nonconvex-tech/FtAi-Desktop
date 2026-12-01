# Document Artifact Authoring Guide

Use the `document` artifact type for any new long-form or structured written deliverable: reports, research memos, business proposals, PRDs, meeting notes, essays, plans, or draft contracts — even if the user mentions Word, PDF, or Markdown. The app renders it in the right panel with live outline navigation, inline text-quote comments, block editing, and one-click export to **PDF**, **Word (`.docx`)**, and **Markdown (`.md`)**.

> Exception: If the user supplies an **existing `.docx` template or Word file** to fill, preserve styles, or edit tracked changes in place, keep using the `documents_*` tools instead.

## File Contract (write only under `project/`)

- **`project/doc.json`** (required index):
  ```json
  {
    "v": 1,
    "title": "Q4 Cloud Business Review",
    "subtitle": "Financial Performance & 2027 Action Plan",
    "author": "Strategy Research",
    "date": "2026-12-01",
    "theme": "research",
    "paper": "a4",
    "toc": true,
    "cover": false,
    "pageNumbers": true,
    "order": ["summary", "financials", "outlook"]
  }
  ```
  - `theme`: `"research"` (default, deep blue analytical style) | `"business"` (teal executive report) | `"editorial"` (serif long-form essay) | `"minimal"` (clean technical/PRD style).
  - `paper`: `"a4"` (default) | `"letter"`.
  - `cover`: set `true` for formal multi-section reports that benefit from a dedicated cover page in PDF/DOCX export.
  - `order`: section IDs matching `^[A-Za-z0-9_-]{1,64}$`. Short memos can use a single section `["body"]`; longer reports should split into 3–6 logical chapters so revisions only touch one file.
- **`project/sections/<id>.md`** (one Markdown file per section):
  - Clean GFM Markdown: headings (`#`–`####`), paragraphs, lists, tables, blockquotes, code blocks, inline/block KaTeX math (`$...$` / `$$...$$`).
  - Rich blocks: ```` ```echarts ```` (JSON option), ```` ```mermaid ```` (diagrams), `:::callout[info|tip|warning|danger] Title`, `:::kpi` (metric cards), and `<!-- pagebreak -->`. See `reference/blocks-and-charts.md`.
  - Images: upload local images first with `artifact_upload_asset` and reference the returned `/_blob/<sha256>.<ext>` URI. Never embed external `http(s)://` images (normal Markdown links `[text](https://...)` are allowed).
- **`project/doc.css`** (optional): minor CSS variable overrides only when a custom brand accent is requested.

## Authoring Workflow (Progressive Delivery)

1. Call `artifact_create(type: "document", title)` — the right panel opens immediately so the user sees progress.
2. If you need local images, upload them via `artifact_upload_asset` first.
3. First `artifact_write`: submit `project/doc.json` plus the first section (`project/sections/<first>.md`) so the document title, outline, and opening section appear within seconds.
4. Write remaining sections in 1–2 `artifact_write` batches (always passing the latest `base_version`).
5. Do not write duplicate `.md`, `.docx`, or `.pdf` files to the user's workspace unless they explicitly ask for a workspace file copy.

## Resolving Review Comments

When the user sends comments from the document panel:
1. Call `artifact_comments_list(id)` to inspect open threads (each thread carries `sectionId`, quoted text with surrounding context, or section anchor).
2. Call `artifact_read` for only the affected `project/sections/<id>.md` files (and `project/doc.json` if structure/metadata changes).
3. Apply targeted edits with `artifact_write` using the latest `base_version`.
4. Immediately call `artifact_comment_reply(id, comment_id, body, resolve: true)` for every addressed thread (or `resolve: false` if clarification is needed).
