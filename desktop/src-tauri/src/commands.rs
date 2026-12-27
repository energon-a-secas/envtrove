//! Commands the UI calls (through desktop/src/api.ts only). Vault and file operations go to the
//! engine through `vault`, restricted to a list; the one value-returning operation has its own
//! commands, so a value only ever leaves the engine on an explicit Reveal or Copy.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::bridge::{self, BridgeError};
use crate::updates;

/// Operations the UI may run through `vault`. `reveal` is deliberately absent.
const OPS: &[&str] = &[
    "info", "state", "setup", "enroll", "recover", "projects", "projectContents", "deleteProject", "envs", "variables", "set", "unset", "history", "restore",
    "linkFor", "pull", "rootsAdd", "rootsRemove", "find", "lastScan", "library", "importFile", "search", "tidy", "devices", "approve", "revoke", "machines",
];

/// How long a copied value stays on the clipboard if nothing replaced it.
const CLIPBOARD_SECONDS: u64 = 45;

pub fn allowed(op: &str) -> bool {
    OPS.contains(&op)
}

async fn engine(op: &'static str, args: Value) -> Result<Value, BridgeError> {
    tauri::async_runtime::spawn_blocking(move || bridge::call(op, args))
        .await
        .map_err(|e| BridgeError::new(format!("internal error: {e}"), Some("bridge")))?
}

#[tauri::command]
pub async fn vault(op: String, args: Option<Value>) -> Result<Value, BridgeError> {
    let Some(op) = OPS.iter().copied().find(|o| *o == op) else {
        return Err(BridgeError::new(format!("unknown operation {op}"), Some("bad-request")));
    };
    engine(op, args.unwrap_or_else(|| json!({}))).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Slot {
    project_id: String,
    env: String,
    name: String,
}

async fn reveal(slot: &Slot) -> Result<String, BridgeError> {
    let data = engine("reveal", json!({ "projectId": slot.project_id, "env": slot.env, "name": slot.name })).await?;
    data.get("value").and_then(Value::as_str).map(str::to_string).ok_or_else(|| BridgeError::new("the engine returned no value", Some("bridge")))
}

/// Shows one value. The UI masks it again after 30 seconds.
#[tauri::command]
pub async fn reveal_value(slot: Slot) -> Result<String, BridgeError> {
    reveal(&slot).await
}

/// Copies one value to the clipboard without passing it through the UI, marked so clipboard
/// history tools skip it, and clears it after CLIPBOARD_SECONDS if it is still there.
#[tauri::command]
pub async fn copy_value(slot: Slot) -> Result<u64, BridgeError> {
    let value = reveal(&slot).await?;
    let fail = |e: arboard::Error| BridgeError::new(format!("clipboard: {e}"), Some("clipboard"));
    // Setting the clipboard and recording it happen under one lock, so the pending copy is always
    // the one on the clipboard, and a timer never reads it halfway through another copy.
    let generation = {
        let mut pending = PENDING_CLEAR.lock().map_err(|_| BridgeError::new("clipboard: busy", Some("clipboard")))?;
        let mut cb = arboard::Clipboard::new().map_err(fail)?;
        set_concealed(&mut cb, &value).map_err(fail)?;
        let generation = COPIES.fetch_add(1, Ordering::SeqCst) + 1;
        *pending = Some((generation, value));
        generation
    };
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(CLIPBOARD_SECONDS));
        // Only this copy's timer: copying the same value again restarts its 45 seconds.
        clear_clipboard_if(|copy| copy == generation);
    });
    Ok(CLIPBOARD_SECONDS)
}

/// Copies made so far; each copy's timer clears only its own copy.
static COPIES: AtomicU64 = AtomicU64::new(0);

/// The last copy (its number and value) until it is cleared, so quitting clears it too.
static PENDING_CLEAR: Mutex<Option<(u64, String)>> = Mutex::new(None);

/// Clears the clipboard if it still holds the pending copy and `which` picks that copy's number.
fn clear_clipboard_if(which: impl Fn(u64) -> bool) {
    let Ok(mut pending) = PENDING_CLEAR.lock() else { return };
    let Some((_, value)) = pending.take_if(|(copy, _)| which(*copy)) else { return };
    if let Ok(mut cb) = arboard::Clipboard::new() {
        if cb.get_text().is_ok_and(|now| now == value) {
            let _ = cb.clear();
        }
    }
}

/// Clears a copied value now instead of when its 45 seconds are up: the app is quitting or
/// installing an update, and the timer would die with it.
pub fn clear_pending_clipboard() {
    clear_clipboard_if(|_| true);
}

