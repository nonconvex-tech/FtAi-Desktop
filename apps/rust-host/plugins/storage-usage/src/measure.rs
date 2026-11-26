//! 按目录归属统计大小。
//!
//! 一个文件归到包含它的最深那一类：数据目录整个是「其他」，里面的 `sessions/` 是「对话记录」，两类互不重复。为此只从最外层的
//! 位置开始遍历一次，走到登记过的子目录时切换归属，同一棵树不会被几类各走一遍。

use std::collections::{HashMap, HashSet};
use std::fs::Metadata;
use std::path::{Path, PathBuf};

use crate::{CategoryPaths, CategoryUsage};

/// 依次给出每一类的用量，顺序同 `categories`。位置不存在的类为 0；同一位置登记了两次时归先登记的那一类。
pub fn measure(categories: &[CategoryPaths]) -> Vec<CategoryUsage> {
    let groups: Vec<&[PathBuf]> = categories
        .iter()
        .map(|entry| entry.paths.as_slice())
        .collect();
    categories
        .iter()
        .zip(measure_paths(&groups))
        .map(|(entry, bytes)| CategoryUsage {
            category: entry.category.clone(),
            bytes,
        })
        .collect()
}

/// 依次给出每一组位置的字节数，归属规则同 [`measure`]。给按自己的分法统计的调用方用（如 TS 插件宿主按插件统计各自的目录）。
pub fn measure_paths(groups: &[&[PathBuf]]) -> Vec<u64> {
    let mut owners: HashMap<&Path, usize> = HashMap::new();
    for (index, paths) in groups.iter().enumerate() {
        for path in paths.iter() {
            owners.entry(path.as_path()).or_insert(index);
        }
    }
    let mut totals = Totals {
        bytes: vec![0; groups.len()],
        links: HashSet::new(),
    };
    // 按登记的顺序遍历：跨类的硬链接归先遍历到的那一类，顺序固定结果才稳定。被别的位置包含的不单独遍历，由外层遍历走到它时
    // 切换归属；按组件比较，`a/bc` 不算在 `a/b` 里
    for (index, paths) in groups.iter().enumerate() {
        for root in paths.iter() {
            let root = root.as_path();
            let first = owners.get(root) == Some(&index);
            let nested = owners
                .keys()
                .any(|&other| other != root && root.starts_with(other));
            if first && !nested {
                walk(root, index, &owners, &mut totals);
            }
        }
    }
    totals.bytes
}

struct Totals {
    bytes: Vec<u64>,
    /// 已经算过的硬链接（设备号、inode）。
    links: HashSet<(u64, u64)>,
}

impl Totals {
    fn add(&mut self, owner: usize, metadata: &Metadata) {
        if self.first_link(metadata) {
            self.bytes[owner] += metadata.len();
        }
    }

    /// pnpm 装的插件依赖是指向同一份文件的硬链接，每份只算一次。
    #[cfg(unix)]
    fn first_link(&mut self, metadata: &Metadata) -> bool {
        use std::os::unix::fs::MetadataExt;
        metadata.nlink() <= 1 || self.links.insert((metadata.dev(), metadata.ino()))
    }

    /// Windows 的 std 拿不到文件的唯一标识，硬链接按各自的大小算，插件一类可能偏大。
    #[cfg(not(unix))]
    fn first_link(&mut self, _metadata: &Metadata) -> bool {
        true
    }
}

fn walk(root: &Path, owner: usize, owners: &HashMap<&Path, usize>, totals: &mut Totals) {
    // 位置本身是符号链接时跟随（用户把数据目录挪走后链回来，仍算 FtAi 的）；里面的不跟随
    let Ok(metadata) = std::fs::metadata(root) else {
        return;
    };
    if metadata.is_file() {
        totals.add(owner, &metadata);
        return;
    }
    if !metadata.is_dir() {
        return;
    }
    let mut pending: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), owner)];
    while let Some((dir, owner)) = pending.pop() {
        // 读不了的目录（没有权限、遍历中被删掉）跳过，不让一处失败拖垮整页
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            let owner = owners.get(path.as_path()).copied().unwrap_or(owner);
            if file_type.is_dir() {
                pending.push((path, owner));
            } else if file_type.is_file() {
                // DirEntry 的 metadata 不跟随符号链接
                if let Ok(metadata) = entry.metadata() {
                    totals.add(owner, &metadata);
                }
            }
            // 符号链接（Windows 上含目录联接）不跟随：指向的内容不一定是 FtAi 的，跟随还可能成环
        }
    }
}
