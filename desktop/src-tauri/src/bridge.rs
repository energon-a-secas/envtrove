//! Runs the sidecar (`envtrove-bridge`, the envtrove engine compiled into one executable) for one
//! request: writes the request line, answers its keychain questions, reads its result line.
//! The protocol is described in src/app/protocol.ts.
//!
//! Requests and results can hold a value (a `set`, a `reveal`), so nothing here logs or keeps
//! their content: the log gets the operation name, the outcome code and the time taken.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::keys;

/// What the UI receives when an operation fails. `code` is one of the bridge's ErrorCodes
/// (src/app/protocol.ts) or `bridge` when the sidecar itself could not run.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct BridgeError {
    pub message: String,
    pub code: Option<String>,
}

impl BridgeError {
    pub fn new(message: impl Into<String>, code: Option<&str>) -> Self {
        Self { message: message.into(), code: code.map(str::to_string) }
    }
    fn bridge(message: impl Into<String>) -> Self {
        Self::new(message, Some("bridge"))
    }
}

pub type Result<T> = std::result::Result<T, BridgeError>;

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum Message {
    Keys { id: u64, action: String, account: String, secret: Option<String> },
    Result { ok: bool, data: Option<Value>, error: Option<String>, code: Option<String> },
}

/// Answers one keychain question from the bridge.
fn answer_keys(id: u64, action: &str, account: &str, secret: Option<&str>) -> Value {
    let outcome = match action {
        "load" => keys::load(account).map(|s| json!({ "id": id, "ok": true, "secret": s })),
        "save" => match secret {
            Some(s) => keys::save(account, s).map(|_| json!({ "id": id, "ok": true })),
            None => Err("save without keys".to_string()),
        },
        "remove" => keys::remove(account).map(|_| json!({ "id": id, "ok": true })),
        _ => Err(format!("unknown keychain action {action}")),
    };
    let reply = outcome.unwrap_or_else(|e| json!({ "id": id, "ok": false, "error": e }));
    log::info!("keychain {action}: {}", if reply["ok"] == json!(true) { "ok" } else { "refused or failed" });
    reply
}

/// How long one operation may run. Find and tidy walk folders (a whole home folder takes a
/// while); the rest are a few vault round trips, plus a keychain prompt a person may answer.
fn timeout_for(op: &str) -> Duration {
    match op {
        "find" | "tidy" => Duration::from_secs(15 * 60),
        _ => Duration::from_secs(5 * 60),
    }
}

/// The sidecar sits next to the app's own executable: Tauri copies `binaries/envtrove-bridge-<triple>`
/// there without the triple, in development builds and in the installed bundle alike.
pub fn sidecar_path() -> Result<PathBuf> {
    let exe = std::env::current_exe().map_err(|e| BridgeError::bridge(format!("cannot locate the app: {e}")))?;
    let dir = exe.parent().ok_or_else(|| BridgeError::bridge("cannot locate the app folder"))?;
    let path = dir.join(format!("envtrove-bridge{}", std::env::consts::EXE_SUFFIX));
    if !path.is_file() {
        return Err(BridgeError::bridge(format!("the envtrove engine is missing from {}; reinstall the app", dir.display())));
    }
    Ok(path)
}

/// A GUI app on macOS starts with PATH=/usr/bin:/bin:/usr/sbin:/sbin; the engine runs `git`, which
/// people often install with Homebrew. Puts the usual folders first, as a terminal does, so a
/// Homebrew git wins over /usr/bin/git, which only works with the Command Line Tools installed
/// (no-op elsewhere).
fn search_path() -> Option<std::ffi::OsString> {
    let current = std::env::var_os("PATH").unwrap_or_default();
    if !cfg!(target_os = "macos") {
        return Some(current);
    }
    let first: Vec<PathBuf> = ["/opt/homebrew/bin", "/usr/local/bin"].iter().map(PathBuf::from).collect();
    let rest = std::env::split_paths(&current).filter(|p| !first.contains(p));
    std::env::join_paths(first.iter().cloned().chain(rest)).ok()
}

fn command(path: &PathBuf) -> Command {
    let mut cmd = Command::new(path);
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // The engine is Node: never let the environment inject code or flags into it.
    for var in ["NODE_OPTIONS", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE"] {
        cmd.env_remove(var);
    }
    if let Some(p) = search_path() {
        cmd.env("PATH", p);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
        // The engine runs `git` inside the repos it scans. Windows would look for git.exe in that
        // repo before PATH, so a planted one would run; this turns that lookup off for the
        // engine and everything it starts.
        cmd.env("NoDefaultCurrentDirectoryInExePath", "1");
    }
    cmd
}

/// Engines running now, so the app can stop them when it quits (their timeout dies with it).
static CHILDREN: Mutex<Vec<Arc<Mutex<Child>>>> = Mutex::new(Vec::new());

/// Stops every running engine. Called when the app exits.
pub fn kill_all() {
    let Ok(children) = CHILDREN.lock() else { return };
    for child in children.iter() {
        // A child being waited on is already exiting; do not block the exit on it.
        if let Ok(mut c) = child.try_lock() {
            let _ = c.kill();
        }
    }
}

/// Operations running now; the updater waits until this is zero.
pub static IN_FLIGHT: AtomicUsize = AtomicUsize::new(0);

