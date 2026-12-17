//! 按 OpenAI 的 OIDC 发现文档固定签发方、JWKS 和 RS256。绝不从 JWT 头里的 jku、x5u 或 jwk 取密钥。

use base64::Engine;
use ring::signature::{RSA_PKCS1_2048_8192_SHA256, RsaPublicKeyComponents};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::{Error, ISSUER, URL_SAFE_NO_PAD};

pub(super) const JWKS: &str = "https://auth.openai.com/.well-known/jwks.json";

#[derive(Deserialize)]
pub(super) struct KeySet {
    keys: Vec<Key>,
}

#[derive(Deserialize)]
struct Key {
    kid: String,
    kty: String,
    alg: Option<String>,
    r#use: Option<String>,
    n: Option<String>,
    e: Option<String>,
}

#[derive(Deserialize)]
struct Header {
    kid: String,
    alg: String,
    crit: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Audience {
    Single(String),
    Multiple(Vec<String>),
}

#[derive(Deserialize)]
pub(super) struct Claims {
    iss: String,
    aud: Audience,
    azp: Option<String>,
    exp: i64,
    nbf: Option<i64>,
    nonce: Option<String>,
    at_hash: Option<String>,
    pub sub: String,
    pub email: Option<String>,
}

pub(super) enum Binding<'a> {
    Login {
        nonce: &'a str,
    },
    Refresh {
        sub: &'a str,
        previous_id_token: &'a str,
    },
}

fn decode(encoded: &str) -> Result<Vec<u8>, Error> {
    URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| Error::InvalidIdentity)
}

fn parse<T: serde::de::DeserializeOwned>(encoded: &str) -> Result<T, Error> {
    serde_json::from_slice(&decode(encoded)?).map_err(|_| Error::InvalidIdentity)
}

impl KeySet {
    pub fn verify(
        &self,
        token: &str,
        access_token: &str,
        client_id: &str,
        binding: Binding<'_>,
        now: i64,
    ) -> Result<Claims, Error> {
        let (signed, signature) = token.rsplit_once('.').ok_or(Error::InvalidIdentity)?;
        let (header, payload) = signed.split_once('.').ok_or(Error::InvalidIdentity)?;
        let header: Header = parse(header)?;
        if header.alg != "RS256" || header.kid.is_empty() || header.crit.is_some() {
            return Err(Error::InvalidIdentity);
        }
        let mut matching = self.keys.iter().filter(|key| key.kid == header.kid);
        let key = matching.next().ok_or(Error::InvalidIdentity)?;
        if matching.next().is_some()
            || key.kty != "RSA"
            || key.alg.as_deref().is_some_and(|alg| alg != "RS256")
            || key.r#use.as_deref().is_some_and(|usage| usage != "sig")
        {
            return Err(Error::InvalidIdentity);
        }
        RsaPublicKeyComponents {
            n: decode(key.n.as_deref().ok_or(Error::InvalidIdentity)?)?,
            e: decode(key.e.as_deref().ok_or(Error::InvalidIdentity)?)?,
        }
        .verify(
            &RSA_PKCS1_2048_8192_SHA256,
            signed.as_bytes(),
            &decode(signature)?,
        )
        .map_err(|_| Error::InvalidIdentity)?;

        // 验签前不读身份字段。访问令牌对客户端是不透明的；若 ID token 包含 at_hash，再核对二者配对。
        let claims: Claims = parse(payload)?;
        claims.validate(client_id, binding, now)?;
        if let Some(expected) = &claims.at_hash {
            let digest = Sha256::digest(access_token.as_bytes());
            if URL_SAFE_NO_PAD.encode(&digest[..16]) != *expected {
                return Err(Error::InvalidIdentity);
            }
        }
        Ok(claims)
    }
}

