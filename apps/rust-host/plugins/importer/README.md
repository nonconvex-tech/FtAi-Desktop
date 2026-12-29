# 旧版数据导入器（`ftai-plugin-importer`）

**FtAi-开源金融终端**（FtAi Desktop）宿主协议 `ftaiImport.*` 的核心插件（仅在 `FTAI_IMPORTER=1` 或打包版默认启用，见 `crates/host/src/lib.rs`）。用于将 0.11 旧版 `~/.ftai` 与 Electron `userData` 中的凭据、配置、项目、会话与定时任务幂等导入到 `FTAI_HOST_HOME`。

## 核心原则

1. **旧数据只读**：所有读取经 `src/legacy_files.rs` 进行，从不改写或删除 `~/.ftai` 中的旧版文件。
2. **台账幂等与可中断重入**：台账存于 `$FTAI_HOST_HOME/storages/ftai_import/`，记录每个单元的结果与 `IMPORTER_VERSION`（现为 `2`）。每次启动在后台跑一轮，跳过已完成项（仅显式标记的旧版本错误项会补跑），不阻塞应用启动与使用。登录令牌只用来省去第一次登录：新版里登录着或登录过时跳过，并就此了结，退出登录后不再导入。数据源凭据、MCP 授权、同名 MCP 服务器与默认模型同样：新版里已有用户自己的就此了结，之后删掉也不补进旧的。
3. **来源可追溯**：每个导入会话开头写入 `ignorable` 插件记录 `plugin:ftai/import/origin`（含旧 session id、thread id、rollout 路径与导入器版本）。
4. **旧钥匙串条目不由导入器处理**：抓取代理密码与数据源凭据在 Windows 上沿用原来的条目，在 macOS 上由 `credentials-keyring` 搬进加密文件；原明文存储的 FTAI 登录令牌（旧 `file://` localStorage，由主进程 `apps/electron/main/host/legacy-user-token.ts` 隐藏窗读取）、第三方 API Key 与 MCP OAuth 令牌导入后均改存宿主的凭据存储；商业扩展可经 `EXTRA_IMPORTERS` 挂入额外凭据迁移。
5. **埋点汇总**：第一轮完成后经 `ftai-account` 上报一次 `desktop.import.summary`（不含用户键名与内容）；未登录时暂存 `$FTAI_HOST_HOME/storages/ftai_import_telemetry/`，后续某轮结束且已登录时补报。

## 执行顺序与覆盖范围

执行顺序固定为（见 `src/lib.rs` `FtaiImport::steps`）：

1. **凭据**（`import_credentials.rs`）：优先导入，供后续提供方、MCP 与账号步骤引用。
2. **配置与提供方**（`import_config.rs`、`import_providers.rs`、`import_preferences.rs`）：第三方提供方（`models.json` → `providers.custom-*`）、默认模型、MCP 服务器、Skill/能力包开关、记忆开关、功能开关与远程控制开关。
3. **项目**（`import_projects.rs`）：本地项目创建为工作区；SSH 远程项目暂不导入并写入报告。
4. **会话与 Goal**（`import_sessions.rs`、`session_log.rs`、`session_tools.rs`、`session_changes.rs`）：
   - 先按旧界面规则从界面缓存与 `rollout-*.jsonl(.zst)` 还原 `Message[]`，再转为 v4 会话日志（id 为 `import-<旧 id>`），写完后重读校验并写入冷启动投影缓存；
   - 第一轮第一步写入空 `system/message` 占位，保证续聊后重启可读；
   - 无法直接映射的旧条目写成 `ignorable` 插件记录 `plugin:ftai/legacy/<种类>`；
   - `goals_1.sqlite` 先拷贝连同 `-wal` 到临时目录再读，仅导入 `status = active` 的 Goal；
   - 界面本机状态（草稿、未读、置顶项目）经 `ftaiImport.localStates` 交给渲染进程合并，不直接覆盖 `preferences.json`。
5. **定时任务**（`import_schedules.rs`、`schedule_rule.rs`）：将旧 RRULE 换算为 `every` / `daily` / `weekly` / `cron` / `at`，无法无损表达的 RRULE 写入报告跳过。

不导入：`~/.ftai/hooks.json`、`config.toml` 的 `[hooks]`、`auth.json`、`~/.ftai/secrets/*.age`、`managed_config.toml`、Guardian 审查 thread、SSH 远程项目及其会话、已下线功能的专属偏好与分组。`~/.ftai/{skills,rules,plugins/cache,data-sources,memories}` 与 `desktop/fetch-proxy.json` 直接原地共用，不迁移。

## 无界面跑批验证

```bash
cargo run --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-importer --example run_sample -- <样本目录> <临时 FTAI_HOST_HOME>
```
