//! Shell sessions over ConPTY (via portable-pty).
//!
//! The frontend never chooses the program to run: it asks for "a shell" and the
//! backend picks a known one. That keeps the command surface small.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::ipc::{Channel, Response};
use tauri::{AppHandle, Manager, State};

/// One lock per part, so a write stuck on a shell that stopped reading can't block resizing or
/// killing it (the killer is what unblocks the write), nor any other pane's commands.
struct Session {
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
}

#[derive(Default)]
pub struct Ptys {
    next_id: AtomicU32,
    sessions: Mutex<HashMap<u32, Arc<Session>>>,
}

impl Ptys {
    /// Kill every running shell. Called when the app exits.
    pub fn kill_all(&self) {
        if let Ok(mut sessions) = self.sessions.lock() {
            for (_, s) in sessions.drain() {
                if let Ok(mut k) = s.killer.lock() {
                    let _ = k.kill();
                }
            }
        }
    }
}

#[derive(Serialize)]
pub struct Spawned {
    id: u32,
    shell: String,
    /// Secret the shell's `kiro-cli` function puts in its open-kiro OSC; empty for shells without one.
    token: String,
}

/// 128 random bits as hex, from the OS's random number generator.
fn new_token() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| format!("No randomness for the shell token: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

pub(crate) fn find_on_path(exe: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|dir| dir.join(exe))
        .find(|p| p.is_file())
}

/// A shell the user can open. The frontend only ever sends an `id` from this list.
#[derive(Serialize, Clone)]
pub struct Profile {
    id: &'static str,
    name: &'static str,
    #[serde(skip)]
    program: PathBuf,
    #[serde(skip)]
    kind: ShellKind,
}

#[derive(Clone, Copy, PartialEq)]
enum ShellKind {
    PowerShell,
    Cmd,
    Bash,
    Wsl,
}

/// Shells found on this machine, default first: PowerShell 7 if installed, otherwise Windows PowerShell.
fn detect_profiles() -> Vec<Profile> {
    let mut list = Vec::new();
    let mut add = |id, name, program: PathBuf, kind| list.push(Profile { id, name, program, kind });
    if let Some(p) = find_on_path("pwsh.exe") {
        add("pwsh", "PowerShell", p, ShellKind::PowerShell);
    }
    add("powershell", "Windows PowerShell", PathBuf::from("powershell.exe"), ShellKind::PowerShell);
    add("cmd", "Command Prompt", PathBuf::from("cmd.exe"), ShellKind::Cmd);
    let program_files = std::env::var_os("ProgramFiles").map(PathBuf::from);
    if let Some(bash) = program_files.map(|p| p.join(r"Git\bin\bash.exe")).filter(|p| p.is_file()) {
        add("git-bash", "Git Bash", bash, ShellKind::Bash);
    }
    if let Some(wsl) = find_on_path("wsl.exe") {
        add("wsl", "WSL", wsl, ShellKind::Wsl);
    }
    list
}

#[tauri::command]
pub fn pty_profiles() -> Vec<Profile> {
    detect_profiles()
}

/// Called when the page loads. After a reload (dev hot reload, F5) the old page's shells
/// have nobody reading them, so close them. One window means this can't hit live panes.
#[tauri::command]
pub fn pty_reset(state: State<'_, Ptys>) {
    state.kill_all();
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Runs at shell start, after the user's profile.
/// - Replaces PowerShell's default prompt ("PS C:\path> ") with one without the "PS " prefix.
///   A custom prompt from the user's profile is left alone.
/// - Defines `kiro-cli` so that `kiro-cli` or `kiro-cli chat` on its own opens a keerow Kiro pane in the
///   current folder (private OSC 7777, folder base64-encoded). Any other arguments run the real CLI;
///   `kiro-cli --classic` runs Kiro's own interface in the shell.
/// - The OSC carries this shell's secret token (KEEROW_TOKEN, read once, then removed from the
///   environment so programs started in the shell don't inherit it). The pane ignores the OSC
///   without it, so text a program prints (a file, an ssh session, a build log) can't fake it.
const STARTUP_SCRIPT: &str = r#"
$script:keerowToken = $env:KEEROW_TOKEN
Remove-Item Env:KEEROW_TOKEN -ErrorAction SilentlyContinue
if ((Get-Command prompt).ScriptBlock.ToString() -match '"PS \$\(') {
  function global:prompt { "$($executionContext.SessionState.Path.CurrentLocation)$('>' * ($nestedPromptLevel + 1)) " }
}
function global:kiro-cli {
  $exe = Get-Command kiro-cli -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($args.Count -eq 0 -or ($args.Count -eq 1 -and $args[0] -eq 'chat')) {
    $dir = (Get-Location).ProviderPath
    $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($dir))
    [Console]::Write("$([char]27)]7777;keerow;open-kiro;$script:keerowToken;$b64$([char]7)")
    return
  }
  if (-not $exe) { Write-Error 'kiro-cli is not installed or not on PATH.'; return }
  $rest = @($args | Where-Object { $_ -ne '--classic' })
  if ($args -contains '--classic' -and $rest.Count -eq 0) { $rest = @('chat') }
  & $exe.Source @rest
}
"#;

