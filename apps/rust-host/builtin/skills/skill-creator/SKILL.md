---
name: skill-creator
description: Guide for creating effective skills. This skill should be used when users want to create a new skill (or update an existing skill) that extends FtAi's capabilities with specialized knowledge, workflows, or tool integrations.
metadata:
  short-description: Create or update a skill
---

# Skill Creator

Create modular, self-contained skill folders that equip FtAi with procedural workflows, domain expertise, tool integrations, and bundled resources.

## Core Principles

### Concise is Key

The context window is a shared resource. Assume FtAi is already capable: include only non-obvious knowledge, workflows, and constraints, and prefer concise examples over verbose prose.

### Set Appropriate Degrees of Freedom

Match instruction specificity to task fragility:
- **High freedom (text guidance)**: Multiple valid approaches or context-dependent heuristics.
- **Medium freedom (pseudocode or parameterized scripts)**: Preferred pattern with acceptable variation.
- **Low freedom (exact scripts, strict steps)**: Fragile, error-prone, or strictly ordered operations.

### Progressive Disclosure

Skills load in three levels:
1. **Metadata (`name` + `description`)** — Always in the skill catalog (`description` is truncated at 500 characters).
2. **SKILL.md body** — Loaded only after the skill triggers (keep under 500 lines and under 5,000 words).
3. **Bundled resources (`scripts/`, `references/`, `assets/`)** — Loaded or executed only on demand.

Patterns for keeping `SKILL.md` lean:
- **High-level guide with references**: Keep quick start and core workflow in `SKILL.md`; link to `FORMS.md`, `REFERENCE.md`, or `EXAMPLES.md` for details.
- **Domain or variant split**: Organize multi-domain (`references/finance.md`, `references/sales.md`) or multi-provider (`references/aws.md`, `references/gcp.md`) skills into separate reference files so FtAi loads only what applies.
- **Conditional details**: Show the common path in `SKILL.md` and link to separate files for specialized workflows.

Guidelines:
- Keep references one level deep, linked directly from `SKILL.md`.
- Add a table of contents at the top of reference files longer than 100 lines.
- Avoid duplicating the same details across `SKILL.md` and `references/`.
- Do not add extraneous docs (`README.md`, `INSTALLATION_GUIDE.md`, `QUICK_REFERENCE.md`, `CHANGELOG.md`).

## Anatomy of a Skill

```text
skill-name/
├── SKILL.md (required: YAML frontmatter + Markdown body)
├── agents/ (recommended)
│   └── ftai.yaml (UI metadata for skill lists and chips)
└── Bundled Resources (optional)
    ├── scripts/    (executable Python/Bash/etc. for deterministic or repeated tasks)
    ├── references/ (domain docs, schemas, policies loaded into context as needed)
    └── assets/     (templates, icons, fonts, boilerplate used in final outputs)
```

### YAML Frontmatter (`SKILL.md`)

`SKILL.md` starts with YAML frontmatter:
- **`name`** (required): Lowercase letters, digits, and hyphens only (`^[a-z0-9-]+$`), no leading, trailing, or consecutive hyphens, under 64 characters, matching the skill folder name.
- **`description`** (required): Primary trigger used by FtAi to decide when to load the skill. State both what the skill does and specific triggers/contexts for using it (do not put "When to Use" sections in the body, which loads only after triggering). Must be **under 500 characters** (the skill catalog truncates longer descriptions) and must not contain `<` or `>`.
  - Example (`docx`): `"Create, edit, and analyze Word (.docx) documents with tracked changes, comments, formatting preservation, and text extraction. Use when creating, modifying, reviewing, or extracting content from .docx files."`
- **Optional fields accepted by `scripts/quick_validate.py`**: `license`, `allowed-tools`, and `metadata` (for example `metadata.short-description`). Do not add other top-level frontmatter fields (such as `disable-model-invocation`, `user-invocable`, or `whenToUse`): `quick_validate.py` rejects unexpected keys. Control implicit invocation in `agents/ftai.yaml` via `policy.allow_implicit_invocation`.

### UI Metadata (`agents/ftai.yaml`)

`agents/ftai.yaml` holds optional UI settings (`interface.display_name`, `interface.short_description`, and `policy.allow_implicit_invocation`). Read `references/ftai_yaml.md` for field rules and constraints before generating values.
- Derive human-facing `display_name` and `short_description` from the skill and pass them via `--interface key=value` to `init_skill.py` or `scripts/generate_ftai_yaml.py`.
- When updating an existing skill, verify `agents/ftai.yaml` still matches `SKILL.md` and regenerate if stale.

