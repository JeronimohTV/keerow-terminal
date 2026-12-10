//! Kiro CLI over the Agent Client Protocol: runs `kiro-cli acp` and passes
//! newline-delimited JSON-RPC between it and the frontend.
//!
//! The only program this ever starts is `kiro-cli` with the `acp` subcommand,
//! plus an optional, validated engine flag.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

use crate::job::Job;
use crate::pty::find_program;

/// Separate locks for stdin and the process: a write stuck on an agent that stopped reading must
/// not stop `acp_stop` from killing it (the kill is what unblocks the write).
struct Agent {
    stdin: Mutex<ChildStdin>,
    child: Mutex<Child>,
    /// Holds the agent and everything it starts (see job.rs). None if the job couldn't be made.
    job: Option<Job>,
}

impl Agent {
    /// Stop the agent and every process it started. Without a job, only the agent itself.
    fn kill(&self) -> std::io::Result<()> {
        let tree = self.job.as_ref().map(Job::kill);
        let own = match self.child.lock() {
            Ok(mut c) => c.kill(),
            Err(_) => Err(std::io::Error::other("agent lock poisoned")),
        };
        // After the job is gone the agent is too, so its own kill may fail with "already exited".
        match tree {
            Some(Ok(())) => Ok(()),
            _ => own,
        }
    }
}

#[derive(Default)]
pub struct Agents {
    next_id: AtomicU32,
    procs: Mutex<HashMap<u32, Arc<Agent>>>,
}

impl Agents {
    pub fn kill_all(&self) {
        // Take them out first, so the map isn't locked while each kill runs.
        let agents: Vec<_> = match self.procs.lock() {
            Ok(mut procs) => procs.drain().map(|(_, a)| a).collect(),
            Err(_) => return,
        };
        for a in agents {
            let _ = a.kill();
        }
    }
}

/// Why the agent stopped: its exit code (-1 when unknown) and the last lines it wrote to
/// stderr, which is where kiro-cli explains a failed start (not signed in, a bad flag).
#[derive(Serialize)]
pub struct Exited {
    code: i32,
    stderr: String,
}

/// One message from kiro-cli: a line of its output, or its exit. They share one channel because the
/// frontend only keeps messages in order within a channel, so a separate exit channel could deliver
/// the exit before the last (large) line.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AgentEvent {
    Line(String),
    Exit(Exited),
}

/// How much of kiro-cli's stderr is kept for the exit message.
const STDERR_TAIL_LINES: usize = 8;

/// Keep only the last `STDERR_TAIL_LINES` non-empty lines of `reader`, reading it to the end so
/// the child never blocks on a full stderr pipe.
fn stderr_tail<R: BufRead>(reader: R) -> String {
    let mut tail = std::collections::VecDeque::with_capacity(STDERR_TAIL_LINES);
    read_lines(reader, 64 * 1024, |line| {
        if tail.len() == STDERR_TAIL_LINES {
            tail.pop_front();
        }
        tail.push_back(line);
        true
    });
    Vec::from(tail).join("\n")
}

#[derive(Serialize)]
pub struct Started {
    id: u32,
    cwd: String,
}

/// Kiro's own launcher exports `KIRO_TRUST_CLASSIFIER_MODE=enforce`; a plain `kiro-cli acp` doesn't,
/// and without it the engine refuses the "approve-for-me" preset ("Unknown policy preset"). So set it
/// unless the user already chose a value.
fn classifier_mode_default(current: Option<&std::ffi::OsStr>) -> Option<&'static str> {
    current.is_none().then_some("enforce")
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[tauri::command(async)]
pub fn acp_start(
    app: AppHandle,
    state: State<'_, Agents>,
    engine: Option<String>,
    cwd: Option<String>,
    on_message: Channel<AgentEvent>,
) -> Result<Started, String> {
    let exe = find_program("kiro-cli").ok_or(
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
    if let Some(mode) = classifier_mode_default(std::env::var_os("KIRO_TRUST_CLASSIFIER_MODE").as_deref()) {
        cmd.env("KIRO_TRUST_CLASSIFIER_MODE", mode);
    }
    cmd.current_dir(&cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().map_err(err)?;
    // Into the job straight away, before it can start anything of its own.
    let job = Job::assign(&child).ok();
    // From here on the process is running: any failure must stop it, or it's left with no owner.
    let (Some(stdin), Some(stdout), Some(stderr)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("kiro-cli started without its pipes".into());
    };
    let id = state.next_id.fetch_add(1, Ordering::Relaxed);
    let agent = Arc::new(Agent { stdin: Mutex::new(stdin), child: Mutex::new(child), job });
    match state.procs.lock() {
        Ok(mut procs) => {
            procs.insert(id, agent);
        }
        Err(e) => {
            let _ = agent.kill();
            if let Ok(mut c) = agent.child.lock() {
                let _ = c.wait();
            }
            return Err(err(e));
        }
    }

    let (stderr_tx, stderr_rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = stderr_tx.send(stderr_tail(BufReader::new(stderr)));
    });
    std::thread::spawn(move || {
        read_lines(BufReader::new(stdout), MAX_LINE, |line| on_message.send(AgentEvent::Line(line)).is_ok());
        // Stdout closed or reading failed. Kill before waiting: if the agent is still running (after
        // a read error), waiting alone would hang and nothing could stop it any more.
        let agent = app.state::<Agents>().procs.lock().ok().and_then(|mut p| p.remove(&id));
        let code = agent
            .and_then(|a| {
                let _ = a.kill(); // the whole tree, so nothing it started keeps the pipes open
                a.child.lock().ok()?.wait().ok()
            })
            .and_then(|s| s.code())
            .unwrap_or(-1);
        // The tree is gone, so the stderr pipe has closed and this returns promptly. The wait is capped
        // in case something outside the job (or a job that couldn't be made) still holds it open.
        let stderr = stderr_rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap_or_default();
        let _ = on_message.send(AgentEvent::Exit(Exited { code, stderr }));
    });

    Ok(Started { id, cwd })
}

/// The longest line accepted from kiro-cli. ACP messages can carry whole files, so this is
/// generous; it only stops a runaway line (or one with no newline) from using unbounded memory.
const MAX_LINE: usize = 64 * 1024 * 1024;

/// Hand each non-empty line to `on_line`, decoded lossily: `lines()` fails on any invalid UTF-8
/// byte, which would end the loop while the agent keeps running with nobody reading it. A line
/// longer than `max` bytes is skipped whole. Stops at end of input, on a read error, or when
/// `on_line` returns false.
fn read_lines<R: BufRead>(mut reader: R, max: usize, mut on_line: impl FnMut(String) -> bool) {
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match Read::take(&mut reader, max as u64 + 1).read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        if buf.len() > max && !buf.ends_with(b"\n") {
            // Too long: drop the rest of it, up to its newline, without keeping it in memory.
            loop {
                buf.clear();
                match Read::take(&mut reader, max as u64).read_until(b'\n', &mut buf) {
                    Ok(0) | Err(_) => return,
                    Ok(_) if buf.ends_with(b"\n") => break,
                    Ok(_) => {}
                }
            }
            continue;
        }
        // Valid UTF-8 (every real ACP line) becomes the String without copying: the buffer is handed
        // over as it is. Only a line with invalid bytes takes the lossy, copying path.
        let mut line = match String::from_utf8(std::mem::take(&mut buf)) {
            Ok(s) => s,
            Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
        };
        let end = line.trim_end_matches(['\r', '\n']).len();
        line.truncate(end);
        if !line.trim().is_empty() && !on_line(line) {
            return;
        }
    }
}