/// PowerShell's -EncodedCommand takes base64 of UTF-16LE text, which avoids
/// any quoting problems on the command line.
fn encode_command(script: &str) -> String {
    const ABC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().enumerate().fold(0u32, |acc, (i, b)| acc | (*b as u32) << (16 - 8 * i));
        for i in 0..4 {
            out.push(if i <= chunk.len() { ABC[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

#[tauri::command]
pub fn pty_spawn(
    app: AppHandle,
    state: State<'_, Ptys>,
    profile: String,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    on_data: Channel<Response>,
    on_exit: Channel<u32>,
) -> Result<Spawned, String> {
    let profile = detect_profiles()
        .into_iter()
        .find(|p| p.id == profile)
        .ok_or("unknown profile")?;
    let pair = native_pty_system()
        .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(err)?;

    let mut cmd = CommandBuilder::new(&profile.program);
    let mut token = String::new();
    match profile.kind {
        ShellKind::PowerShell => {
            token = new_token()?;
            cmd.args(["-NoLogo", "-NoExit", "-EncodedCommand", &encode_command(STARTUP_SCRIPT)]);
            cmd.env("KEEROW_TOKEN", &token);
        }
        ShellKind::Bash => {
            cmd.args(["--login", "-i"]);
            cmd.env("TERM", "xterm-256color");
        }
        ShellKind::Cmd | ShellKind::Wsl => {}
    }
    cmd.cwd(crate::dirs::start_dir(cwd.as_deref())?);
    cmd.env("TERM_PROGRAM", "keerow-terminal");
    cmd.env("COLORTERM", "truecolor");

    let mut child = pair.slave.spawn_command(cmd).map_err(err)?;
    drop(pair.slave);

    let mut reader = pair.master.try_clone_reader().map_err(err)?;
    let writer = pair.master.take_writer().map_err(err)?;
    let killer = child.clone_killer();
    let id = state.next_id.fetch_add(1, Ordering::Relaxed);

    state
        .sessions
        .lock()
        .map_err(err)?
        .insert(
            id,
            Arc::new(Session {
                master: Mutex::new(pair.master),
                writer: Mutex::new(writer),
                killer: Mutex::new(killer),
            }),
        );

    // Output: raw bytes straight to the frontend. xterm.js decodes UTF-8 across chunk boundaries.
    std::thread::spawn(move || {
        let mut buf = [0u8; 16 * 1024];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if on_data.send(Response::new(buf[..n].to_vec())).is_err() {
                        break;
                    }
                }
            }
        }
    });

    // Exit: dropping the session closes the PTY, which also ends the reader thread.
    std::thread::spawn(move || {
        let code = child.wait().map(|s| s.exit_code()).unwrap_or(1);
        if let Ok(mut sessions) = app.state::<Ptys>().sessions.lock() {
            sessions.remove(&id);
        }
        let _ = on_exit.send(code);
    });

    Ok(Spawned { id, shell: profile.name.into(), token })
}

/// The map lock is only held to look the session up, never while writing.
fn session(state: &Ptys, id: u32) -> Result<Arc<Session>, String> {
    state.sessions.lock().map_err(err)?.get(&id).cloned().ok_or_else(|| "no such session".to_string())
}

// `async` runs these on the thread pool instead of the main thread, so a stuck write can't freeze the window.
#[tauri::command(async)]
pub fn pty_write(state: State<'_, Ptys>, id: u32, data: String) -> Result<(), String> {
    let s = session(&state, id)?;
    let mut w = s.writer.lock().map_err(err)?;
    w.write_all(data.as_bytes()).map_err(err)?;
    w.flush().map_err(err)
}

#[tauri::command(async)]
pub fn pty_resize(state: State<'_, Ptys>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let s = session(&state, id)?;
    let m = s.master.lock().map_err(err)?;
    m.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }).map_err(err)
}

#[tauri::command(async)]
pub fn pty_kill(state: State<'_, Ptys>, id: u32) -> Result<(), String> {
    let removed = state.sessions.lock().map_err(err)?.remove(&id);
    if let Some(s) = removed {
        s.killer.lock().map_err(err)?.kill().map_err(err)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::encode_command;

    #[test]
    fn encodes_like_powershell() {
        // [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes(...))
        assert_eq!(encode_command("a"), "YQA=");
        assert_eq!(encode_command("ab"), "YQBiAA==");
        assert_eq!(encode_command("abc"), "YQBiAGMA");
    }
}