## Skill Creation Process

Follow these steps in order unless a step clearly does not apply (skip Step 3 for existing skills):

### Naming

Prefer short, verb-led hyphen-case names (e.g., `plan-mode`), namespaced by tool when helpful (`gh-address-comments`), matching the folder name.

### Step 1: Understand Concrete Examples

Gather concrete usage examples and trigger phrases (from the user or validated examples) without overwhelming the user with too many questions at once. Also confirm where to create the skill; if unspecified, place it in `$FTAI_HOME/skills` (falling back to `~/.ftai/skills`) for automatic discovery.

### Step 2: Plan Reusable Contents

Analyze each example for what would otherwise be rewritten or re-discovered every time:
- Repeated deterministic logic (`scripts/rotate_pdf.py`) → `scripts/`
- Schemas, APIs, or policies (`references/schema.md`) → `references/`
- Output templates or boilerplate (`assets/hello-world/`) → `assets/`

### Step 3: Initialize the Skill

Run all helper scripts with Python 3 from this skill's base directory: `python3 scripts/<name>.py` with `bash` on macOS/Linux, or `python scripts\<name>.py` with `pwsh` on Windows. `quick_validate.py` and `generate_ftai_yaml.py` require PyYAML; if `import yaml` fails, tell the user and ask before installing it.

Default skills directory:
- bash: `"${FTAI_HOME:-$HOME/.ftai}/skills"`
- Windows (`pwsh`): `(Join-Path ($env:FTAI_HOME ?? "$HOME\.ftai") "skills")`

Examples (bash; substitute `python scripts\...` and the `pwsh` path above on Windows):

```bash
python3 scripts/init_skill.py <skill-name> --path "${FTAI_HOME:-$HOME/.ftai}/skills" [--resources scripts,references,assets] [--examples] [--interface key=value]
python3 scripts/generate_ftai_yaml.py <path/to/skill-folder> --interface key=value
```

`init_skill.py` creates the folder, `SKILL.md` template, `agents/ftai.yaml`, and optional resource directories/examples. Replace or delete placeholder files from `--examples`, and create only resource directories the skill actually needs.

### Step 4: Implement Resources and Edit `SKILL.md`

1. Build `scripts/`, `references/`, and `assets/` first (collecting any user-supplied templates/docs as needed). Test added scripts by running them (or a representative sample when many are similar).
2. Write the `SKILL.md` body in imperative/infinitive form for another FtAi instance, focusing on non-obvious workflows, edge cases, and clear pointers to bundled resources.

### Step 5: Validate the Skill

Run validation before finishing and fix any reported issues:

```bash
python3 scripts/quick_validate.py <path/to/skill-folder>
```

On Windows (`pwsh`), run `python scripts\quick_validate.py <path\to\skill-folder>`.

### Step 6: Iterate

User testing often happens right after using a skill, with fresh context on how it performed. When struggles or user feedback surface:
1. Identify which instructions or resources caused friction.
2. Update `SKILL.md` or bundled resources and re-run `quick_validate.py` / scripts.
3. For substantial or tricky revisions, forward-test the updated skill on realistic tasks.

## Forward-testing

Use subagents to stress-test a complex or substantially revised skill on realistic tasks when new subagents can be started. Treat each subagent as a blind evaluation surface rather than a reviewer:
- **Never tell the subagent it is testing a skill.** Invoke it as a user task:
  - Good: `Use the skill-x skill (/path/to/skill-x/SKILL.md) to solve problem y`
  - Bad: `Review the skill at /path/to/skill-x; pretend a user asks you to...`
- **Isolation**: Use fresh subagents without `subagent_fork` for independent passes so no prior reasoning leaks in.
- **Minimal raw inputs**: Pass only raw artifacts (example prompts, outputs, diffs, logs, traces) with minimum task-local context. Never include expected answers, suspected bugs, intended fixes, or your own conclusions unless validation explicitly requires them.
- **Approval before risky runs**: Err on the side of forward-testing, but first ask the user for a yes/no decision and any suggested modifications if testing could take a long time, require extra user approvals, or modify live production systems (show your proposed prompt).
- **Clean iterations**: Rebuild context from source artifacts after each revision, inspect the subagent's output, reasoning, and emitted files, and clean up disk artifacts between runs to avoid cross-pass contamination.

If forward-testing succeeds only when subagents see leaked context, tighten the skill or test setup before trusting the result.
