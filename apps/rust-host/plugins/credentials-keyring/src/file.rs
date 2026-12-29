//! 文件凭据提供方（插件 `credentials-file`）：开发版与走查用（`FTAI_DEV_FILE_CREDENTIALS=1`），代替 0.12 的 credentials-local。
//! 钥匙串条目只信任创建它的程序，开发时未签名的程序交替运行会反复弹授权框，所以开发版把凭据放在文件里。
//!
//! - 文件 `$FTAI_HOST_HOME/.credentials.yaml`，版本 1 的格式与 0.12 相同（`version`、`refs`、`records` 三个顶层键），按 0.12 的
//!   规则严格校验：任何认不出的内容都报错，不跳过（跳过一条凭据等于让用户以为存下的凭据不起作用）。报错只带键名与位置，
//!   从不带值。
//! - 文件对属主以外的用户可读时拒绝读取（POSIX）。
//! - 写入在进程内排队，再持与 0.12 同一把文件锁（`.credentials.yaml.lock`）读—改—写，并存期与 0.12 宿主互斥；
//!   以 0600 原子替换。
//! - 与 0.12 的差别：读取不缓存、不监听文件，每次直达磁盘（与钥匙串提供方一致，另一个宿主的写入下次读取即可见，
//!   所以也不对外部修改发事件）；不读 `.env` 回退层（桌面端不从 dotenv 取凭据，同钥匙串提供方）；改写时不保留注释；
//!   不迁移 0.12 预发布时期的扁平格式。
//! - TS 插件的凭据空间（[`PLUGIN_CREDENTIALS`]）是同目录的另一个文件 `.plugin-credentials.yaml`，格式相同、只存记录；0.12 不读它。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use ftai_atomic_write::{WriteOptions, with_file_lock, write_file_atomic};
use ftai_framework::{Context, PluginSpec};
use futures::future::BoxFuture;
use serde::Deserialize;
use serde_yaml_ng::{Mapping, Value as Yaml};

use crate::{
    CREDENTIALS, CredentialInfo, CredentialKey, CredentialProvider, CredentialRecord,
    CredentialRecordEntry, CredentialRef, Environment, Mutate, PLUGIN_CREDENTIALS,
    ResolvedCredential, Space, inherited, no_environment, notify_record, notify_reference,
    process_environment,
};

/// 凭据文件在 FTAI_HOST_HOME 下的文件名。
pub const CREDENTIALS_FILENAME: &str = ".credentials.yaml";

/// TS 插件凭据空间的文件名，与凭据文件同目录。
pub const PLUGIN_SPACE_FILENAME: &str = ".plugin-credentials.yaml";

const DOCUMENT_VERSION: u64 = 1;

/// 记录写入在锁内执行变更函数，刷新令牌时含一次网络往返；同一文件的所有写者都按这个上限等锁（同 0.12）。
const DOCUMENT_LOCK_WAIT: Duration = Duration::from_secs(30);

const WRITE_OPTIONS: WriteOptions = WriteOptions {
    mode: 0o600,
    dir_mode: Some(0o700),
};

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    /// 宿主数据目录（FTAI_HOST_HOME），由宿主组合时给出。
    pub home: PathBuf,
    /// 凭据文件；默认 `$FTAI_HOST_HOME/.credentials.yaml`。
    #[serde(default)]
    pub path: Option<PathBuf>,
}

/// 插件：直接提供 [`CREDENTIALS`] 与 [`PLUGIN_CREDENTIALS`]。
pub fn plugin() -> PluginSpec {
    PluginSpec::new(
        "credentials-file",
        |ctx: Context, config: Config| async move {
            let plugins = FileProvider::plugin_space(ctx.clone(), &config.home);
            let provider = FileProvider::new(ctx.clone(), config, process_environment());
            crate::remote::register(&ctx, None)?;
            ctx.provide(
                CREDENTIALS,
                Arc::new(provider) as Arc<dyn CredentialProvider>,
            )?;
            ctx.provide(
                PLUGIN_CREDENTIALS,
                Arc::new(plugins) as Arc<dyn CredentialProvider>,
            )
        },
    )
}

/// 读出的文件：原样的根映射（改写时在它上面改，条目顺序不变）与校验过的两个部分。
#[derive(Default)]
struct Document {
    root: Mapping,
    refs: BTreeMap<String, String>,
    records: BTreeMap<String, CredentialRecord>,
}

