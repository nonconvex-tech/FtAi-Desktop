//! 配对名单的宿主替身（pairing.rs 与 secure_clients.rs 共用）：账号可以随时换，落盘的名单记在内存里，写入可以失败，
//! 也可以在写入期间插入动作（0.12 的测试用挂起的 Promise 模拟慢写，这里的落盘是同步的，改在写入当中观察或换账号）。

#![allow(dead_code)]

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use ftai_plugin_remote_control::pairing::{
    PairingCandidate, PairingHost, StoredDevice, StoredRevocation,
};

pub struct Host {
    user: Mutex<Option<String>>,
    persisted: Mutex<Vec<StoredDevice>>,
    persisted_revocations: Mutex<Vec<StoredRevocation>>,
    /// 写入失败时的说明。
    failure: Mutex<Option<&'static str>>,
    /// 写入当中（落盘之前）要做的事。
    during_save: Mutex<Option<Box<dyn FnMut() + Send>>>,
    pub saves: AtomicU64,
    now: AtomicU64,
}

impl Host {
    pub fn new(user: &str, persisted: Vec<StoredDevice>) -> Arc<Host> {
        Arc::new(Host {
            user: Mutex::new(Some(user.into())),
            persisted: Mutex::new(persisted),
            persisted_revocations: Mutex::new(Vec::new()),
            failure: Mutex::new(None),
            during_save: Mutex::new(None),
            saves: AtomicU64::new(0),
            now: AtomicU64::new(1_000_000),
        })
    }

    pub fn switch_to(&self, user: &str) {
        *self.user.lock().unwrap() = Some(user.into());
    }

    pub fn persisted(&self) -> Vec<StoredDevice> {
        self.persisted.lock().unwrap().clone()
    }

    pub fn revocations(&self) -> Vec<StoredRevocation> {
        self.persisted_revocations.lock().unwrap().clone()
    }

    pub fn fail_with(&self, failure: Option<&'static str>) {
        *self.failure.lock().unwrap() = failure;
    }

    pub fn during_save(&self, action: impl FnMut() + Send + 'static) {
        *self.during_save.lock().unwrap() = Some(Box::new(action));
    }

    pub fn advance(&self, millis: u64) {
        self.now.fetch_add(millis, Ordering::SeqCst);
    }
}

impl PairingHost for Host {
    fn user_id(&self) -> Option<String> {
        self.user.lock().unwrap().clone()
    }

    fn save(
        &self,
        devices: &[StoredDevice],
        revocations: &[StoredRevocation],
    ) -> anyhow::Result<()> {
        if let Some(action) = self.during_save.lock().unwrap().as_mut() {
            action();
        }
        if let Some(failure) = *self.failure.lock().unwrap() {
            anyhow::bail!(failure);
        }
        self.saves.fetch_add(1, Ordering::SeqCst);
        *self.persisted.lock().unwrap() = devices.to_vec();
        *self.persisted_revocations.lock().unwrap() = revocations.to_vec();
        Ok(())
    }

    fn changed(&self) {}

    fn now(&self) -> u64 {
        self.now.load(Ordering::SeqCst)
    }
}

pub fn candidate(public_key: &str, device_id: &str) -> PairingCandidate {
    PairingCandidate {
        device_id: device_id.into(),
        device_name: "Test Phone".into(),
        public_key: public_key.into(),
        verification_code: "123456".into(),
        joined: None,
    }
}
