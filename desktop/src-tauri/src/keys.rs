//! The machine's device keys in the OS keychain, read and written for the bridge.
//!
//! Same entries as the CLI: service `envtrove`, account `device@<vault host>`, the password being
//! the JSON of the four keys exactly as `src/core/keystore.ts` writes it. The CLI reaches them
//! through @napi-rs/keyring, which is built on these same crates with their default store
//! configuration (legacy login keychain on macOS, generic credentials named `<account>.envtrove`
//! on Windows), so a machine enrolled with either one is enrolled in both.
//!
//! The bridge can only name an account of the `device@host` shape; nothing else in the keychain
//! is reachable through it.

use std::sync::OnceLock;

use keyring_core::{Entry, Error as KeyringError};

/// Must equal `SERVICE` in src/core/keystore.ts.
pub const SERVICE: &str = "envtrove";
const FIELDS: [&str; 4] = ["signPub", "signSec", "boxPub", "boxSec"];
const MAX_SECRET: usize = 4096;

/// `device@` followed by a host name, with an optional port (what `keyAccount()` produces from
/// a vault URL; localhost vaults during development carry a port).
pub fn valid_account(account: &str) -> bool {
    let Some(host) = account.strip_prefix("device@") else { return false };
    let (name, port) = match host.rsplit_once(':') {
        Some((n, p)) => (n, Some(p)),
        None => (host, None),
    };
    let name_ok = !name.is_empty()
        && name.len() <= 253
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
        && !name.starts_with(['.', '-']);
    let port_ok = port.is_none_or(|p| !p.is_empty() && p.len() <= 5 && p.chars().all(|c| c.is_ascii_digit()));
    name_ok && port_ok
}

/// A stored secret is the JSON object of the four base64 keys; refuse to store anything else.
pub fn valid_secret(secret: &str) -> bool {
    if secret.len() > MAX_SECRET {
        return false;
    }
    let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(secret) else { return false };
    FIELDS.iter().all(|f| map.get(*f).and_then(|v| v.as_str()).is_some_and(|s| !s.is_empty()))
}

pub fn init_store() -> Result<(), String> {
    static INIT: OnceLock<Result<(), String>> = OnceLock::new();
    INIT.get_or_init(|| {
        #[cfg(target_os = "macos")]
        {
            let store = apple_native_keyring_store::keychain::Store::new().map_err(|e| e.to_string())?;
            keyring_core::set_default_store(store);
            Ok(())
        }
        #[cfg(target_os = "windows")]
        {
            let store = windows_native_keyring_store::Store::new().map_err(|e| e.to_string())?;
            keyring_core::set_default_store(store);
            Ok(())
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            Err("this build has no keychain support for this operating system".to_string())
        }
    })
    .clone()
}

fn entry(account: &str) -> Result<Entry, String> {
    if !valid_account(account) {
        return Err("refused: not an envtrove device account".into());
    }
    init_store()?;
    Entry::new(SERVICE, account).map_err(|e| e.to_string())
}

pub fn load(account: &str) -> Result<Option<String>, String> {
    match entry(account)?.get_password() {
        Ok(secret) => Ok(Some(secret)),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

pub fn save(account: &str, secret: &str) -> Result<(), String> {
    if !valid_secret(secret) {
        return Err("refused: not a set of device keys".into());
    }
    entry(account)?.set_password(secret).map_err(|e| e.to_string())
}

pub fn remove(account: &str) -> Result<(), String> {
    match entry(account)?.delete_credential() {
        Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accounts_are_device_hosts_only() {
        assert!(valid_account("device@quiet-otter-123.convex.site"));
        assert!(valid_account("device@localhost:3210"));
        for bad in ["", "device@", "device@:1", "device@a b", "device@x:", "device@x:123456", "other@x.convex.site", "Device@x", "device@.x", "device@x/y", "device@x:12a"] {
            assert!(!valid_account(bad), "{bad}");
        }
    }

    #[test]
    fn secrets_are_the_four_keys() {
        assert!(valid_secret(r#"{"signPub":"a","signSec":"b","boxPub":"c","boxSec":"d"}"#));
        assert!(!valid_secret(r#"{"signPub":"a","signSec":"b","boxPub":"c"}"#));
        assert!(!valid_secret(r#"{"signPub":"a","signSec":"","boxPub":"c","boxSec":"d"}"#));
        assert!(!valid_secret(r#"["signPub"]"#));
        assert!(!valid_secret("not json"));
        assert!(!valid_secret(&format!(r#"{{"signPub":"{}","signSec":"b","boxPub":"c","boxSec":"d"}}"#, "a".repeat(5000))));
    }

    #[test]
    fn refuses_before_touching_the_keychain() {
        assert!(load("someone-else").is_err());
        assert!(save("device@x.convex.site", "{}").is_err());
    }
}
