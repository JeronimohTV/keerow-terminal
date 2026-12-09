//! Kiro CLI over the Agent Client Protocol: runs `kiro-cli acp` and passes
//! newline-delimited JSON-RPC between it and the frontend.
//!
//! The only program this ever starts is `kiro-cli` with the `acp` subcommand,
//! plus an optional, validated engine flag.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

use crate::pty::find_on_path;

struct Agent {
    stdin: ChildStdin,
    child: Child,
}

#[derive(Default)]
pub struct Agents {
    next_id: AtomicU32,
    procs: Mutex<HashMap<u32, Agent>>,
}

impl Agents {
    pub fn kill_all(&self) {
        if let Ok(mut procs) = self.procs.lock() {
            for (_, mut a) in procs.drain() {
                let _ = a.child.kill();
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
    state.procs.lock().map_err(err)?.insert(id, Agent { stdin, child });

    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            if !line.trim().is_empty() && on_message.send(line).is_err() {
                break;
            }
        }
        // stdout closed: the agent has exited (or is about to).
        let agent = app.state::<Agents>().procs.lock().ok().and_then(|mut p| p.remove(&id));
        let code = agent
            .and_then(|mut a| a.child.wait().ok())
            .and_then(|s| s.code())
            .unwrap_or(-1);
        let _ = on_exit.send(code);
    });

    Ok(Started { id, cwd })
}

/// Send one JSON-RPC message. The frontend sends `JSON.stringify` output, which never contains a raw newline.
#[tauri::command]
pub fn acp_send(state: State<'_, Agents>, id: u32, line: String) -> Result<(), String> {
    if line.contains('\n') {
        return Err("message must be a single line".into());
    }
    let mut procs = state.procs.lock().map_err(err)?;
    let agent = procs.get_mut(&id).ok_or("no such agent")?;
    agent.stdin.write_all(line.as_bytes()).map_err(err)?;
    agent.stdin.write_all(b"\n").map_err(err)?;
    agent.stdin.flush().map_err(err)
}

#[tauri::command]
pub fn acp_stop(state: State<'_, Agents>, id: u32) -> Result<(), String> {
    if let Some(mut a) = state.procs.lock().map_err(err)?.remove(&id) {
        a.child.kill().map_err(err)?;
    }
    Ok(())
}

/// Called when the page loads, alongside `pty_reset`: agents from a previous page have nobody reading them.
#[tauri::command]
pub fn acp_reset(state: State<'_, Agents>) {
    state.kill_all();
}
