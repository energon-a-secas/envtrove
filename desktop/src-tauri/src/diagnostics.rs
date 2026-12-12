//! Logs and crash notes, both in the OS log folder for the app
//! (macOS ~/Library/Logs/io.github.energon-a-secas.envtrove, Windows
//! %LOCALAPPDATA%\io.github.energon-a-secas.envtrove\logs), so a bug report can attach them.
//!
//! - `envtrove.log`: operation names, outcomes and timings. Never a value, a recovery phrase or a
//!   key: nothing that carries one (requests, results, the engine's output) is ever logged.
//! - `crash-<timestamp>.txt`: written by the panic hook; the release profile aborts on panic, so
//!   this note is the only trace a crash leaves. It holds the panic message and location only.

use std::io::Write;
use std::path::{Path, PathBuf};

use tauri_plugin_log::{RotationStrategy, Target, TargetKind, TimezoneStrategy};

pub const LOG_FILE_STEM: &str = "envtrove";
const MAX_LOG_BYTES: u128 = 2 * 1024 * 1024;
const KEEP_LOG_FILES: usize = 3;

pub fn log_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    let mut b = tauri_plugin_log::Builder::new()
        .clear_targets()
        .target(Target::new(TargetKind::LogDir { file_name: Some(LOG_FILE_STEM.into()) }))
        .max_file_size(MAX_LOG_BYTES)
        .rotation_strategy(RotationStrategy::KeepSome(KEEP_LOG_FILES))
        .timezone_strategy(TimezoneStrategy::UseLocal)
        .level(log::LevelFilter::Info)
        .level_for("tao", log::LevelFilter::Warn)
        .level_for("wry", log::LevelFilter::Warn)
        .level_for("reqwest", log::LevelFilter::Warn)
        .level_for("hyper", log::LevelFilter::Warn);
    if cfg!(debug_assertions) {
        b = b.target(Target::new(TargetKind::Stdout));
    }
    b.build()
}

pub fn crash_note(version: &str, when: &str, message: &str, location: Option<&str>) -> String {
    format!(
        "Envtrove crash note\n\
         version: {version}\n\
         os: {os} {arch}\n\
         time: {when}\n\
         panic: {message}\n\
         at: {location}\n\
         \n\
         Please attach this file and envtrove.log to an issue: https://github.com/energon-a-secas/envtrove/issues\n",
        os = std::env::consts::OS,
        arch = std::env::consts::ARCH,
        location = location.unwrap_or("unknown"),
    )
}

fn panic_message(info: &std::panic::PanicHookInfo<'_>) -> String {
    if let Some(s) = info.payload().downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = info.payload().downcast_ref::<String>() {
        s.clone()
    } else {
        "unknown panic payload".to_string()
    }
}

/// Writes a crash note for every panic, then runs the default hook.
pub fn install_panic_hook(dir: PathBuf) {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let now = chrono::Local::now();
        let message = panic_message(info);
        let location = info.location().map(|l| format!("{}:{}", l.file(), l.line()));
        log::error!("panic at {}", location.as_deref().unwrap_or("unknown"));
        write_note(&dir, &now.format("%Y%m%d-%H%M%S").to_string(), &crash_note(env!("CARGO_PKG_VERSION"), &now.to_rfc3339(), &message, location.as_deref()));
        default_hook(info);
    }));
}

fn write_note(dir: &Path, stamp: &str, note: &str) {
    let _ = std::fs::create_dir_all(dir);
    if let Ok(mut f) = std::fs::File::create(dir.join(format!("crash-{stamp}.txt"))) {
        let _ = f.write_all(note.as_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crash_note_has_the_essentials() {
        let n = crash_note("0.2.0", "2026-12-11T10:00:00+00:00", "boom", Some("src/x.rs:3"));
        assert!(n.contains("version: 0.2.0"));
        assert!(n.contains("panic: boom"));
        assert!(n.contains("at: src/x.rs:3"));
        assert!(n.contains(std::env::consts::OS));
        assert!(crash_note("1", "t", "m", None).contains("at: unknown"));
    }
}
