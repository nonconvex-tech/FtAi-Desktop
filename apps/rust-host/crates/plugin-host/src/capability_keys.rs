//! 宿主登记的受管控能力键：不是插件行、不进「功能与插件」页，远程开关照受管控行的规则给它算可用性（缓存、离线沿用、换账号
//! 先按不可用），核心插件经 [`ftai_ext::availability`] 跟随。
//!
//! 宿主在插件启动之前打开这一份并提供到根上下文上（crates/host 的 `provide_capability_availability`）：核心插件读它，插件宿主
//! 把拉到的远程结果写进来（[`crate::availability`]）。安装说明给了强制开关的键固定开 / 关，不看远程结果，推给界面的也是这个值
//! （`internalOnly` 为 false）。没有插件宿主（命令行宿主、模型可见文本守卫）时没人写，没强制的键一直不可用（fail-closed）。

use std::collections::BTreeMap;
use std::sync::Arc;

use ftai_ext::availability::AvailabilityService;
use ftai_framework::ServiceKey;
use tokio::sync::watch;

use crate::availability::{Availability, FeatureAvailability};

/// 宿主提供的那一份（插件宿主据此把能力键并进受管控集合、写入远程结果）。
pub const CAPABILITY_KEYS: ServiceKey<CapabilityKeys> = ServiceKey::new("capabilityKeys");

struct Key {
    /// 安装说明的强制开关：None 时跟随远程结果。
    forced: Option<bool>,
    value: watch::Sender<bool>,
}

pub struct CapabilityKeys {
    keys: BTreeMap<String, Key>,
}

impl CapabilityKeys {
    /// `keys` 是能力键与它的强制开关。强制的键一开始就是固定值，其余在拉到远程结果之前不可用。
    pub fn new(keys: &[(String, Option<bool>)]) -> Arc<CapabilityKeys> {
        Arc::new(CapabilityKeys {
            keys: keys
                .iter()
                .map(|(name, forced)| {
                    let key = Key {
                        forced: *forced,
                        value: watch::Sender::new(forced.unwrap_or(false)),
                    };
                    (name.clone(), key)
                })
                .collect(),
        })
    }

    /// 登记的能力键。
    pub fn names(&self) -> Vec<String> {
        self.keys.keys().cloned().collect()
    }

    /// 强制的键盖上固定值（`internalOnly` 为 false），其余原样：推给界面、写进下面那份之前都经这里。
    pub(crate) fn overlay(&self, availability: &mut Availability) {
        for (name, key) in &self.keys {
            if let Some(forced) = key.forced {
                availability.insert(
                    name.clone(),
                    FeatureAvailability {
                        available: forced,
                        internal_only: false,
                    },
                );
            }
        }
    }

    /// 插件宿主换上新的可用性（已盖过强制值）：登记过的键照它更新，缺的按不可用；变了才通知跟随者。
    pub(crate) fn publish(&self, availability: &Availability) {
        for (name, key) in &self.keys {
            let available = match key.forced {
                Some(forced) => forced,
                None => availability.get(name).is_some_and(|item| item.available),
            };
            key.value.send_if_modified(|value| {
                let changed = *value != available;
                *value = available;
                changed
            });
        }
    }

    /// 插件宿主撤销（宿主退出）：没人再拉远程结果，没强制的键回到不可用。
    pub(crate) fn reset(&self) {
        self.publish(&Availability::new());
    }
}

impl AvailabilityService for CapabilityKeys {
    fn subscribe(&self, key: &str) -> watch::Receiver<bool> {
        match self.keys.get(key) {
            Some(key) => key.value.subscribe(),
            None => watch::channel(false).1,
        }
    }
}