#[cfg(target_os = "macos")]
fn set_concealed(cb: &mut arboard::Clipboard, value: &str) -> Result<(), arboard::Error> {
    use arboard::SetExtApple;
    cb.set().exclude_from_history().text(value)
}

#[cfg(target_os = "windows")]
fn set_concealed(cb: &mut arboard::Clipboard, value: &str) -> Result<(), arboard::Error> {
    use arboard::SetExtWindows;
    cb.set().exclude_from_history().exclude_from_cloud().exclude_from_monitoring().text(value)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn set_concealed(cb: &mut arboard::Clipboard, value: &str) -> Result<(), arboard::Error> {
    cb.set_text(value)
}

/// A native folder picker, run from Rust so the UI needs no file system permission.
#[tauri::command]
pub async fn pick_folder(app: AppHandle, title: Option<String>) -> Result<Option<String>, BridgeError> {
    let (tx, rx) = std::sync::mpsc::channel();
    let mut dialog = app.dialog().file();
    if let Some(t) = title {
        dialog = dialog.set_title(t);
    }
    dialog.pick_folder(move |p| {
        let _ = tx.send(p);
    });
    let picked = tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten())
        .await
        .map_err(|e| BridgeError::new(format!("internal error: {e}"), Some("bridge")))?;
    Ok(picked.and_then(|p| p.into_path().ok()).map(|p| p.display().to_string()))
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// Check GitHub for a new release at start-up and every 6 hours.
    pub check_updates: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self { check_updates: true }
    }
}

fn settings_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("settings.json"))
}

pub fn load_settings(app: &AppHandle) -> Settings {
    settings_file(app).and_then(|f| std::fs::read_to_string(f).ok()).and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

#[tauri::command]
pub fn settings_save(app: AppHandle, settings: Settings) -> Result<(), BridgeError> {
    let file = settings_file(&app).ok_or_else(|| BridgeError::new("no settings folder", None))?;
    let write = || -> std::io::Result<()> {
        std::fs::create_dir_all(file.parent().unwrap_or(&file))?;
        std::fs::write(&file, serde_json::to_vec_pretty(&settings)?)
    };
    write().map_err(|e| BridgeError::new(format!("cannot save settings: {e}"), None))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    version: String,
    os: &'static str,
    arch: &'static str,
    logs_dir: Option<String>,
    updates_configured: bool,
    settings: Settings,
}

#[tauri::command]
pub fn app_info(app: AppHandle) -> AppInfo {
    AppInfo {
        version: app.package_info().version.to_string(),
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        logs_dir: app.path().app_log_dir().ok().map(|p| p.display().to_string()),
        updates_configured: updates::updates_configured(&app),
        settings: load_settings(&app),
    }
}

/// Opens one of a fixed set of pages in the browser; the UI cannot pass an arbitrary URL.
#[tauri::command]
pub fn open_link(app: AppHandle, which: String) -> Result<(), BridgeError> {
    let url = match which.as_str() {
        "tour" => "https://energon-a-secas.github.io/envtrove/#walkthrough",
        "docs" => "https://github.com/energon-a-secas/envtrove#readme",
        "security" => "https://github.com/energon-a-secas/envtrove#security-model",
        "releases" => "https://github.com/energon-a-secas/envtrove/releases",
        "issues" => "https://github.com/energon-a-secas/envtrove/issues",
        "convex" => "https://www.convex.dev/",
        _ => return Err(BridgeError::new("unknown link", Some("bad-request"))),
    };
    app.opener().open_url(url, None::<&str>).map_err(|e| BridgeError::new(format!("cannot open the browser: {e}"), None))
}

/// Shows the log folder in Finder or Explorer.
#[tauri::command]
pub fn open_logs(app: AppHandle) -> Result<(), BridgeError> {
    let dir = app.path().app_log_dir().map_err(|e| BridgeError::new(e.to_string(), None))?;
    std::fs::create_dir_all(&dir).map_err(|e| BridgeError::new(e.to_string(), None))?;
    app.opener().open_path(dir.display().to_string(), None::<&str>).map_err(|e| BridgeError::new(format!("cannot open the folder: {e}"), None))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reveal_is_not_a_vault_operation() {
        assert!(!allowed("reveal"));
        assert!(allowed("projects"));
        assert!(allowed("deleteProject"));
        assert!(!allowed("__proto__"));
    }

    #[test]
    fn settings_default_to_checking() {
        assert!(Settings::default().check_updates);
        let s: Settings = serde_json::from_str(r#"{"checkUpdates":false}"#).unwrap();
        assert!(!s.check_updates);
    }
}
