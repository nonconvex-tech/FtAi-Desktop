<p align="center">
  <img src="./resources/icons/icon.png" width="112" alt="FtAi Desktop (FtAi-开源金融终端) icon">
</p>

<h1 align="center">FtAi Desktop (FtAi-开源金融终端)</h1>

<p align="center">
  From investment research to development and operations, one desktop agent is all you need<br>
  <a href="https://ftai.chat/desktop/">Website &amp; download</a> · <a href="https://ftai.chat/desktop/docs/getting-started">Docs</a> · <a href="https://ftai.chat/desktop/docs/plugins/">Plugin development</a> · <a href="./CHANGELOG.md">Changelog</a>
</p>

<p align="center"><a href="./README.md">简体中文</a> | English</p>

![FtAi Desktop (FtAi-开源金融终端): from investment research to development and operations, one desktop agent is all you need](./resources/readme/poster-light.webp)

**FtAi Desktop** (**FtAi-开源金融终端**, FtAi Open-Source Financial Terminal) is a full-featured AI agent that runs on your own computer. It reads and writes files, runs commands, and writes code; it connects to professional financial data and draws charts and interactive tools right in the conversation. Investment research, software development, and server operations can all be handed to it.

> The website and docs are currently available in Chinese only.

## Features

### Investment research

- **Visualization**: Ask for a research chart in one sentence. The model generates data charts, diagrams, and interactive tools in its reply (for example, a DCF valuation that recalculates as you drag the inputs, or an industry chain map). Charts can be copied, downloaded, or enlarged in the right-hand panel.
- **Professional data**: Pick data categories under "Data" in the input box and the model queries them as needed. FTShare covers stocks, funds, ETFs, bonds, futures, macro data, and indices; every data source used in an answer is listed under "Sources".
- **Watchlist & market**: Compare several stocks side by side and switch between list, six-grid, and quote-split layouts in one click. The "Market" page shows quotes by overview, indices, and industry & theme indices, and a pinned mini window keeps them in view.

### Work & development

- **Coding**: Open an existing folder or create a project, and let the agent read code, change code, and run tests. Review every change in the review panel, or work in a separate Git worktree.
- **Remote control**: Scan a QR code in WeChat to continue this computer's conversations and handle approvals in the FtAi mini program. Add a Linux server as a remote device and let the agent troubleshoot and fix it directly.
- **Plugin market**: Browse official and community plugins on the "Plugins" page and install them in one click. The plugin interface follows the conventions of DeepSeek Harness (dsh): if you have written a dsh plugin, you already know how to write one for FtAi, and existing plugins are easy to port.
- **ACN knowledge network**: With the official "ACN knowledge network" plugin installed, the agent distills grounded, scoped lessons (Claims) from your work conversations and reuses them in later sessions. Connected to a team service, it can also share and search the team's knowledge.

### More

| Feature | Description |
| --- | --- |
| Skills & MCP | Extend the model with Skill packages and MCP servers, managed in one place in the capability center |
| Sandbox & permission levels | Commands run in a sandbox by default; escalations and risky operations ask for approval according to the level you choose |
| Office documents | Create, read, and edit Word, Excel, and PowerPoint files, and read PDFs |
| Scheduled tasks | Have the agent run tasks on a schedule and notify you when results are ready |
| Built-in browser | Open web pages, read their content, and operate them without switching between apps |
| Linux CLI | Install the `ftai` command line on a server without a desktop and use it remotely from other devices; see [Linux servers](https://ftai.chat/desktop/docs/linux) |

## Download

Download installers from the [website](https://ftai.chat/desktop/):

- macOS 13 or later (Apple silicon); Intel builds are paused
- Windows 10 or later (64-bit)
- Linux servers: install the `ftai` command line; see [Linux servers](https://ftai.chat/desktop/docs/linux)

## Privacy and anonymous usage statistics

You can use FtAi Desktop with your own API key or a local model without signing in. Account statistics miss this usage. Optional anonymous statistics give us a fuller picture of how widely FtAi Desktop is used and help us decide which features to prioritize and where to invest development time.

**Anonymous usage statistics are off by default. FtAi Desktop sends these reports only if you explicitly opt in.**

We count how many installations are active each day and month and how many complete at least one chat, including those used without signing in. We group these counts by edition and sign-in status. A random ID that changes monthly prevents double counting. FtAi uses the app version and operating system type sent with each report only to validate the request.

These reports contain no account ID, chat content, model name, file path, or API key. We keep only aggregate counts over the long term.

Participation is entirely up to you and does not affect any features. You can change your choice at any time under **Settings → General → Privacy**.

Learn more: [What we send, how often, and how long we keep it](./docs/security/privacy-and-credentials.md#匿名活跃统计) (in Chinese).

## Contributing

For the local development environment, common commands, repository layout, and building your own packages, see [CONTRIBUTING.en.md](./CONTRIBUTING.en.md); for development conventions, see [AGENTS.md](./AGENTS.md) (in Chinese); for security vulnerability reporting, see [SECURITY.md](./SECURITY.md).

## License

FtAi Desktop (FtAi-开源金融终端) is licensed under the [Apache License 2.0](./LICENSE) (the plugin SDK packages `@ftai/plugin-sdk` and `@ftai/plugin-host-api` are licensed under MIT). See [NOTICE](./NOTICE) for attribution and third-party license notices.
