---
name: documents
description: Create and edit Word (DOCX), Excel (XLSX), and text documents, read or inspect existing PowerPoint (PPTX) decks (read-only), and read PDFs or delete their pages, with structured operations, visual previews, OCR, and validation.
---

# Documents

- Prefer `read`, `write`, and `edit` for plain text, Markdown, HTML, and code; use `documents_read`, `documents_create`, and `documents_update` for editing existing user-supplied DOCX templates/files and working with XLSX, or `documents_read` / `documents_inspect` / `documents_validate` / `documents_convert` for read-only PPTX and PDF workflows. Use general file/command tools to list, move, or delete files.
- **New Documents (Reports, Memos, Proposals, PRDs, Notes)**: Whenever the user asks to write a new document from scratch (even if they mention Word, PDF, or Markdown), use the Document artifact workflow (`artifact_describe` with `type: "document"` and `artifact_create`) instead of creating a `.docx` via `documents_create` or writing a loose `.md` file; users read, annotate, and export PDF / Word (`.docx`) / Markdown directly from the right panel. Keep using `documents_*` tools when editing an existing user-supplied `.docx` file or template so its styles and tracked changes are preserved.
- **Presentations / Slides**: Never create or edit `.pptx` / `.ppt` files with `documents_create`, `documents_update`, or `documents_batch`. Whenever the user asks to create or revise a presentation, slide deck, or PPT, use the Slides artifact workflow (`artifact_describe` with `type: "slides"` and `artifact_create`). If the user supplies an existing `.pptx` to rework, read it with `documents_read` first and build a Slides artifact from its content.
- Relative paths resolve from the session's working directory. When a write is denied with an escalation prompt, retry once with `sandbox_permissions` and `justification`.
- Use `mode: "visual"` only when the model accepts images; on `visual_unavailable` or unreadable pixels, immediately retry `documents_read` with `mode: "text"` (and `documents_inspect` for Office) instead of stopping or asking the user to inspect. If visual verification is unavailable after an edit, still run `documents_validate` plus structural/text checks and note only that visual checks were unavailable.

## Office workflow (DOCX & XLSX)

1. Before editing, call `documents_read` (`mode: "visual"` when supported) to capture `sha256`, and inspect structure via `documents_inspect` (`outline`, `get`, or `query`).
2. Never guess elements, properties, or paths: query the schema with `documents_help` and confirm live DOM paths with `documents_inspect`.
3. For new DOCX or XLSX files, create the base document with `documents_create` (following its `content` parameter schema), then lay it out with `documents_batch`.
4. Apply edits atomically with `documents_batch` using the latest `expected_sha256`, or use `documents_update` (`replace_text`) for exact whole-document replacement. Declare external media in `assets` and reference it as `asset://<name>`, never as a host path.
5. After editing, run `documents_validate` and inspect every affected page with `documents_read` (`mode: "visual"`). If clipping, overflow, overlap, fonts, formulas, layout, or page counts are off, repeat inspect → batch → validate → visual check.
6. Deliver finished DOCX and XLSX documents with `present`.

### Format notes
- **DOCX**: Check pagination/layout visually; use `documents_inspect` (`annotated`, `forms`, `get`, `query`) for comments, revisions, content controls, and fields.
- **XLSX**: Inspect every worksheet visually (request later `pages` beyond 8); use `get`/`query` for formulas, cached values, and formatting, and `issues` for workbook problems.
- **PPTX (read-only)**: Use `documents_read` (text or visual), `documents_inspect`, `documents_validate`, or `documents_convert` to HTML to inspect existing decks. Do not attempt to create or mutate `.pptx` files.
- Built-in screenshots are cross-platform previews, not native Microsoft Office rendering.

## PDF notes

- `documents_read` (`mode: "text"`) returns the PDF text layer or runs OCR on scanned PDFs when available; pass `pages` for later ranges.
- Use `documents_update` (`delete_pdf_pages`) to remove pages and `documents_convert` to export PDFs to text formats.
