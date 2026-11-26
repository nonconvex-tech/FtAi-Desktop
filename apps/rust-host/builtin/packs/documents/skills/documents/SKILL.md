---
name: documents
description: Create, read, and edit Word, Excel, PowerPoint, and text documents, and read PDFs or delete their pages, with built-in structured operations, visual previews, OCR, and validation.
---

# Documents

- Prefer `read`, `write`, and `edit` for plain text, Markdown, HTML, and code; use `documents_read`, `documents_create`, and `documents_update` for DOCX, XLSX, PPTX, PDF, or `documents_convert` workflows. Use general file/command tools to list, move, or delete files.
- Relative paths resolve from the session's working directory. When a write is denied with an escalation prompt, retry once with `sandbox_permissions` and `justification`.
- Use `mode: "visual"` only when the model accepts images; on `visual_unavailable` or unreadable pixels, immediately retry `documents_read` with `mode: "text"` (and `documents_inspect` for Office) instead of stopping or asking the user to inspect. If visual verification is unavailable after an edit, still run `documents_validate` plus structural/text checks and note only that visual checks were unavailable.

## Office workflow

1. Before editing, call `documents_read` (`mode: "visual"` when supported) to capture `sha256`, and inspect structure via `documents_inspect` (`outline`, `get`, or `query`).
2. Never guess elements, properties, or paths: query the schema with `documents_help` and confirm live DOM paths with `documents_inspect`.
3. For new files, create the base document with `documents_create` (following its `content` parameter schema), then lay it out with `documents_batch`.
4. Apply edits atomically with `documents_batch` using the latest `expected_sha256`, or use `documents_update` (`replace_text`) for exact whole-document replacement. Declare external media in `assets` and reference it as `asset://<name>`, never as a host path.
5. After editing, run `documents_validate` and inspect every affected page with `documents_read` (`mode: "visual"`). If clipping, overflow, overlap, fonts, formulas, layout, or page counts are off, repeat inspect → batch → validate → visual check.
6. Deliver finished documents with `present`.

### Format notes
- **DOCX**: Check pagination/layout visually; use `documents_inspect` (`annotated`, `forms`, `get`, `query`) for comments, revisions, content controls, and fields.
- **XLSX**: Inspect every worksheet visually (request later `pages` beyond 8); use `get`/`query` for formulas, cached values, and formatting, and `issues` for workbook problems.
- **PPTX**: Inspect every slide visually; check masters, layouts, notes, shapes, and animations structurally.
- Built-in screenshots are cross-platform previews, not native Microsoft Office rendering.

## PDF notes

- `documents_read` (`mode: "text"`) returns the PDF text layer or runs OCR on scanned PDFs when available; pass `pages` for later ranges.
- Use `documents_update` (`delete_pdf_pages`) to remove pages and `documents_convert` to export PDFs to text formats.
