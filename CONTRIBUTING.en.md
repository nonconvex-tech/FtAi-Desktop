# Contributing to FtAi Desktop (FtAi-开源金融终端)

[简体中文](./CONTRIBUTING.md) | English

This guide covers the local development environment, common commands, repository layout, building your own packages, and the contribution sign-off for **FtAi Desktop** (**FtAi-开源金融终端**). For the product overview, see the [README](./README.en.md).

## Local development

The app consists of an **Electron shell and a Rust host**. Features live in the host's plugins: core plugins are written in Rust and compiled into the host, and the rest are TS plugins running in a plugin process started by the host. The UI uses React 18, TypeScript, and Vite, and is loaded by the page's boot shell according to the boot graph provided by the host.

Before developing or building, install:

- macOS: Xcode Command Line Tools; Windows: C++ Build Tools; Linux: a C/C++ toolchain and lld (`.cargo/config.toml` links Linux targets with `-fuse-ld=lld`)
- Node.js 22.18 or later
- Corepack, which prepares the pnpm version set in `packageManager` in `package.json`
- Rust via rustup: `pnpm dev:electron` and packaging compile the Rust host (`apps/rust-host/`), and macOS packaging also compiles the Chrome native messaging host (`apps/browser-host/`) and the computer use helper (`apps/computer-use/`). Each Cargo workspace pins its toolchain in its own `rust-toolchain.toml`, which rustup installs on the first build. On Windows, Rust uses the default MSVC toolchain with the linker from the C++ Build Tools above

