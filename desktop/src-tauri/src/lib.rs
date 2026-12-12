//! Envtrove desktop app: a Tauri shell around the envtrove engine.
//!
//! The UI (desktop/src) talks to Rust only through the commands in `commands` and `updates`.
//! Vault work runs in the sidecar (`bridge`), which asks this process for the device keys; the
//! keys live in the OS keychain under the same names the envtrove CLI uses (`keys`).

pub mod bridge;
pub mod commands;
pub mod diagnostics;
pub mod keys;
pub mod updates;

use tauri::Manager;

pub fn run() {
    if let Err(e) = keys::init_store() {
        eprintln!("keychain unavailable: {e}");
    }
    tauri::Builder::default()
        .plugin(diagnostics::log_plugin())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updates::PendingUpdate::default())
        .setup(|app| {
            if let Ok(dir) = app.path().app_log_dir() {
                diagnostics::install_panic_hook(dir);
            }
            log::info!("Envtrove {} on {} {}", app.package_info().version, std::env::consts::OS, std::env::consts::ARCH);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::vault,
            commands::reveal_value,
            commands::copy_value,
            commands::pick_folder,
            commands::app_info,
            commands::settings_save,
            commands::open_link,
            commands::open_logs,
            updates::check_for_updates,
            updates::install_update,
        ])
        .build(tauri::generate_context!())
        .expect("error while starting Envtrove")
        .run(|_app, event| {
            if let tauri::RunEvent::Exit = event {
                // Timers and timeouts die with the app: clear a copied value and stop any engine.
                commands::clear_pending_clipboard();
                bridge::kill_all();
            }
        });
}