struct InFlight;
impl InFlight {
    fn start() -> Self {
        IN_FLIGHT.fetch_add(1, Ordering::SeqCst);
        InFlight
    }
}
impl Drop for InFlight {
    fn drop(&mut self) {
        IN_FLIGHT.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Runs one operation to completion. Blocking: call it from a blocking task.
pub fn call(op: &str, args: Value) -> Result<Value> {
    let _guard = InFlight::start();
    let started = Instant::now();
    let path = sidecar_path()?;
    let out = run(&path, op, args, timeout_for(op));
    let ms = started.elapsed().as_millis();
    match &out {
        Ok(_) => log::info!("{op}: ok in {ms} ms"),
        Err(e) => log::warn!("{op}: failed ({}) in {ms} ms", e.code.as_deref().unwrap_or("error")),
    }
    out
}

fn run(path: &PathBuf, op: &str, args: Value, timeout: Duration) -> Result<Value> {
    let mut child = command(path).spawn().map_err(|e| BridgeError::bridge(format!("cannot start the envtrove engine: {e}")))?;
    let mut stdin = child.stdin.take().ok_or_else(|| BridgeError::bridge("no stdin"))?;
    let stdout = child.stdout.take().ok_or_else(|| BridgeError::bridge("no stdout"))?;
    let mut stderr = child.stderr.take().ok_or_else(|| BridgeError::bridge("no stderr"))?;
    let child: Arc<Mutex<Child>> = Arc::new(Mutex::new(child));
    if let Ok(mut all) = CHILDREN.lock() {
        all.push(child.clone());
    }

    // Drain stderr so a chatty engine never blocks; keep only the tail, for a crash message.
    let err_tail = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stderr.read_to_end(&mut buf);
        let start = buf.len().saturating_sub(2000);
        String::from_utf8_lossy(&buf[start..]).trim().to_string()
    });

    // Kill the engine if it outlives its time; the read loop below then sees the pipe close.
    let (done_tx, done_rx) = mpsc::channel::<()>();
    let watchdog = {
        let child = child.clone();
        std::thread::spawn(move || {
            if done_rx.recv_timeout(timeout) == Err(mpsc::RecvTimeoutError::Timeout) {
                let _ = child.lock().map(|mut c| c.kill());
                return true;
            }
            false
        })
    };

    let request = json!({ "op": op, "args": args });
    let mut result: Option<Result<Value>> = None;
    if writeln!(stdin, "{request}").and_then(|_| stdin.flush()).is_ok() {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            match serde_json::from_str::<Message>(&line) {
                Ok(Message::Keys { id, action, account, secret }) => {
                    let reply = answer_keys(id, &action, &account, secret.as_deref());
                    if writeln!(stdin, "{reply}").and_then(|_| stdin.flush()).is_err() {
                        break;
                    }
                }
                Ok(Message::Result { ok: true, data, .. }) => {
                    result = Some(Ok(data.unwrap_or(Value::Null)));
                    break;
                }
                Ok(Message::Result { ok: false, error, code, .. }) => {
                    result = Some(Err(BridgeError { message: error.unwrap_or_else(|| "the operation failed".into()), code }));
                    break;
                }
                Err(_) => {} // not a protocol line; the engine never writes one, so ignore it
            }
        }
    }
    drop(stdin);
    let _ = done_tx.send(());
    let timed_out = watchdog.join().unwrap_or(false);
    let status = child.lock().ok().and_then(|mut c| c.wait().ok());
    if let Ok(mut all) = CHILDREN.lock() {
        all.retain(|c| !Arc::ptr_eq(c, &child));
    }
    let tail = err_tail.join().unwrap_or_default();

    match result {
        Some(r) => r,
        None if timed_out => Err(BridgeError::new(format!("{op} took longer than {} minutes and was stopped", timeout.as_secs() / 60), Some("timeout"))),
        None => {
            let how = status.map(|s| s.to_string()).unwrap_or_else(|| "an unknown status".into());
            let detail = tail.lines().last().unwrap_or("no output").to_string();
            Err(BridgeError::bridge(format!("the envtrove engine stopped with {how}: {detail}")))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_parse() {
        let m: Message = serde_json::from_str(r#"{"t":"keys","id":1,"action":"load","account":"device@x"}"#).unwrap();
        assert!(matches!(m, Message::Keys { id: 1, .. }));
        let m: Message = serde_json::from_str(r#"{"t":"result","ok":false,"error":"no","code":"not-ignored"}"#).unwrap();
        assert!(matches!(m, Message::Result { ok: false, .. }));
        let m: Message = serde_json::from_str(r#"{"t":"result","ok":true,"data":{"a":1}}"#).unwrap();
        assert!(matches!(m, Message::Result { ok: true, data: Some(_), .. }));
    }

    #[test]
    fn keychain_answers_refuse_foreign_accounts_and_bad_actions() {
        let r = answer_keys(7, "load", "not-a-device", None);
        assert_eq!(r["id"], 7);
        assert_eq!(r["ok"], false);
        let r = answer_keys(8, "steal", "device@x.convex.site", None);
        assert_eq!(r["ok"], false);
        let r = answer_keys(9, "save", "device@x.convex.site", None);
        assert_eq!(r["ok"], false);
    }

    #[test]
    fn long_walks_get_longer() {
        assert!(timeout_for("find") > timeout_for("projects"));
    }
}
