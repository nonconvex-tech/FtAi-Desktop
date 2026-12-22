//! 宿主测试的共用夹具：两档扩展 ID、调用方参数、Native Messaging 帧、假的签名查询。
#![allow(dead_code)]

use ftai_browser_host::identity::{PeerConnection, Signature, SignatureQuery};

/// 从仓库里的 apps/browser-extension/channels.json 现读某一档的扩展 ID：
/// 宿主必须取自同一份文件（编译时嵌入），测试也不许另抄一份。
pub fn extension_id_of(channel: &str) -> String {
    let text = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../browser-extension/channels.json"
    ))
    .expect("读得到仓库里的 apps/browser-extension/channels.json");
    let anchor = format!("\"{channel}\"");
    let from = text.find(&anchor).expect("channels.json 里必须有这一档");
    let rest = &text[from..];
    let key = "\"extensionId\": \"";
    let start = rest.find(key).expect("这一档必须有 extensionId") + key.len();
    let end = start + rest[start..].find('"').expect("extensionId 必须有结束引号");
    rest[start..end].to_string()
}

/// Chrome 拉起宿主时传进来的调用方参数。
pub fn caller_argument(extension_id: &str) -> String {
    format!("chrome-extension://{extension_id}/")
}

/// Native Messaging 的一帧：4 字节小端长度 + 正文。
pub fn frame(payload: &[u8]) -> Vec<u8> {
    let mut result = (payload.len() as u32).to_le_bytes().to_vec();
    result.extend_from_slice(payload);
    result
}

pub fn signed(team_id: &str, bundle_id: &str) -> Signature {
    Signature::Signed {
        team_id: team_id.to_string(),
        bundle_id: bundle_id.to_string(),
    }
}

/// 可替换的签名查询：单元测试按场景喂结果，真实系统调用留给实机验收。
/// ②核对只会从喂进来的结果取签名，不关心是哪个 socket（传进来的是不是同一条连接
/// 由 `tests/host_run.rs` 的探测用例单独锁）。
pub struct FakeQuery {
    pub launcher: Signature,
    #[cfg(unix)]
    pub peer: Signature,
    #[cfg(windows)]
    pub peer_is_ftai: bool,
}

impl SignatureQuery for FakeQuery {
    fn launcher_signature(&self) -> Signature {
        self.launcher.clone()
    }

    #[cfg(unix)]
    fn peer_signature(&self, _socket: &PeerConnection) -> Signature {
        self.peer.clone()
    }

    #[cfg(windows)]
    fn peer_is_installed_ftai(&self, _pipe: &PeerConnection) -> bool {
        self.peer_is_ftai
    }
}
