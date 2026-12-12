//! Self-update through the Tauri updater plugin.
//!
//! The UI calls `check_for_updates` at start-up and every 6 hours (unless turned off in Settings)
//! and from Settings. A found update is downloaded in the background and kept in memory;
//! `install_update` applies it only when no operation is running. The signed `latest.json` comes
//! from the GitHub release (.github/workflows/release.yml). A build made without the updater
//! public key in tauri.conf.json cannot verify an update, so it reports that instead of checking.

use std::sync::atomic::Ordering;
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::bridge::{BridgeError, IN_FLIGHT};

#[derive(Default)]
pub struct PendingUpdate(Mutex<Option<(Update, Vec<u8>)>>);

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    pub current_version: String,
    pub notes: Option<String>,
    pub date: Option<String>,
}

fn info(u: &Update) -> UpdateInfo {
    UpdateInfo { version: u.version.clone(), current_version: u.current_version.clone(), notes: u.body.clone(), date: u.date.map(|d| d.to_string()) }
}

fn err(e: impl std::fmt::Display) -> BridgeError {
    BridgeError::new(format!("update: {e}"), Some("update"))
}

/// True when this build carries the updater's public key (release builds made with the key).
pub fn updates_configured(app: &AppHandle) -> bool {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("pubkey"))
        .and_then(|k| k.as_str())
        .is_some_and(|k| !k.trim().is_empty())
}

/// Checks the release feed. Returns the update once it is downloaded and ready to install, or
/// `None` when Envtrove is current.
#[tauri::command]
pub async fn check_for_updates(app: AppHandle, pending: State<'_, PendingUpdate>) -> Result<Option<UpdateInfo>, BridgeError> {
    if !updates_configured(&app) {
        return Err(BridgeError::new("this build was made without an update key, so it cannot update itself; download new versions from GitHub", Some("no-updater")));
    }
    let Some(update) = app.updater().map_err(err)?.check().await.map_err(err)? else {
        log::info!("update check: {} is current", app.package_info().version);
        return Ok(None);
    };
    if let Some((ready, _)) = pending.0.lock().unwrap().as_ref() {
        if ready.version == update.version {
            return Ok(Some(info(ready)));
        }
    }
    log::info!("update check: {} available, downloading", update.version);
    let bytes = update.download(|_, _| {}, || {}).await.map_err(err)?;
    let out = info(&update);
    *pending.0.lock().unwrap() = Some((update, bytes));
    Ok(Some(out))
}

/// Installs the downloaded update, refusing while an operation runs. On Windows the installer
/// closes and reopens the app; on macOS the UI calls `relaunch()` when this returns.
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<(), BridgeError> {
    let busy = IN_FLIGHT.load(Ordering::SeqCst);
    if busy > 0 {
        return Err(BridgeError::new(format!("{busy} operation(s) still running; the update waits until they finish"), Some("busy")));
    }
    let pending = app.state::<PendingUpdate>();
    let (update, bytes) = pending.0.lock().unwrap().take().ok_or_else(|| BridgeError::new("no update is ready", Some("update")))?;
    log::info!("installing update {}", update.version);
    // On Windows the installer takes over and this process ends without an exit event.
    crate::commands::clear_pending_clipboard();
    crate::bridge::kill_all();
    if let Err(e) = update.install(&bytes) {
        // Keep it, so "Restart and update" can be tried again without downloading it again.
        pending.0.lock().unwrap().get_or_insert((update, bytes));
        // The updater hides the windows before it starts the Windows installer; if that start
        // fails, bring the window back, or the app keeps running out of sight.
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.show();
            let _ = w.set_focus();
        }
        return Err(err(e));
    }
    Ok(())
}