pub struct FileProvider {
    ctx: Context,
    path: PathBuf,
    environment: Environment,
    space: Space,
    operations: tokio::sync::Mutex<()>,
}

impl FileProvider {
    pub fn new(ctx: Context, config: Config, environment: Environment) -> FileProvider {
        FileProvider {
            ctx,
            path: config
                .path
                .unwrap_or_else(|| config.home.join(CREDENTIALS_FILENAME)),
            environment,
            space: Space::Shared,
            operations: tokio::sync::Mutex::new(()),
        }
    }

    /// TS 插件的凭据空间：`home` 下的 [`PLUGIN_SPACE_FILENAME`]，规则同凭据文件，写入后发 [`crate::PluginSpaceUpdated`]。
    pub fn plugin_space(ctx: Context, home: &Path) -> FileProvider {
        FileProvider {
            ctx,
            path: home.join(PLUGIN_SPACE_FILENAME),
            environment: no_environment(),
            space: Space::Plugins,
            operations: tokio::sync::Mutex::new(()),
        }
    }

    fn load(&self) -> anyhow::Result<Document> {
        assert_owner_only(&self.path)?;
        match std::fs::read_to_string(&self.path) {
            Ok(text) => parse_document(&text, &self.path),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Document::default()),
            Err(error) => Err(error.into()),
        }
    }

    fn assert_unshadowed(&self, reference: &CredentialRef, verb: &str) -> anyhow::Result<()> {
        if inherited(&self.environment, reference).is_some() {
            anyhow::bail!(
                "credentials-file: \"{reference}\" is supplied read-only by the launching environment, so {verb} would be shadowed"
            );
        }
        Ok(())
    }

    /// 进程内排队，再持与 0.12 同一把文件锁：在锁内重新读盘，交给 `edit` 改；`edit` 返回的标记为 false 时不写。
    async fn rewrite<T>(
        &self,
        edit: impl AsyncFnOnce(&mut Document) -> anyhow::Result<(T, bool)>,
    ) -> anyhow::Result<(T, bool)> {
        let _queued = self.operations.lock().await;
        if let Some(parent) = self.path.parent() {
            create_private_dir(parent)?;
        }
        with_file_lock(&self.path, DOCUMENT_LOCK_WAIT, async || {
            let mut document = self.load()?;
            let (value, changed) = edit(&mut document).await?;
            if changed {
                let text = serde_yaml_ng::to_string(&Yaml::Mapping(document.root))?;
                write_file_atomic(&self.path, text.as_bytes(), WRITE_OPTIONS)?;
            }
            Ok((value, changed))
        })
        .await
    }

    async fn write_ref(
        &self,
        reference: &CredentialRef,
        value: Option<&str>,
    ) -> anyhow::Result<()> {
        let verb = if value.is_some() { "set" } else { "unset" };
        self.assert_unshadowed(reference, verb)?;
        let ((), changed) = self
            .rewrite(async |document| {
                if value.is_none() && !document.refs.contains_key(reference.as_str()) {
                    return Ok(((), false));
                }
                let refs = section(&mut document.root, "refs");
                match value {
                    Some(value) => {
                        refs.insert(reference.as_str().into(), value.into());
                    }
                    None => {
                        refs.shift_remove(reference.as_str());
                    }
                }
                Ok(((), true))
            })
            .await?;
        if changed {
            notify_reference(&self.ctx, self.space, reference).await;
        }
        Ok(())
    }
}

