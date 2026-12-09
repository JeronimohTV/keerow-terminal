//! Kiro CLI over the Agent Client Protocol: runs `kiro-cli acp` and passes
//! newline-delimited JSON-RPC between it and the frontend.
//!
//! The only program this ever starts is `kiro-cli` with the `acp` subcommand,
//! plus an optional, validated engine flag.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

use crate::pty::find_on_path;

/// Separate locks for stdin and the process: a write stuck on an agent that stopped reading must
/// not stop `acp_stop` from killing it (the kill is what unblocks the write).
struct Agent {
    stdin: Mutex<ChildStdin>,
    child: Mutex<Child>,
}

#[derive(Default)]
pub struct Agents {
    next_id: AtomicU32,
    procs: Mutex<HashMap<u32, Arc<Agent>>>,
}

impl Agents {
    pub fn kill_all(&self) {
        if let Ok(mut procs) = self.procs.lock() {
            for (_, a) in procs.drain() {
                if let Ok(mut c) = a.child.lock() {
                    let _ = c.kill();
                }
            }
        }
    }
}

#[derive(Serialize)]
pub struct Started {
    id: u32,
    cwd: String,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[tauri::command]
pub fn acp_start(
    app: AppHandle,
    state: State<'_, Agents>,
    engine: Option<String>,
    cwd: Option<String>,
    on_message: Channel<String>,
    on_exit: Channel<i32>,
) -> Result<Started, String> {
    let exe = find_on_path("kiro-cli.exe").ok_or(
        "kiro-cli wasn't found on PATH. Install it from https://kiro.dev/cli/ and sign in with `kiro-cli login`.",
    )?;
    let cwd = crate::dirs::start_dir(cwd.as_deref())?.display().to_string();

    let mut cmd = Command::new(exe);
    cmd.arg("acp");
    match engine.as_deref() {
        None => {}
        Some(e @ ("v2" | "v3")) => {
            cmd.args(["--agent-engine", e]);
        }
        Some(_) => return Err("unknown engine".into()),
    }
    cmd.current_dir(&cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().map_err(err)?;
    let stdin = child.stdin.take().ok_or("no stdin")?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let id = state.next_id.fetch_add(1, Ordering::Relaxed);
    state.procs.lock().map_err(err)?.insert(id, Arc::new(Agent { stdin: Mutex::new(stdin), child: Mutex::new(child) }));

    std::thread::spawn(move || {
        // Read raw bytes and decode lossily: `lines()` fails on any invalid UTF-8 byte, which would
        // end this loop while the agent keeps running with nobody reading it.
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::new();
        loop {
            buf.clear();
            match reader.read_until(b'\n', &mut buf) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let line = String::from_utf8_lossy(&buf);
                    let line = line.trim_end_matches(['\r', '\n']);
                    if !line.trim().is_empty() && on_message.send(line.to_string()).is_err() {
                        break;
                    }
                }
            }
        }
        // Stdout closed or reading failed. Kill before waiting: if the agent is still running (after
        // a read error), waiting alone would hang and nothing could stop it any more.
        let agent = app.state::<Agents>().procs.lock().ok().and_then(|mut p| p.remove(&id));
        let code = agent
            .and_then(|a| {
                let mut c = a.child.lock().ok()?;
                let _ = c.kill();
                c.wait().ok()
            })
            .and_then(|s| s.code())
            .unwrap_or(-1);
        let _ = on_exit.send(code);
    });

    Ok(Started { id, cwd })
}

/// Send one JSON-RPC message. The frontend sends `JSON.stringify` output, which never contains a raw newline.
/// `async` runs it on the thread pool, not the main thread, and the map lock is only held for the lookup.
#[tauri::command(async)]
pub fn acp_send(state: State<'_, Agents>, id: u32, line: String) -> Result<(), String> {
    if line.contains('\n') {
        return Err("message must be a single line".into());
    }
    let agent = state.procs.lock().map_err(err)?.get(&id).cloned().ok_or("no such agent")?;
    let mut stdin = agent.stdin.lock().map_err(err)?;
    stdin.write_all(line.as_bytes()).map_err(err)?;
    stdin.write_all(b"\n").map_err(err)?;
    stdin.flush().map_err(err)
}

#[tauri::command(async)]
pub fn acp_stop(state: State<'_, Agents>, id: u32) -> Result<(), String> {
    let removed = state.procs.lock().map_err(err)?.remove(&id);
    if let Some(a) = removed {
        a.child.lock().map_err(err)?.kill().map_err(err)?;
    }
    Ok(())
}

/// Called when the page loads, alongside `pty_reset`: agents from a previous page have nobody reading them.
#[tauri::command]
pub fn acp_reset(state: State<'_, Agents>) {
    state.kill_all();
}