impl Claims {
    fn validate(&self, client_id: &str, binding: Binding<'_>, now: i64) -> Result<(), Error> {
        let audience = match &self.aud {
            Audience::Single(id) => id == client_id,
            Audience::Multiple(ids) => {
                ids.iter().any(|id| id == client_id)
                    && (ids.len() == 1 || self.azp.as_deref() == Some(client_id))
            }
        };
        if self.iss != ISSUER
            || !audience
            || self.azp.as_deref().is_some_and(|id| id != client_id)
            || self.exp <= now
            || self.nbf.is_some_and(|start| start > now)
            || self.sub.trim().is_empty()
            || self.sub.contains(char::is_control)
        {
            return Err(Error::InvalidIdentity);
        }
        match binding {
            Binding::Login { nonce } if self.nonce.as_deref() != Some(nonce) => {
                return Err(Error::InvalidIdentity);
            }
            Binding::Refresh {
                sub,
                previous_id_token,
            } => {
                if self.sub != sub {
                    return Err(Error::InvalidIdentity);
                }
                // 刷新没有新的授权请求，若仍返回 nonce，只能与本地此前已验证的 ID token 相同。
                if self.nonce.is_some() {
                    let payload = previous_id_token
                        .split('.')
                        .nth(1)
                        .ok_or(Error::InvalidIdentity)?;
                    let previous: Claims = parse(payload)?;
                    if self.nonce != previous.nonce {
                        return Err(Error::InvalidIdentity);
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // 一次性离线测试密钥签出的合成样本。只保留公钥和签名；时间由调用者显式传入。
    const MODULUS: &str = "xzGat8O6CBQnaRLPqvyszaIkGEo-LWIYrucQom24KjdQmeaW3ig87hDxgp5eS5S4JIm1eFa0L0uWJ6Mik6p7trKX3__u8_rQd7vQCGw7LJyMcKA3SqELSG9xIb5eaC1j2h2Zo0m6Li4iEw8lyIpiikdTja7dh4j_OPD46jOcCbRwwoqTAMo3DDi5vFofdVbVNTd_H4xSxJc56tHvR4y1ksGWHPlBskKvyUuvO2cIGB8sKI2D_aSb8mSMmzEN402sLqaE17SwBcRmz10Y7wCmqHIH_beEW47eyTsy1w82vmfGUlzEQymlEMAG6AVq5U88o2g58kp_FsF2yZgY0n3SWw";
    const PAYLOAD: &str = r#"{"iss":"https://auth.openai.com","aud":"oaiapp_demo","sub":"test-sub","nonce":"test-nonce","iat":100,"nbf":100,"exp":200,"email":"example@example.invalid","at_hash":"4iAaQdYiRBezySUll09M2w"}"#;
    const SIGNATURE: &str = "LETUaCV84VN5SJc6YWfA-DoOldwLZdObA9jwx6w6isQWfVVvTGg_dzTTTxMHNy7M34i32U5df6FJWWCtJY689XtTMWQ8pPcnBfMLeO2pdiU2HqWOvIPS8GAfS_doHbXWvdqcZ4AxbGlJCtw3VcV4gFCXZ4VYnHsh8rfbWL86EAYzZ6Z8j5NU4_LUKrKR53yvn2mO2G15-771lTrD8DVOuAAY_OmB_52-kpVRnPkq-obn4A83GhG6zQu5yBI8p2_wOd6kgdZmiWgsnE55hvvVfKdmCCaSnqCSWf1HVoW99HJ4cfVvW716VQ8-FrX57brUEGMpoJ77KeFgzeuadnMTeA";

    fn signed(payload: &str) -> String {
        let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"RS256","kid":"sample"}"#);
        format!("{header}.{}.{SIGNATURE}", URL_SAFE_NO_PAD.encode(payload))
    }

    fn verify(keys: &KeySet, token: &str) -> Result<Claims, Error> {
        keys.verify(
            token,
            "test-access",
            "oaiapp_demo",
            Binding::Login {
                nonce: "test-nonce",
            },
            150,
        )
    }

    #[test]
    fn only_the_selected_signing_key_and_original_payload_are_accepted() {
        let key = json!({"kid":"sample", "kty":"RSA", "alg":"RS256", "use":"sig", "n": MODULUS, "e":"AQAB"});
        let keys = |key| serde_json::from_value::<KeySet>(json!({"keys":[key]})).unwrap();
        let token = signed(PAYLOAD);
        let valid = keys(key.clone());
        let claims = verify(&valid, &token).unwrap();
        assert_eq!(claims.sub, "test-sub");
        assert_eq!(claims.email.as_deref(), Some("example@example.invalid"));
        let tampered = signed(&PAYLOAD.replace("test-sub", "unknown"));
        assert_eq!(
            verify(&valid, &tampered).err(),
            Some(Error::InvalidIdentity)
        );
        assert_eq!(
            valid
                .verify(
                    &token,
                    "other",
                    "oaiapp_demo",
                    Binding::Login {
                        nonce: "test-nonce"
                    },
                    150
                )
                .err(),
            Some(Error::InvalidIdentity)
        );
        for (field, replacement) in [
            ("kid", "other"),
            ("alg", "HS256"),
            ("use", "enc"),
            ("kty", "EC"),
        ] {
            let mut wrong = key.clone();
            wrong[field] = json!(replacement);
            assert_eq!(
                verify(&keys(wrong), &token).err(),
                Some(Error::InvalidIdentity)
            );
        }
    }

    #[test]
    fn identity_requires_expected_issuer_client_time_and_attempt_or_saved_subject() {
        let payload: serde_json::Value = serde_json::from_str(PAYLOAD).unwrap();
        let check = |data, now| {
            serde_json::from_value::<Claims>(data).unwrap().validate(
                "oaiapp_demo",
                Binding::Login {
                    nonce: "test-nonce",
                },
                now,
            )
        };
        assert_eq!(check(payload.clone(), 99), Err(Error::InvalidIdentity));
        assert_eq!(check(payload.clone(), 200), Err(Error::InvalidIdentity));
        for (name, value) in [
            ("iss", json!("https://example.invalid")),
            ("aud", json!("other")),
            ("aud", json!(["oaiapp_demo", "other"])),
            ("azp", json!("other")),
            ("nonce", json!(null)),
            ("nonce", json!("stale")),
            ("sub", json!("")),
        ] {
            let mut wrong = payload.clone();
            wrong[name] = value;
            assert_eq!(check(wrong, 150), Err(Error::InvalidIdentity));
        }
        let prior = signed(PAYLOAD);
        let refresh = |sub| Binding::Refresh {
            sub,
            previous_id_token: &prior,
        };
        let mut claims: Claims = serde_json::from_value(payload).unwrap();
        assert_eq!(
            claims.validate("oaiapp_demo", refresh("other"), 150),
            Err(Error::InvalidIdentity)
        );
        assert_eq!(
            claims.validate("oaiapp_demo", refresh("test-sub"), 150),
            Ok(())
        );
        claims.nonce = None;
        assert_eq!(
            claims.validate("oaiapp_demo", refresh("test-sub"), 150),
            Ok(())
        );
        claims.nonce = Some("other-attempt".into());
        assert_eq!(
            claims.validate("oaiapp_demo", refresh("test-sub"), 150),
            Err(Error::InvalidIdentity)
        );
    }
}