impl CredentialProvider for FileProvider {
    fn resolve<'a>(
        &'a self,
        reference: &'a CredentialRef,
    ) -> BoxFuture<'a, anyhow::Result<Option<ResolvedCredential>>> {
        Box::pin(async move {
            if let Some(value) = inherited(&self.environment, reference) {
                return Ok(Some(ResolvedCredential {
                    value,
                    source: "env".into(),
                }));
            }
            Ok(self
                .load()?
                .refs
                .remove(reference.as_str())
                .map(|value| ResolvedCredential {
                    value,
                    source: "file".into(),
                }))
        })
    }

    fn describe<'a>(
        &'a self,
        reference: &'a CredentialRef,
    ) -> BoxFuture<'a, anyhow::Result<CredentialInfo>> {
        Box::pin(async move {
            if inherited(&self.environment, reference).is_some() {
                return Ok(CredentialInfo {
                    configured: true,
                    source: Some("env".into()),
                    writable: false,
                });
            }
            let stored = self.load()?.refs.contains_key(reference.as_str());
            Ok(CredentialInfo {
                configured: stored,
                source: stored.then(|| "file".into()),
                writable: true,
            })
        })
    }

    fn set<'a>(
        &'a self,
        reference: &'a CredentialRef,
        value: &'a str,
    ) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(async move {
            if value.is_empty() {
                anyhow::bail!(
                    "credentials-file: an empty value cannot be stored for \"{reference}\"; use unset"
                );
            }
            self.write_ref(reference, Some(value)).await
        })
    }

    fn unset<'a>(&'a self, reference: &'a CredentialRef) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(self.write_ref(reference, None))
    }

    fn read_record<'a>(
        &'a self,
        key: &'a CredentialKey,
    ) -> BoxFuture<'a, anyhow::Result<Option<CredentialRecord>>> {
        Box::pin(async move { Ok(self.load()?.records.remove(key.as_str())) })
    }

    fn list_records(&self) -> BoxFuture<'_, anyhow::Result<Vec<CredentialRecordEntry>>> {
        Box::pin(async move {
            self.load()?
                .records
                .into_iter()
                .map(|(key, record)| {
                    Ok(CredentialRecordEntry {
                        key: CredentialKey::parse(&key)?,
                        kind: record.kind(),
                    })
                })
                .collect()
        })
    }

    fn modify_record<'a>(
        &'a self,
        key: &'a CredentialKey,
        mutate: Mutate,
    ) -> BoxFuture<'a, anyhow::Result<Option<CredentialRecord>>> {
        Box::pin(async move {
            let (record, changed) = self
                .rewrite(async move |document| {
                    // 变更函数必须基于锁内读到的最新值做决定：另一个进程可能刚轮换过这条记录
                    let current = document.records.get(key.as_str()).cloned();
                    let Some(next) = mutate(current.clone()).await? else {
                        return Ok((current, false));
                    };
                    // 写之前按读取时的规则校验，写进去的东西下次启动一定读得回来
                    assert_storable(key, &next)?;
                    section(&mut document.root, "records")
                        .insert(key.as_str().into(), serde_yaml_ng::to_value(&next)?);
                    Ok((Some(next), true))
                })
                .await?;
            if changed {
                notify_record(&self.ctx, self.space, key).await;
            }
            Ok(record)
        })
    }

    fn delete_record<'a>(&'a self, key: &'a CredentialKey) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(async move {
            let ((), changed) = self
                .rewrite(async |document| {
                    if !document.records.contains_key(key.as_str()) {
                        return Ok(((), false));
                    }
                    section(&mut document.root, "records").shift_remove(key.as_str());
                    Ok(((), true))
                })
                .await?;
            if changed {
                notify_record(&self.ctx, self.space, key).await;
            }
            Ok(())
        })
    }
}

/// 根映射里的一个部分，没有或为空（`refs:`）时建一个空映射；同时写上版本号，新建的文件与 0.12 写的一样能被读回。
fn section<'a>(root: &'a mut Mapping, name: &str) -> &'a mut Mapping {
    root.insert("version".into(), DOCUMENT_VERSION.into());
    let entry = root
        .entry(name.into())
        .or_insert_with(|| Yaml::Mapping(Mapping::new()));
    if !entry.is_mapping() {
        *entry = Yaml::Mapping(Mapping::new());
    }
    entry.as_mapping_mut().expect("just made a mapping")
}

#[cfg(unix)]
fn create_private_dir(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
}

#[cfg(not(unix))]
fn create_private_dir(path: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(path)
}