From the repository root, run:

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm dev:electron
```

In development, the Electron main process restarts on change and the UI updates in place: the UI is rebuilt continuously in development mode and swapped in by the boot shell without reloading the page. The Rust host, TS plugins, and boot shell are built only at startup, so rerun the command after changing them. Extra command-line arguments are passed to Electron as is (for example `--user-data-dir=<dir>`). Service URLs have defaults; to switch environments, copy `.env.example` to `.env.local` and edit it.

## Common commands

| Command | Purpose |
| --- | --- |
| `pnpm dev:electron` | Start the full desktop app (Rust host, continuous UI build with in-place updates, hot reload of the Electron main process and preload) |
| `pnpm build:electron` | Type-check and build the full desktop app (TS plugins and UI, Electron main process, preload) |
| `pnpm typecheck` | Type-check the renderer, main process/preload, and `packages/shared`, and validate process boundaries |
| `pnpm check:deps` | Validate renderer layering and dependency cycles (dependency-cruiser, rules in `.dependency-cruiser.cjs`); run it after `pnpm build` |
| `pnpm build` | Type-check, then build the TS plugins bundled with the plugin runtime, the `@ftai/client-app` UI, the boot shell, and the plugin template in dependency order |
| `pnpm build:rust-host` | Compile the Rust host (debug) and the native module the main process uses to read the keychain into `binaries/` (also done by `pnpm dev:electron` at startup) |
| `pnpm prepare:host-runtime` | Deploy the host runtime for packaging from the root lockfile to `dist-host-runtime/` (run automatically by `pnpm package*`; must run on the target platform) |
| `pnpm test` | Run the unit tests in the root `tests/` (vitest), then each package's own tests |
| `pnpm test:watch` | Run vitest in watch mode |
| `pnpm fmt:rust` | Format the three Cargo workspaces (`apps/rust-host/`, `apps/browser-host/`, `apps/computer-use/`) |
| `pnpm package:mac` | Package the macOS DMG and ZIP installers |
| `pnpm package:win` | Package the Windows NSIS installer |
| `pnpm package` | Package the desktop app for the current platform |
| `pnpm package:dir` | Build an unpacked app directory for local testing; it does not look up certificates in the keychain and is unsigned unless `CSC_LINK` is set |
| `pnpm prepare:binaries` | Prepare and assemble the bundled binaries (the Rust host `ftai-rust-host`, `ftai-browser-host` and the computer use helper on macOS, officecli) into `binaries/` |

Run Rust tests for what you changed: the affected crates of the Rust host (`cargo test --manifest-path apps/rust-host/Cargo.toml -p <crate>`), `cargo test --manifest-path apps/browser-host/Cargo.toml` for the Chrome native messaging host, and `cargo test --workspace` both with and without `--all-features` inside `apps/computer-use/` for the computer use helper. `pnpm test:rust` runs every test of all three workspaces one after another and takes a long time; leave the full run to CI.

## Repository layout

```text
apps/electron/          Electron shell (main process, preload, IPC routing, and host subprocess management)
apps/rust-host/         Rust host (its own Cargo workspace): the host itself in crates/, core plugins in plugins/, built-in Skills and packs in builtin/
apps/browser-host/      macOS Chrome native messaging host (Rust, its own Cargo workspace)
apps/browser-extension/ Chrome extension that lets the model operate tabs in Chrome
apps/computer-use/      macOS computer use helper (Rust, its own Cargo workspace)
packages/client/app/    Renderer: React 18 UI, Zustand state, UI components, and the service layer (source in src/client/)
packages/client/        The page's boot shell (shell/) and the single React runtime for all processes (react/)
packages/plugins/       First-party TS plugins, and the UI halves of core plugins
packages/plugin-*/      Plugin SDK, plugin backend interfaces, the TS plugin process runtime, and internal interfaces for first-party plugins
packages/market-data/   Browser-side market data library
packages/shared/        IPC contracts and pure logic shared by the main and renderer processes
resources/              App icons (resources/icons/), macOS entitlements, and README images (resources/readme/)
docs/                   User guides, plugin development docs, URL schemes, and architecture overview (entry: docs/README.md)
tests/                  Vitest unit tests and Playwright e2e (tests/e2e/)
scripts/                Build, development, packaging, and release scripts (index in scripts/README.md)
binaries/               Bundled binaries generated by the build, not checked in
```

## Building your own packages and forks

- **Packaging works without signing**: when no signing certificate is found, electron-builder skips signing and notarization only prints a warning, and the result installs and runs on your machine. Computer use and the Chrome extension check the signing team of the other end. To use them, sign with your own Developer ID certificate and set `FTAI_APPLE_TEAM_ID` at build time (see `.env.example`); otherwise the release-build checks always refuse.
- **A fork must change the app identity**, or it shares data directories with the official app:
  - `appId` in `electron-builder.yml` (change `FTAI_BUNDLE_ID` in `apps/browser-host/src/identity.rs` to match; a test checks that both agree), `productName`, and the display name in `mac.extendInfo`;
  - the internal and display names in `packages/shared/app-name.ts`: Electron names the userData directory after the internal name, and the macOS `CFBundleName` must match it;
  - `publish.url`: point it at your own release location.
  - The host data directory (`~/.ftai/harness` by default) and `~/.ftai` do not change with the edits above. When installed on the same machine as the official app, start it with `FTAI_HOST_HOME` and `FTAI_HOME` pointing elsewhere.
- **Updates and crash reports**: a package checks for updates only if `FTAI_UPDATE_FEED_URL` was set at build time; without it, it never checks. Crash reporting is on only when a Sentry DSN is configured.
- **Services**: the app talks to the official FtAi services by default (`VITE_FTAI_BASE_URL` and `VITE_ACCOUNT_BASE_URL` in `.env.example`); if you only use your own models, you can use it without signing in (`FTAI_ALLOW_SKIP_LOGIN`).

## Contribution sign-off (DCO)

This project uses the [Developer Certificate of Origin](https://developercertificate.org/) (DCO). Every commit message must end with a `Signed-off-by` line, certifying that you have the right to submit the change under this project's license; the name and email must match the commit author. Add `-s` when committing to add it automatically:

```bash
git commit -s
```

If you forgot, use `git commit --amend -s` for the latest commit, or `git rebase --signoff <base branch>` for a whole branch.

`pnpm install` points Git hooks at `.githooks/`: before each commit they check that the author and committer emails are valid public addresses and that staged Rust files are formatted.

For full development conventions, see [AGENTS.md](./AGENTS.md) (in Chinese); for user and plugin documentation, see [docs/README.md](docs/README.md); for release notes, see [CHANGELOG.md](./CHANGELOG.md).
