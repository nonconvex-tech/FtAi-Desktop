---
name: plugin-dev
description: Create, change, debug, and test FtAi Desktop plugins (npm packages with a Node.js host half and a React UI half), and try them in this FtAi app. Use when the user wants to build a new FtAi plugin, modify or fix one, port a DeepSeek Harness plugin, or install a plugin under development to test it.
metadata:
  short-description: Develop and debug FtAi plugins
---

# FtAi Plugin Development

Build FtAi Desktop plugins and test them in this running app.

## Documentation

`references/docs/` holds the plugin docs for this app version (in Chinese). Start with `references/docs/index.md` and read only what the task needs:

| Task | Read |
|---|---|
| Project layout and first build | `quickstart.md` |
| Testing in this app | `develop.md` |
| Model tools, system prompts, tool hooks, sessions, other `ctx` services | `host.md`, `reference/host-services.md` |
| Pages, settings, cards, commands | `ui.md`, `reference/slots.md`, `reference/app-api.md` |
| Calls between the UI half and the host half | `remote.md` |
| Sensitive APIs and `ftai.capabilities` | `capabilities.md` |
| `package.json` fields | `reference/manifest.md` |
| SDK commands, contract versions | `reference/sdk.md`, `reference/compatibility.md` |
| Error messages | `troubleshooting.md` |
| Publishing | `publish.md` |
| Porting a DeepSeek Harness plugin | `deepseek-harness.md`, `porting.md` |

Follow the coding rules and the acceptance checklist in `agents.md`. The exact API is in the SDK's type declarations (`node_modules/@ftai/plugin-sdk/lib/*.d.ts`); trust them when they differ from the docs.

## Workflow

1. If the task will install a plugin into this app (build and try one, or change and reinstall one), first load the plugin-dev tools with `tool_search` and call `plugin_dev_authorize`, before writing any code, so the user can confirm while still at the computer. It waits for the answer and returns at once if this conversation is already allowed. If the user declines, do not install; finish what needs no install and tell the user. After a decline, skip this step for the rest of the conversation unless the user asks you to install. Skip this step for questions, or for a plugin that will only be published.
2. Start a new plugin with `npx --package=@ftai/plugin-sdk@2 ftai-create-plugin <dir> --name <package> --id <id>`, then run `pnpm install`. Both need Node.js 22, pnpm, and network access. For an existing plugin, read its `AGENTS.md` or `DEVELOPMENT.md` first.
3. Make the change. Prefix tool names, card languages, and remote namespaces with the plugin id, and provide zh-CN and en-US UI text.
4. Run `pnpm build` until it passes, then `pnpm pack` to produce the `.tgz`.
5. Call `plugin_dev_install` with the `.tgz` path. If step 1 was skipped, it asks the user first.
6. Read the result. When `loaded` is false, read `failure.message`; `plugin_dev_status` also returns `recentLog`, the plugin process's recent log lines (shared by all plugins, so look for your plugin's name). Fix the code and repeat from step 4. Reinstalling the same version replaces the previous build.
7. Test the host half by loading the plugin's own tools with `tool_search` and calling them. You cannot see the UI half: ask the user to check it and tell them where it appears.
8. When the work is done, point the user to `publish.md`. Call `plugin_dev_uninstall` only when the user no longer needs the plugin in this app.

## Notes

- `dev_quarantined`: the plugin made the plugin process fail to start, so it is no longer loaded. The reason is in `failure.message`. Fix it and reinstall to lift the quarantine.
- `dev_name_taken`: an installed plugin already uses this package name. Ask the user to uninstall it, or rename the package.
- Installing restarts the plugin process. Calls to other plugins' tools that are running at that moment are cancelled, so do not install while such calls are running.