/// 文件对属主以外可读时拒绝：机密不能从一个全机可读的文件里提供出去。Windows 没有可比的权限位，跳过（同 0.12）。
#[cfg(unix)]
fn assert_owner_only(path: &Path) -> anyhow::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let mode = match std::fs::metadata(path) {
        Ok(metadata) => metadata.permissions().mode(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    if mode & 0o077 != 0 {
        anyhow::bail!(
            "credentials-file: {path} is readable beyond its owner (mode {mode:o}); run \"chmod 600 {path}\" before starting again",
            path = path.display(),
            mode = mode & 0o777,
        );
    }
    Ok(())
}

#[cfg(not(unix))]
fn assert_owner_only(_path: &Path) -> anyhow::Result<()> {
    Ok(())
}

/// 解析凭据文件。版本不对、多出的顶层键、不能寻址的键、类型不对的值、认不出的记录类型或字段，一律报错。
/// 空文件（或只有注释）就是空的存储，不需要版本号。
fn parse_document(text: &str, path: &Path) -> anyhow::Result<Document> {
    // 解析器的报错会引用出错的那一行，而这个文件里那一行就是机密：只报位置
    let root: Yaml = serde_yaml_ng::from_str(text).map_err(|error| {
        let at = error
            .location()
            .map(|at| format!(" at line {}, column {}", at.line(), at.column()))
            .unwrap_or_default();
        anyhow::anyhow!(
            "credentials-file: invalid document at {}{at}",
            path.display()
        )
    })?;
    let root = match root {
        Yaml::Null => return Ok(Document::default()),
        Yaml::Mapping(root) => root,
        _ => anyhow::bail!("credentials-file: {} must be a mapping", path.display()),
    };
    if root.is_empty() {
        return Ok(Document::default());
    }
    match root.get("version") {
        None => anyhow::bail!(
            "credentials-file: {} uses the pre-release flat layout; add `version: {DOCUMENT_VERSION}` and nest the existing entries under `refs:`",
            path.display()
        ),
        Some(version) if version.as_u64() == Some(DOCUMENT_VERSION) => {}
        Some(_) => anyhow::bail!(
            "credentials-file: {} declares an unsupported version; this build reads version {DOCUMENT_VERSION}",
            path.display()
        ),
    }
    for key in root.keys() {
        match key.as_str() {
            Some("version" | "refs" | "records") => {}
            _ => anyhow::bail!(
                "credentials-file: unknown top-level key {} in {}",
                describe_key(key),
                path.display()
            ),
        }
    }
    let mut refs = BTreeMap::new();
    for (key, value) in entries(root.get("refs"), "refs", path)? {
        CredentialRef::new(key.clone())?;
        // 只引用键名，不引用值：类型不对的条目仍是用户想存的机密
        match value.as_str() {
            Some("") => anyhow::bail!(
                "credentials-file: the value for \"{key}\" in {} is empty; remove the key instead",
                path.display()
            ),
            Some(value) => {
                refs.insert(key, value.to_owned());
            }
            None => anyhow::bail!(
                "credentials-file: the value for \"{key}\" in {} must be a string",
                path.display()
            ),
        }
    }
    let mut records = BTreeMap::new();
    for (key, value) in entries(root.get("records"), "records", path)? {
        let parsed = CredentialKey::parse(&key)?;
        let record = parse_record(&parsed, value, path)?;
        records.insert(key, record);
    }
    Ok(Document {
        root,
        refs,
        records,
    })
}

fn describe_key(key: &Yaml) -> String {
    key.as_str()
        .map(|key| format!("\"{key}\""))
        .unwrap_or_else(|| "(not a string)".into())
}

/// 一个部分的条目；没有或为 null 都是空。键必须是字符串。
fn entries<'a>(
    section: Option<&'a Yaml>,
    name: &str,
    path: &Path,
) -> anyhow::Result<Vec<(String, &'a Yaml)>> {
    match section {
        None | Some(Yaml::Null) => Ok(Vec::new()),
        Some(Yaml::Mapping(mapping)) => mapping
            .iter()
            .map(|(key, value)| match key.as_str() {
                Some(key) => Ok((key.to_owned(), value)),
                None => anyhow::bail!(
                    "credentials-file: \"{name}\" in {} has a key that is not a string",
                    path.display()
                ),
            })
            .collect(),
        Some(_) => anyhow::bail!(
            "credentials-file: \"{name}\" in {} must be a mapping",
            path.display()
        ),
    }
}