/// A message for kiro-cli's stdin: one line of valid JSON. A `\r` or `\n` inside it would split
/// it into two lines on the agent's side.
fn check_line(line: &str) -> Result<(), String> {
    if line.contains(['\n', '\r']) {
        return Err("message must be a single line".into());
    }
    serde_json::from_str::<serde::de::IgnoredAny>(line).map_err(|e| format!("message isn't valid JSON: {e}"))?;
    Ok(())
}

/// Send one JSON-RPC message. The frontend sends `JSON.stringify` output, which never contains a raw newline.
/// `async` runs it on the thread pool, not the main thread, and the map lock is only held for the lookup.
#[tauri::command(async)]
pub fn acp_send(state: State<'_, Agents>, id: u32, line: String) -> Result<(), String> {
    check_line(&line)?;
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
        a.kill().map_err(err)?;
    }
    Ok(())
}

/// Called when the page loads, alongside `pty_reset`: agents from a previous page have nobody reading them.
#[tauri::command(async)]
pub fn acp_reset(state: State<'_, Agents>) {
    state.kill_all();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(input: &[u8], max: usize) -> Vec<String> {
        let mut out = Vec::new();
        read_lines(input, max, |l| {
            out.push(l);
            true
        });
        out
    }

    #[test]
    fn reads_lines_lossily_and_skips_blank_ones() {
        let input = b"{\"a\":1}\r\n\n  \n{\"b\":\"\xff\"}\nlast-without-newline";
        assert_eq!(lines(input, 1024), vec!["{\"a\":1}", "{\"b\":\"\u{fffd}\"}", "last-without-newline"]);
    }

    #[test]
    fn skips_an_overlong_line_and_carries_on() {
        let long = "x".repeat(50);
        let input = format!("ok1\n{long}\nok2\n{long}");
        assert_eq!(lines(input.as_bytes(), 10), vec!["ok1", "ok2"]);
        // Exactly at the limit is fine.
        assert_eq!(lines(b"0123456789\nnext\n", 10), vec!["0123456789", "next"]);
    }

    #[test]
    fn stops_when_the_receiver_is_gone() {
        let mut seen = 0;
        read_lines(&b"a\nb\nc\n"[..], 100, |_| {
            seen += 1;
            false
        });
        assert_eq!(seen, 1);
    }

    #[test]
    fn keeps_the_end_of_stderr() {
        let input: String = (1..=20).map(|n| format!("line {n}\n")).collect();
        let tail = stderr_tail(input.as_bytes());
        assert_eq!(tail.lines().count(), STDERR_TAIL_LINES);
        assert!(tail.starts_with("line 13") && tail.ends_with("line 20"), "{tail}");
        assert_eq!(stderr_tail(&b""[..]), "");
    }

    #[test]
    fn sets_the_classifier_mode_unless_the_user_has_one() {
        assert_eq!(classifier_mode_default(None), Some("enforce"));
        assert_eq!(classifier_mode_default(Some(std::ffi::OsStr::new("off"))), None);
    }

    #[test]
    fn only_single_line_json_is_sent() {
        assert!(check_line(r#"{"jsonrpc":"2.0","id":1,"method":"x"}"#).is_ok());
        assert!(check_line("{\"a\":1}\r").is_err());
        assert!(check_line("{\"a\":\n1}").is_err());
        assert!(check_line("not json").is_err());
        assert!(check_line("").is_err());
    }
}