fn parse_record(
    key: &CredentialKey,
    value: &Yaml,
    path: &Path,
) -> anyhow::Result<CredentialRecord> {
    let file = path.display();
    let Some(fields) = value.as_mapping() else {
        anyhow::bail!("credentials-file: record \"{key}\" in {file} must be a mapping");
    };
    let assert_fields = |allowed: &[&str]| -> anyhow::Result<()> {
        for field in fields.keys() {
            if !field.as_str().is_some_and(|field| allowed.contains(&field)) {
                anyhow::bail!(
                    "credentials-file: record \"{key}\" in {file} has unknown field {}",
                    describe_key(field)
                );
            }
        }
        Ok(())
    };
    match fields.get("kind").map(|kind| kind.as_str()) {
        Some(Some("api-key")) => {
            assert_fields(&["kind", "key", "env"])?;
            let api_key = match fields.get("key") {
                None => None,
                Some(Yaml::String(api_key)) if !api_key.is_empty() => Some(api_key.clone()),
                Some(_) => anyhow::bail!(
                    "credentials-file: record \"{key}\" in {file} has a non-string or empty key"
                ),
            };
            let env = match fields.get("env") {
                None => None,
                Some(Yaml::Mapping(env)) => {
                    let mut parsed = BTreeMap::new();
                    for (name, value) in env {
                        let name = name.as_str().unwrap_or_default();
                        CredentialRef::new(name)?;
                        match value.as_str() {
                            Some(value) if !value.is_empty() => {
                                parsed.insert(name.to_owned(), value.to_owned());
                            }
                            _ => anyhow::bail!(
                                "credentials-file: record \"{key}\" env \"{name}\" in {file} must be a non-empty string"
                            ),
                        }
                    }
                    Some(parsed)
                }
                Some(_) => anyhow::bail!(
                    "credentials-file: record \"{key}\" in {file} has a non-mapping env"
                ),
            };
            Ok(CredentialRecord::ApiKey { key: api_key, env })
        }
        Some(Some("grant")) => {
            assert_fields(&["kind", "payload"])?;
            let Some(payload) = fields.get("payload") else {
                anyhow::bail!("credentials-file: record \"{key}\" in {file} has no payload");
            };
            let payload = yaml_to_json(payload).ok_or_else(|| {
                anyhow::anyhow!(
                    "credentials-file: record \"{key}\" payload in {file} holds a value JSON cannot represent"
                )
            })?;
            Ok(CredentialRecord::Grant { payload })
        }
        None => anyhow::bail!("credentials-file: record \"{key}\" in {file} has no kind"),
        Some(_) => anyhow::bail!("credentials-file: record \"{key}\" in {file} has unknown kind"),
    }
}

/// payload 必须能完整往返 JSON：非有限的数、非字符串的键、带标签的值都不行。
fn yaml_to_json(value: &Yaml) -> Option<serde_json::Value> {
    Some(match value {
        Yaml::Null => serde_json::Value::Null,
        Yaml::Bool(value) => (*value).into(),
        Yaml::Number(number) => {
            if let Some(value) = number.as_i64() {
                value.into()
            } else if let Some(value) = number.as_u64() {
                value.into()
            } else {
                serde_json::Number::from_f64(number.as_f64()?)?.into()
            }
        }
        Yaml::String(value) => value.clone().into(),
        Yaml::Sequence(items) => items
            .iter()
            .map(yaml_to_json)
            .collect::<Option<Vec<_>>>()?
            .into(),
        Yaml::Mapping(mapping) => mapping
            .iter()
            .map(|(key, value)| Some((key.as_str()?.to_owned(), yaml_to_json(value)?)))
            .collect::<Option<serde_json::Map<_, _>>>()?
            .into(),
        Yaml::Tagged(_) => return None,
    })
}

/// 拒绝读取时会拒绝的 api-key 记录：空 key、不合文法的环境变量名、空的环境变量值。
fn assert_storable(key: &CredentialKey, record: &CredentialRecord) -> anyhow::Result<()> {
    if let CredentialRecord::ApiKey { key: api_key, env } = record {
        if api_key.as_deref() == Some("") {
            anyhow::bail!(
                "credentials-file: record \"{key}\" has an empty key; omit the field instead"
            );
        }
        for (name, value) in env.iter().flatten() {
            CredentialRef::new(name.clone())?;
            if value.is_empty() {
                anyhow::bail!(
                    "credentials-file: record \"{key}\" env \"{name}\" must be a non-empty string"
                );
            }
        }
    }
    Ok(())
}
