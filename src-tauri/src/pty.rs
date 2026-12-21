//! Shell sessions over ConPTY (via portable-pty).
//!
//! The frontend never chooses the program to run: it asks for "a shell" and the
//! backend picks a known one. That keeps the command surface small.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::ipc::{Channel, Response};
use tauri::{AppHandle, Manager, State};

/// One lock per part, so a write stuck on a shell that stopped reading can't block resizing or
/// killing it (the killer is what unblocks the write), nor any other pane's commands.
struct Session {
    flow: Arc<Flow>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<ShellKiller>,
}

/// How much output may sit unacknowledged in the web view before the reader stops reading the shell.
const FLOW_HIGH: usize = 1024 * 1024;
/// How long the reader waits for an acknowledgement before it stops holding the shell back, in case the
/// page that should send them is gone or stuck.
const FLOW_STALL: Duration = Duration::from_secs(10);

/// Back-pressure between one shell and the web view. Without it, `yes` or `cat bigfile` makes output
/// pile up in the web view faster than xterm can draw it. The reader counts the bytes it has sent,
/// the web view reports the bytes it has drawn (`pty_ack`), and the reader pauses while too many are
/// outstanding. A paused reader stops draining the console, so the shell itself blocks on its next write.
struct Flow {
    state: Mutex<FlowState>,
    resumed: Condvar,
}

#[derive(Default)]
struct FlowState {
    unacked: usize,
    /// The shell has exited: nothing more is held back, so its last output can be delivered at once.
    released: bool,
}

impl Flow {
    fn new() -> Self {
        Flow { state: Mutex::new(FlowState::default()), resumed: Condvar::new() }
    }

    /// The reader sent `n` more bytes. Blocks while over `high` bytes are unacknowledged, until the
    /// web view acknowledges some, the shell exits, or nothing is acknowledged for `stall`.
    fn sent(&self, n: usize, high: usize, stall: Duration) {
        let Ok(mut s) = self.state.lock() else { return };
        s.unacked += n;
        while s.unacked > high && !s.released {
            match self.resumed.wait_timeout(s, stall) {
                Ok((guard, res)) => {
                    s = guard;
                    if res.timed_out() {
                        s.unacked = 0; // give up waiting: better a flooded page than a frozen shell
                        break;
                    }
                }
                Err(_) => return,
            }
        }
    }

    /// The web view has drawn `n` bytes.
    fn ack(&self, n: usize) {
        if let Ok(mut s) = self.state.lock() {
            s.unacked = s.unacked.saturating_sub(n);
            self.resumed.notify_all();
        }
    }

    fn release(&self) {
        if let Ok(mut s) = self.state.lock() {
            s.released = true;
            self.resumed.notify_all();
        }
    }
}

#[derive(Default)]
pub struct Ptys {
    next_id: AtomicU32,
    sessions: Mutex<HashMap<u32, Arc<Session>>>,
}

impl Ptys {
    /// Kill every running shell. Called when the app exits.
    pub fn kill_all(&self) {
        // Take them out first, so the map isn't locked while each kill runs.
        let sessions: Vec<_> = match self.sessions.lock() {
            Ok(mut sessions) => sessions.drain().map(|(_, s)| s).collect(),
            Err(_) => return,
        };
        for s in sessions {
            if let Ok(mut k) = s.killer.lock() {
                let _ = k.kill();
            }
        }
    }
}

/// Ends a shell. portable-pty 0.9.0's Windows killer has its TerminateProcess check inverted
/// (win/mod.rs: `if res != 0 { Err }`), so a kill that worked came back as "os error 0" and one
/// that failed came back as Ok. On Windows this terminates the process by id with the result
/// checked the right way round; the id can't be reused meanwhile, because the exit thread holds
/// the process handle open until the shell is gone. Elsewhere portable-pty's killer is correct.
/// Temporary: wezterm fixed this on main in 8afe0ad307 (unreleased as of Dec 2026, wezterm#8338).
/// Once a portable-pty release after 0.9.0 includes it, upgrade and go back to child.clone_killer().
struct ShellKiller {
    #[cfg(windows)]
    pid: Option<u32>,
    fallback: Box<dyn ChildKiller + Send + Sync>,
}

impl ShellKiller {
    fn kill(&mut self) -> std::io::Result<()> {
        #[cfg(windows)]
        if let Some(pid) = self.pid {
            return terminate_process(pid);
        }
        self.fallback.kill()
    }
}

#[cfg(windows)]
fn terminate_process(pid: u32) -> std::io::Result<()> {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn TerminateProcess(process: *mut c_void, exit_code: u32) -> i32;
        fn WaitForSingleObject(handle: *mut c_void, millis: u32) -> u32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    const PROCESS_TERMINATE: u32 = 0x0001;
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const WAIT_OBJECT_0: u32 = 0;
    // SAFETY: plain Win32 calls; the handle is checked before use and closed exactly once.
    unsafe {
        let handle = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let ok = TerminateProcess(handle, 1) != 0;
        let error = std::io::Error::last_os_error();
        // A shell that exited a moment ago still exists while the exit thread holds its handle, and
        // TerminateProcess then fails with "Access is denied". It's already gone, which is what was asked.
        let already_exited = !ok && WaitForSingleObject(handle, 0) == WAIT_OBJECT_0;
        CloseHandle(handle);
        if ok || already_exited { Ok(()) } else { Err(error) }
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

#[cfg(windows)]
pub(crate) fn find_on_path(exe: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|dir| dir.join(exe))
        .find(|p| p.is_file())
}

/// A program on PATH by its bare name, as a `.exe` or a `.cmd`/`.bat` shim (npm and scoop
/// install shims). Within each PATH folder the .exe wins, and earlier folders win, like cmd.
#[cfg(windows)]
pub(crate) fn find_program(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .flat_map(|dir| ["exe", "cmd", "bat"].map(|ext| dir.join(format!("{name}.{ext}"))))
        .find(|p| p.is_file())
}

/// On Unix: the bare name, as a regular file with an execute bit. Earlier PATH folders win.
#[cfg(not(windows))]
pub(crate) fn find_program(name: &str) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|dir| dir.join(name))
        .find(|p| p.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0))
}

/// Git Bash: the machine-wide install (64- or 32-bit), a per-user install, or wherever the
/// git.exe on PATH lives (Git\cmd\git.exe -> Git\bin\bash.exe).
#[cfg(windows)]
fn git_bash() -> Option<PathBuf> {
    let env = |k: &str| std::env::var_os(k).map(PathBuf::from);
    let mut candidates: Vec<PathBuf> = [
        env("ProgramFiles").map(|p| p.join(r"Git\bin\bash.exe")),
        env("ProgramFiles(x86)").map(|p| p.join(r"Git\bin\bash.exe")),
        env("LOCALAPPDATA").map(|p| p.join(r"Programs\Git\bin\bash.exe")),
    ]
    .into_iter()
    .flatten()
    .collect();
    if let Some(root) = find_on_path("git.exe").and_then(|g| g.parent()?.parent().map(|p| p.to_path_buf())) {
        candidates.push(root.join(r"bin\bash.exe"));
    }
    candidates.into_iter().find(|p| p.is_file())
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
    #[cfg(windows)]
    Cmd,
    /// Git Bash.
    #[cfg(windows)]
    Bash,
    #[cfg(windows)]
    Wsl,
    /// bash, zsh or fish on Linux: started as a plain interactive shell.
    #[cfg(not(windows))]
    Unix,
}

/// Shells found on this machine, default first: PowerShell 7 if installed, otherwise Windows PowerShell.
#[cfg(windows)]
fn detect_profiles() -> Vec<Profile> {
    let mut list = Vec::new();
    let mut add = |id, name, program: PathBuf, kind| list.push(Profile { id, name, program, kind });
    if let Some(p) = find_on_path("pwsh.exe") {
        add("pwsh", "PowerShell", p, ShellKind::PowerShell);
    }
    add("powershell", "Windows PowerShell", PathBuf::from("powershell.exe"), ShellKind::PowerShell);
    add("cmd", "Command Prompt", PathBuf::from("cmd.exe"), ShellKind::Cmd);
    if let Some(bash) = git_bash() {
        add("git-bash", "Git Bash", bash, ShellKind::Bash);
    }
    if let Some(wsl) = find_on_path("wsl.exe")
        && wsl_has_a_distro(&wsl)
    {
        add("wsl", "WSL", wsl, ShellKind::Wsl);
    }
    list
}

/// Shells found on this machine: the user's `$SHELL` first, then the other common ones that are installed.
#[cfg(not(windows))]
fn detect_profiles() -> Vec<Profile> {
    const KNOWN: [(&str, &str, ShellKind); 4] = [
        ("bash", "Bash", ShellKind::Unix),
        ("zsh", "Zsh", ShellKind::Unix),
        ("fish", "Fish", ShellKind::Unix),
        ("pwsh", "PowerShell", ShellKind::PowerShell),
    ];
    let login = std::env::var_os("SHELL").map(PathBuf::from);
    let login_name = login.as_ref().and_then(|p| p.file_name()).and_then(|n| n.to_str()).map(str::to_owned);
    let mut list: Vec<Profile> = Vec::new();
    for (id, name, kind) in KNOWN {
        // The user's own shell uses the path from $SHELL; the others are looked up on PATH.
        let program = match (&login, login_name.as_deref()) {
            (Some(path), Some(n)) if n == id && path.is_file() => Some(path.clone()),
            _ => find_program(id),
        };
        if let Some(program) = program {
            let profile = Profile { id, name, program, kind };
            if login_name.as_deref() == Some(id) { list.insert(0, profile) } else { list.push(profile) }
        }
    }
    list
}

/// Whether WSL is installed with at least one Linux distro. `wsl.exe` ships with Windows even
/// without WSL, and then only prints how to install it, so it's only offered when `wsl -l -q` lists
/// something. Asked once per run (profiles are looked up on every spawn). The first call can take a
/// few seconds while WSL's service starts; past 3 s it's taken as installed.
#[cfg(windows)]
fn wsl_has_a_distro(wsl: &Path) -> bool {
    static ANSWER: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ANSWER.get_or_init(|| {
        let mut cmd = std::process::Command::new(wsl);
        cmd.args(["-l", "-q"]).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let Ok(mut child) = cmd.spawn() else { return false };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    let mut out = Vec::new();
                    if let Some(mut s) = child.stdout.take() {
                        let _ = s.read_to_end(&mut out);
                    }
                    // The list is UTF-16; any letter or digit in it means a distro is there.
                    return status.success() && out.iter().any(|b| b.is_ascii_alphanumeric());
                }
                Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(std::time::Duration::from_millis(20)),
                Ok(None) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return true; // slow to answer: WSL is there, starting up
                }
                Err(_) => return false,
            }
        }
    })
}

/// The Windows build number (e.g. 26100), or 0 when unknown. xterm.js needs it to know whether
/// ConPTY reflows text on resize (build 21376 and later), and only then rewraps lines itself.
/// RtlGetVersion reports the real version; GetVersionEx would claim 6.2 without a manifest entry.
#[tauri::command]
pub fn os_build() -> u32 {
    #[cfg(windows)]
    {
        #[repr(C)]
        struct OsVersionInfoW {
            size: u32,
            major: u32,
            minor: u32,
            build: u32,
            platform: u32,
            csd_version: [u16; 128],
        }
        #[link(name = "ntdll")]
        unsafe extern "system" {
            fn RtlGetVersion(info: *mut OsVersionInfoW) -> i32;
        }
        let mut v = OsVersionInfoW {
            size: std::mem::size_of::<OsVersionInfoW>() as u32,
            major: 0,
            minor: 0,
            build: 0,
            platform: 0,
            csd_version: [0; 128],
        };
        // SAFETY: `v` is a correctly sized OSVERSIONINFOW with its size field set, as the call requires.
        if unsafe { RtlGetVersion(&mut v) } == 0 {
            return v.build;
        }
    }
    0
}

#[tauri::command(async)]
pub fn pty_profiles() -> Vec<Profile> {
    detect_profiles()
}

/// Called when the page loads. After a reload (a dev hot reload; F5 is off) the old page's shells
/// have nobody reading them, so close them. One window means this can't hit live panes.
#[tauri::command(async)]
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

/// `kiro-cli` for Command Prompt, which has no startup script of ours: a small script in a folder
/// that goes first on the shell's PATH. Typing `kiro-cli` or `kiro-cli chat` on its
/// own prints the private open-kiro OSC (token, then the folder as plain text, closed with ST);
/// anything else runs the real CLI found further along PATH, and `--classic` runs Kiro's own interface
/// (`chat`), as in PowerShell. Unlike PowerShell's function this needs the token in the shell's
/// environment for as long as the shell lives, so programs started there can read it too (Command
/// Prompt has no variable that child programs can't see). Git Bash uses `GITBASH_RC` instead.
#[cfg(windows)]
const SHIM_CMD: &str = r#"@echo off
setlocal
if "%~1"=="" goto open
if /i "%~1"=="chat" if "%~2"=="" goto open
goto real
:open
if "%KEEROW_TOKEN%"=="" goto real
for /f %%a in ('echo prompt $E^|cmd') do set "ESC=%%a"
<nul set /p "=%ESC%]7777;keerow;open-kiro-path;%KEEROW_TOKEN%;%CD%%ESC%\"
exit /b 0
:real
set "REAL="
for /f "delims=" %%i in ('where kiro-cli 2^>nul') do if not defined REAL if /i not "%%~dpi"=="%~dp0" set "REAL=%%i"
if not defined REAL (
  echo kiro-cli is not installed or not on PATH.>&2
  exit /b 1
)
set "ARGS=%*"
if defined ARGS (
  set "ARGS=%ARGS:--classic=%"
  if "%ARGS: =%"=="" set "ARGS=chat"
)
call "%REAL%" %ARGS%
exit /b %errorlevel%
"#;

/// The folder holding the Command Prompt shim, written once per run. None if it can't be written: the
/// shell then just has no `kiro-cli` hook, which is only a convenience.
#[cfg(windows)]
fn shim_dir() -> Option<PathBuf> {
    static DIR: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    DIR.get_or_init(|| {
        let dir = PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("dev.jeronimohtv.keerow-terminal").join("shims");
        std::fs::create_dir_all(&dir).ok()?;
        // Batch files need CRLF line ends.
        std::fs::write(dir.join("kiro-cli.cmd"), SHIM_CMD.replace('\n', "\r\n")).ok()?;
        // Older versions also left a bash shim here for Git Bash, which needed the token in the
        // environment. Remove it.
        let _ = std::fs::remove_file(dir.join("kiro-cli"));
        Some(dir)
    })
    .clone()
}

/// Startup file for Git Bash, passed with `--rcfile`. Same idea as `BASH_RC` on Linux: the token leaves
/// the environment first, so the user's profile files and programs started in the tab can't read it.
/// `--rcfile` is ignored by a login shell, so Git Bash is started as a plain interactive shell and this
/// file loads what a login shell would: `/etc/profile`, then the first of `~/.bash_profile`,
/// `~/.bash_login` and `~/.profile`. The function opens Kiro with the folder as a Windows path
/// (`pwd -W`), base64-encoded. Other arguments run the real CLI (an `.exe`, else a `.cmd`), and
/// `--classic` runs Kiro's own interface (`chat`).
#[cfg(windows)]
const GITBASH_RC: &str = r#"__keerow_token="$KEEROW_TOKEN"
unset KEEROW_TOKEN
[ -f /etc/profile ] && . /etc/profile
for __keerow_f in ~/.bash_profile ~/.bash_login ~/.profile; do
  if [ -f "$__keerow_f" ]; then . "$__keerow_f"; break; fi
done
unset __keerow_f
kiro-cli() {
  if [ $# -eq 0 ] || { [ $# -eq 1 ] && [ "$1" = chat ]; }; then
    printf '\033]7777;keerow;open-kiro;%s;%s\007' "$__keerow_token" "$(printf %s "$(pwd -W)" | base64 -w0)"
    return 0
  fi
  local a args=()
  for a in "$@"; do [ "$a" = --classic ] || args+=("$a"); done
  [ ${#args[@]} -eq 0 ] && args=(chat)
  if command -v kiro-cli.exe >/dev/null 2>&1; then
    command kiro-cli.exe "${args[@]}"
  elif command -v kiro-cli.cmd >/dev/null 2>&1; then
    cmd //c "$(cygpath -w "$(command -v kiro-cli.cmd)")" "${args[@]}"
  else
    command kiro-cli "${args[@]}"
  fi
}
"#;

/// Writes `GITBASH_RC` into the app's data folder once per run and returns its path with forward
/// slashes (what bash expects). None if it can't be written: Git Bash then starts as a login shell
/// without the `kiro-cli` hook.
#[cfg(windows)]
fn gitbash_rc() -> Option<String> {
    static FILE: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    FILE.get_or_init(|| {
        let dir = PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("dev.jeronimohtv.keerow-terminal");
        std::fs::create_dir_all(&dir).ok()?;
        let file = dir.join("gitbash-rc");
        std::fs::write(&file, GITBASH_RC).ok()?;
        Some(file.to_string_lossy().replace('\\', "/"))
    })
    .clone()
}

/// Startup file for bash on Linux, passed with `--rcfile` (interactive non-login bash, as terminals start it).
/// - Takes the shell's secret token out of the environment first, into an unexported variable, so
///   neither ~/.bashrc nor any program started in the shell can read it.
/// - Then loads the user's own ~/.bashrc.
/// - Defines `kiro-cli` so that `kiro-cli` or `kiro-cli chat` on its own opens a keerow Kiro pane in the
///   current folder (private OSC 7777, folder base64-encoded). Other arguments run the real CLI, and
///   `--classic` runs Kiro's own interface (`chat`), as in PowerShell.
#[cfg(not(windows))]
const BASH_RC: &str = r#"__keerow_token="$KEEROW_TOKEN"
unset KEEROW_TOKEN
[ -f ~/.bashrc ] && . ~/.bashrc
kiro-cli() {
  if [ $# -eq 0 ] || { [ $# -eq 1 ] && [ "$1" = chat ]; }; then
    printf '\033]7777;keerow;open-kiro;%s;%s\007' "$__keerow_token" "$(printf %s "$PWD" | base64 -w0)"
    return 0
  fi
  local a args=()
  for a in "$@"; do [ "$a" = --classic ] || args+=("$a"); done
  [ ${#args[@]} -eq 0 ] && args=(chat)
  command kiro-cli "${args[@]}"
}
"#;

/// Startup file for zsh on Linux. zsh is started with `ZDOTDIR` pointing at the folder holding this
/// `.zshenv`, so it is the first file zsh reads. It does the same as the bash file, in this order:
/// takes the token out of the environment, puts the user's own `ZDOTDIR` back (zsh then reads the
/// user's `.zshrc` and the rest from there, as if we weren't involved), loads the user's `.zshenv`,
/// and defines `kiro-cli`.
#[cfg(not(windows))]
const ZSH_ENV: &str = r#"__keerow_token="$KEEROW_TOKEN"
unset KEEROW_TOKEN
if [[ -n ${KEEROW_USER_ZDOTDIR-} ]]; then ZDOTDIR="$KEEROW_USER_ZDOTDIR"; else unset ZDOTDIR; fi
unset KEEROW_USER_ZDOTDIR
[[ -f ${ZDOTDIR:-$HOME}/.zshenv ]] && source "${ZDOTDIR:-$HOME}/.zshenv"
kiro-cli() {
  if (( $# == 0 )) || { (( $# == 1 )) && [[ $1 == chat ]]; }; then
    printf '\033]7777;keerow;open-kiro;%s;%s\007' "$__keerow_token" "$(printf %s "$PWD" | base64 -w0)"
    return 0
  fi
  local a
  local -a args
  for a in "$@"; do [[ $a == --classic ]] || args+=("$a"); done
  (( ${#args} )) || args=(chat)
  command kiro-cli "${args[@]}"
}
"#;

/// Startup file for fish on Linux, run with `--init-command`, which fish runs after the user's own
/// `config.fish`. The token leaves the environment here, so programs started in the shell never see
/// it; the user's `config.fish` has already run by then. Defines `kiro-cli` like the other shells.
#[cfg(not(windows))]
const FISH_INIT: &str = r#"set -g __keerow_token $KEEROW_TOKEN
set -e KEEROW_TOKEN
function kiro-cli
    if test (count $argv) -eq 0; or begin; test (count $argv) -eq 1; and test "$argv[1]" = chat; end
        printf '\033]7777;keerow;open-kiro;%s;%s\007' $__keerow_token (printf %s $PWD | base64 -w0)
        return 0
    end
    set -l args
    for a in $argv
        test "$a" = --classic; or set -a args $a
    end
    test (count $args) -eq 0; and set args chat
    command kiro-cli $args
end
"#;

/// Writes the startup files into the app's data folder (`$XDG_DATA_HOME` or `~/.local/share`) once per
/// run: `bashrc`, `zsh/.zshenv` and `fish/init.fish`. None if they can't be written: the shells then
/// start normally, just without the `kiro-cli` hook.
#[cfg(not(windows))]
fn startup_dir() -> Option<PathBuf> {
    static DIR: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    DIR.get_or_init(|| {
        let data = std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| crate::dirs::home().ok().map(|h| h.join(".local/share")))?;
        let dir = data.join("dev.jeronimohtv.keerow-terminal");
        for sub in ["zsh", "fish"] {
            std::fs::create_dir_all(dir.join(sub)).ok()?;
        }
        std::fs::write(dir.join("bashrc"), BASH_RC).ok()?;
        std::fs::write(dir.join("zsh/.zshenv"), ZSH_ENV).ok()?;
        std::fs::write(dir.join("fish/init.fish"), FISH_INIT).ok()?;
        Some(dir)
    })
    .clone()
}

/// A path as one fish word: in single quotes, with `\` and `'` escaped.
#[cfg(not(windows))]
fn fish_quote(path: &Path) -> String {
    format!("'{}'", path.to_string_lossy().replace('\\', "\\\\").replace('\'', "\\'"))
}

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

/// Gives a shell its open-kiro token and the shim folder at the front of its PATH. Returns the token
/// (empty when the shim folder couldn't be written, so the pane ignores any open-kiro request).
/// The PATH is the one the shell would have got anyway (the builder starts from Windows' own
/// system and user settings, not from this app's environment), with only the shim folder added.
#[cfg(windows)]
fn shell_with_shim(cmd: &mut CommandBuilder) -> Result<String, String> {
    let Some(dir) = shim_dir() else { return Ok(String::new()) };
    let token = new_token()?;
    let mut paths = vec![dir];
    if let Some(existing) = cmd.get_env("PATH") {
        paths.extend(std::env::split_paths(existing));
    }
    if let Ok(joined) = std::env::join_paths(paths) {
        cmd.env("PATH", joined);
        cmd.env("KEEROW_TOKEN", &token);
        return Ok(token);
    }
    Ok(String::new())
}
// Tauri commands take their injected handles (app, state) as arguments too; grouping the
// rest into a struct would only change the shape the frontend sends.
#[allow(clippy::too_many_arguments)]
#[tauri::command(async)]
pub fn pty_spawn(
    app: AppHandle,
    state: State<'_, Ptys>,
    profile: String,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    // Output as raw bytes, then the exit as one small JSON message `{"exit": code}`. Both go through
    // this one channel because the frontend only keeps messages in order within a channel: a separate
    // exit channel could deliver `[process exited]` before a large last chunk (sent the slower way).
    on_data: Channel<Response>,
) -> Result<Spawned, String> {
    let profile = detect_profiles()
        .into_iter()
        .find(|p| p.id == profile)
        .ok_or("unknown profile")?;
    let pair = native_pty_system().openpty(pty_size(cols, rows)).map_err(err)?;

    let mut cmd = CommandBuilder::new(&profile.program);
    let mut token = String::new();
    match profile.kind {
        ShellKind::PowerShell => {
            token = new_token()?;
            cmd.args(["-NoLogo", "-NoExit", "-EncodedCommand", &encode_command(STARTUP_SCRIPT)]);
            cmd.env("KEEROW_TOKEN", &token);
        }
        #[cfg(windows)]
        ShellKind::Bash => {
            cmd.env("TERM", "xterm-256color");
            if let Some(rc) = gitbash_rc() {
                token = new_token()?;
                cmd.args(["--rcfile", rc.as_str(), "-i"]);
                cmd.env("KEEROW_TOKEN", &token);
            } else {
                cmd.args(["--login", "-i"]);
            }
        }
        #[cfg(windows)]
        ShellKind::Cmd => token = shell_with_shim(&mut cmd)?,
        #[cfg(windows)]
        ShellKind::Wsl => {}
        #[cfg(not(windows))]
        ShellKind::Unix => {
            cmd.env("TERM", "xterm-256color");
            // The `kiro-cli` hook: each shell loads a small startup file that takes the token out of the
            // environment and defines the function (see BASH_RC, ZSH_ENV and FISH_INIT).
            if let Some(dir) = startup_dir() {
                match profile.id {
                    "bash" => {
                        token = new_token()?;
                        cmd.args([std::ffi::OsStr::new("--rcfile"), dir.join("bashrc").as_os_str(), std::ffi::OsStr::new("-i")]);
                    }
                    "zsh" => {
                        token = new_token()?;
                        // The user's own ZDOTDIR (often unset) is handed on, and put back by the startup file.
                        cmd.env("KEEROW_USER_ZDOTDIR", std::env::var_os("ZDOTDIR").unwrap_or_default());
                        cmd.env("ZDOTDIR", dir.join("zsh"));
                    }
                    "fish" => {
                        token = new_token()?;
                        cmd.args(["--init-command".to_string(), format!("source {}", fish_quote(&dir.join("fish/init.fish")))]);
                    }
                    _ => {}
                }
                if !token.is_empty() {
                    cmd.env("KEEROW_TOKEN", &token);
                }
            }
        }
    }
    cmd.cwd(crate::dirs::start_dir(cwd.as_deref())?);
    cmd.env("TERM_PROGRAM", "keerow-terminal");
    cmd.env("COLORTERM", "truecolor");

    let mut child = pair.slave.spawn_command(cmd).map_err(err)?;
    drop(pair.slave);

    // From here on the shell is running: any failure must stop it, or it's left with no window.
    let pipes = pair.master.try_clone_reader().and_then(|r| Ok((r, pair.master.take_writer()?)));
    let (mut reader, writer) = match pipes {
        Ok(p) => p,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(err(e));
        }
    };
    let killer = ShellKiller {
        #[cfg(windows)]
        pid: child.process_id(),
        fallback: child.clone_killer(),
    };
    let id = state.next_id.fetch_add(1, Ordering::Relaxed);
    let flow = Arc::new(Flow::new());
    let session = Arc::new(Session {
        flow: flow.clone(),
        master: Mutex::new(pair.master),
        writer: Mutex::new(writer),
        killer: Mutex::new(killer),
    });
    match state.sessions.lock() {
        Ok(mut sessions) => {
            sessions.insert(id, session);
        }
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(err(e));
        }
    }

    // Output: raw bytes to the frontend. xterm.js decodes UTF-8 across chunk boundaries.
    // One thread reads the console; another gathers what it read into batches (see `batch_output`)
    // and sends them. `drained` fires when the last batch is sent, so the exit can wait for it.
    let (drained_tx, drained) = std::sync::mpsc::channel::<()>();
    let on_exit = on_data.clone();
    // Bounded, so a paused sender (back-pressure) also stops the reader, and so the shell.
    let (chunks_tx, chunks) = std::sync::mpsc::sync_channel::<Vec<u8>>(64);
    std::thread::spawn(move || {
        let mut buf = [0u8; 16 * 1024];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if chunks_tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });
    let sender_flow = flow.clone();
    std::thread::spawn(move || {
        batch_output(&chunks, BATCH_WAIT, BATCH_MAX, |batch| {
            let n = batch.len();
            let ok = on_data.send(Response::new(batch)).is_ok();
            if ok {
                sender_flow.sent(n, FLOW_HIGH, FLOW_STALL);
            }
            ok
        });
        let _ = drained_tx.send(());
    });

    // Exit. Closing the PTY (dropping the session, outside the map lock) makes the console flush
    // and end the output pipe; the reader then delivers the shell's last output before the exit is
    // reported, so it isn't lost or printed after "[process exited]". The wait is capped in case
    // something else still holds the console open.
    std::thread::spawn(move || {
        let code = child.wait().map(|s| s.exit_code()).unwrap_or(1);
        flow.release(); // let the reader deliver whatever the shell wrote last
        let removed = app.state::<Ptys>().sessions.lock().ok().and_then(|mut s| s.remove(&id));
        drop(removed);
        let _ = drained.recv_timeout(std::time::Duration::from_secs(2));
        let _ = on_exit.send(Response::new(format!("{{\"exit\":{code}}}")));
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

/// How long the sender waits for more output before sending what it has. Short enough not to be felt
/// when typing, long enough to gather a burst of output into one message.
const BATCH_WAIT: Duration = Duration::from_millis(4);
/// The most output sent in one message.
const BATCH_MAX: usize = 64 * 1024;

/// Gather output into fewer, bigger messages and hand each to `send` (which returns false to stop).
///
/// ConPTY hands over output about a line at a time. Sent one by one, a big `cat` becomes hundreds of
/// thousands of messages, and Tauri delivers each message under 1 KB by running a small script in the
/// web view. Those scripts pile up as garbage faster than the web view collects it: a 60 MB file took
/// the page to over 800 MB. Batching makes a burst a few messages of up to `max` bytes, delivered the
/// faster way. A lone chunk (an echoed key) goes out after at most `wait`.
fn batch_output(chunks: &std::sync::mpsc::Receiver<Vec<u8>>, wait: Duration, max: usize, mut send: impl FnMut(Vec<u8>) -> bool) {
    use std::sync::mpsc::RecvTimeoutError;
    while let Ok(mut batch) = chunks.recv() {
        let deadline = std::time::Instant::now() + wait;
        let mut open = true;
        while batch.len() < max {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            match chunks.recv_timeout(left) {
                Ok(more) => batch.extend_from_slice(&more),
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => {
                    open = false;
                    break;
                }
            }
        }
        if !send(batch) || !open {
            return;
        }
    }
}

/// The web view has drawn `bytes` of this shell's output; the reader may read that much more.
#[tauri::command(async)]
pub fn pty_ack(state: State<'_, Ptys>, id: u32, bytes: u32) {
    if let Ok(s) = session(&state, id) {
        s.flow.ack(bytes as usize);
    }
}

#[tauri::command(async)]
pub fn pty_resize(state: State<'_, Ptys>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let s = session(&state, id)?;
    let m = s.master.lock().map_err(err)?;
    m.resize(pty_size(cols, rows)).map_err(err)
}

/// A console size ConPTY accepts: at least 1x1 (a hidden or collapsed pane can measure 0), and
/// capped so a bogus value can't ask for a huge buffer.
fn pty_size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows: rows.clamp(1, 1000), cols: cols.clamp(1, 1000), pixel_width: 0, pixel_height: 0 }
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
    use super::{batch_output, Arc, Duration, Flow};

    #[cfg(windows)]
    #[test]
    fn shim_is_the_script_its_shell_expects() {
        use super::SHIM_CMD;
        // cmd needs CRLF (shim_dir converts).
        assert!(SHIM_CMD.starts_with("@echo off"));
        // It opens Kiro only with the shell's token, with the plain-path action the pane understands.
        assert!(SHIM_CMD.contains("open-kiro-path;"));
        assert!(SHIM_CMD.contains("KEEROW_TOKEN"));
        assert!(SHIM_CMD.contains("--classic"));
    }

    /// Runs the real Git Bash, sourcing `GITBASH_RC` the way an interactive shell reads its `--rcfile`.
    /// None if Git Bash isn't installed.
    #[cfg(windows)]
    fn git_bash_run(script: &str, token: &str, home: &std::path::Path) -> Option<String> {
        let bash = super::git_bash()?;
        let rc = home.join("gitbash-rc");
        std::fs::write(&rc, super::GITBASH_RC).unwrap();
        let rc = rc.to_string_lossy().replace('\\', "/");
        let out = std::process::Command::new(bash)
            .args(["--noprofile", "--norc", "-c", &format!(". '{rc}'; {script}")])
            .env("HOME", home)
            .env("KEEROW_TOKEN", token)
            .output()
            .unwrap();
        Some(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    #[cfg(windows)]
    #[test]
    fn git_bash_hook_prints_the_osc_and_hides_the_token() {
        let home = std::env::temp_dir().join(format!("keerow-gitbash-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        // The user's own profile must still run, and must not see the token.
        std::fs::write(home.join(".bash_profile"), "export KEEROW_TEST_PROFILE=loaded-${KEEROW_TOKEN:-none}\n").unwrap();
        let Some(state) = git_bash_run("echo \"$KEEROW_TEST_PROFILE\"; env | grep -c KEEROW_TOKEN; true", "secret123", &home) else {
            eprintln!("Git Bash isn't installed: skipping");
            return;
        };
        let lines: Vec<&str> = state.lines().map(str::trim).collect();
        assert_eq!(lines, ["loaded-none", "0"], "got {state:?}");
        // `kiro-cli` and `kiro-cli chat` print the OSC with the token and a Windows folder, base64-encoded.
        for call in ["kiro-cli", "kiro-cli chat"] {
            let osc = git_bash_run(call, "secret123", &home).unwrap();
            let b64 = osc
                .strip_prefix("\x1b]7777;keerow;open-kiro;secret123;")
                .and_then(|r| r.strip_suffix('\x07'))
                .unwrap_or_else(|| panic!("got {osc:?}"));
            let folder = git_bash_run(&format!("printf %s '{b64}' | base64 -d"), "", &home).unwrap();
            assert_eq!(folder.chars().nth(1), Some(':'), "not a Windows path: {folder:?}");
        }
        let _ = std::fs::remove_dir_all(&home);
    }

    #[cfg(not(windows))]
    #[test]
    fn bash_hook_prints_the_osc_and_hides_the_token() {
        use std::process::Command;
        let dir = std::env::temp_dir().join(format!("keerow-bash-test-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("work")).unwrap();
        let rc = dir.join("rc");
        std::fs::write(&rc, super::BASH_RC).unwrap();
        let run = |script: &str| {
            let out = Command::new("bash")
                .args(["--norc", "-c", script])
                .env("HOME", &dir) // no ~/.bashrc to interfere
                .env("KEEROW_TOKEN", "secret123")
                .output()
                .unwrap();
            String::from_utf8(out.stdout).unwrap()
        };
        let source = format!(". '{}'", rc.display());
        // The OSC carries the token and the folder, base64-encoded ("/work" part is checked below).
        let osc = run(&format!("{source}; cd '{}/work'; kiro-cli", dir.display()));
        let b64 = osc.strip_prefix("\x1b]7777;keerow;open-kiro;secret123;").and_then(|r| r.strip_suffix('\x07'));
        let folder = b64.map(|b| run(&format!("printf %s '{b}' | base64 -d")));
        assert_eq!(folder.as_deref(), Some(format!("{}/work", dir.display()).as_str()), "got {osc:?}");
        // `chat` alone does the same; the token never reaches a child process.
        assert!(run(&format!("{source}; kiro-cli chat")).contains("open-kiro;secret123;"));
        assert_eq!(run(&format!("{source}; env | grep -c KEEROW_TOKEN || true")).trim(), "0");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Runs `program args...` with the environment `env` set, and returns what it printed. None if the
    /// shell isn't installed, so a machine without zsh or fish skips that test instead of failing it.
    #[cfg(not(windows))]
    fn run_shell(program: &str, args: &[&str], env: &[(&str, &str)]) -> Option<String> {
        let out = match std::process::Command::new(program).args(args).envs(env.iter().copied()).output() {
            Ok(o) => o,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                eprintln!("{program} isn't installed: skipping");
                return None;
            }
            Err(e) => panic!("{program}: {e}"),
        };
        Some(String::from_utf8(out.stdout).unwrap())
    }

    /// The folder inside a `kiro-cli` OSC with this token, or None if `out` isn't exactly that sequence.
    #[cfg(not(windows))]
    fn osc_folder(out: &str, token: &str) -> Option<String> {
        let b64 = out.strip_prefix(&format!("\x1b]7777;keerow;open-kiro;{token};"))?.strip_suffix('\x07')?;
        let decoded = std::process::Command::new("sh").args(["-c", &format!("printf %s '{b64}' | base64 -d")]).output().ok()?;
        String::from_utf8(decoded.stdout).ok()
    }

    #[cfg(not(windows))]
    fn scratch_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("keerow-{name}-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("home")).unwrap();
        std::fs::create_dir_all(dir.join("work")).unwrap();
        dir
    }

    #[cfg(not(windows))]
    #[test]
    fn zsh_hook_prints_the_osc_hides_the_token_and_keeps_the_users_setup() {
        let dir = scratch_dir("zsh");
        std::fs::create_dir_all(dir.join("zsh")).unwrap();
        std::fs::write(dir.join("zsh/.zshenv"), super::ZSH_ENV).unwrap();
        std::fs::write(dir.join("home/.zshrc"), "export KEEROW_TEST_ZSHRC=loaded\n").unwrap();
        let home = dir.join("home").display().to_string();
        let zdotdir = dir.join("zsh").display().to_string();
        let work = dir.join("work").display().to_string();
        let env = [("HOME", home.as_str()), ("ZDOTDIR", zdotdir.as_str()), ("KEEROW_USER_ZDOTDIR", ""), ("KEEROW_TOKEN", "secret123")];
        let Some(osc) = run_shell("zsh", &["-i", "-c", &format!("cd '{work}'; kiro-cli")], &env) else { return };
        assert_eq!(osc_folder(&osc, "secret123").as_deref(), Some(work.as_str()), "got {osc:?}");
        let chat = run_shell("zsh", &["-i", "-c", "kiro-cli chat"], &env).unwrap();
        assert!(chat.contains("open-kiro;secret123;"), "got {chat:?}");
        // No token in the environment, the user's ZDOTDIR (unset) is back, and their .zshrc ran.
        let state = run_shell("zsh", &["-i", "-c", "print -r -- \"${ZDOTDIR-unset}|$KEEROW_TEST_ZSHRC|$(env | grep -c KEEROW_TOKEN)\""], &env).unwrap();
        assert_eq!(state.trim(), "unset|loaded|0", "got {state:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(not(windows))]
    #[test]
    fn fish_hook_prints_the_osc_and_hides_the_token() {
        let dir = scratch_dir("fish");
        std::fs::create_dir_all(dir.join("fish")).unwrap();
        std::fs::create_dir_all(dir.join("cfg/fish")).unwrap();
        std::fs::write(dir.join("fish/init.fish"), super::FISH_INIT).unwrap();
        std::fs::write(dir.join("cfg/fish/config.fish"), "set -gx KEEROW_TEST_CONFIG loaded\n").unwrap();
        let home = dir.join("home").display().to_string();
        let cfg = dir.join("cfg").display().to_string();
        let work = dir.join("work").display().to_string();
        let init = format!("source {}", super::fish_quote(&dir.join("fish/init.fish")));
        let env = [("HOME", home.as_str()), ("XDG_CONFIG_HOME", cfg.as_str()), ("KEEROW_TOKEN", "secret123")];
        let run = |script: &str| run_shell("fish", &["--init-command", &init, "-c", script], &env);
        let Some(osc) = run(&format!("cd '{work}'; kiro-cli")) else { return };
        assert_eq!(osc_folder(&osc, "secret123").as_deref(), Some(work.as_str()), "got {osc:?}");
        assert!(run("kiro-cli chat").unwrap().contains("open-kiro;secret123;"));
        // No token in the environment, and the user's config.fish ran.
        let state = run("echo $KEEROW_TEST_CONFIG; env | grep -c KEEROW_TOKEN; true").unwrap();
        assert_eq!(state.split_whitespace().collect::<Vec<_>>(), ["loaded", "0"], "got {state:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(not(windows))]
    #[test]
    fn fish_quote_survives_awkward_paths() {
        let quoted = super::fish_quote(std::path::Path::new("/a b/it's\\x"));
        assert_eq!(quoted, "'/a b/it\\'s\\\\x'");
        // fish reads it back as the original path.
        let Some(out) = run_shell("fish", &["-c", &format!("printf %s {quoted}")], &[]) else { return };
        assert_eq!(out, "/a b/it's\\x");
    }

    #[test]
    fn output_is_sent_in_batches_and_nothing_is_lost() {
        // A burst of small chunks becomes a few big messages, in order, with nothing dropped.
        let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(1000);
        let mut expected = Vec::new();
        for i in 0..1000u32 {
            let line = format!("line {i}\r\n").into_bytes();
            expected.extend_from_slice(&line);
            tx.send(line).unwrap();
        }
        drop(tx);
        let mut sent: Vec<Vec<u8>> = Vec::new();
        batch_output(&rx, Duration::from_millis(50), 4096, |b| {
            sent.push(b);
            true
        });
        assert!(sent.len() < 10, "1000 chunks went out as {} messages", sent.len());
        assert_eq!(sent.concat(), expected);
        // A lone chunk isn't held back for long.
        let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(4);
        tx.send(b"k".to_vec()).unwrap();
        let started = std::time::Instant::now();
        let (got_tx, got) = std::sync::mpsc::channel();
        let sender = std::thread::spawn(move || batch_output(&rx, Duration::from_millis(20), 4096, |b| got_tx.send((b, started.elapsed())).is_ok()));
        let (b, after) = got.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(b, b"k");
        assert!(after < Duration::from_millis(500), "a lone chunk waited {after:?}");
        drop(tx);
        sender.join().unwrap();
    }

    #[test]
    fn flow_pauses_the_reader_until_the_web_view_acknowledges() {
        let flow = Arc::new(Flow::new());
        let (done_tx, done) = std::sync::mpsc::channel();
        let reader = {
            let flow = flow.clone();
            std::thread::spawn(move || {
                flow.sent(60, 100, Duration::from_secs(30)); // under the limit: returns at once
                done_tx.send("first").unwrap();
                flow.sent(60, 100, Duration::from_secs(30)); // 120 outstanding: has to wait
                done_tx.send("second").unwrap();
            })
        };
        assert_eq!(done.recv_timeout(Duration::from_secs(5)).unwrap(), "first");
        assert!(done.recv_timeout(Duration::from_millis(300)).is_err(), "the reader must wait while over the limit");
        flow.ack(30); // 90 outstanding: under the limit again
        assert_eq!(done.recv_timeout(Duration::from_secs(5)).unwrap(), "second");
        reader.join().unwrap();
    }

    #[test]
    fn flow_lets_go_when_the_shell_exits_or_acks_stop() {
        // Released (the shell exited): no waiting at all, so its last output is delivered.
        let flow = Flow::new();
        flow.release();
        flow.sent(1_000_000, 100, Duration::from_secs(30));
        // No acknowledgements for the stall time: stop holding the shell back, and start counting afresh.
        let flow = Flow::new();
        let started = std::time::Instant::now();
        flow.sent(1_000, 100, Duration::from_millis(100));
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(flow.state.lock().unwrap().unacked, 0);
    }

    #[cfg(windows)]
    #[test]
    fn terminate_process_reports_the_real_result() {
        let mut child = std::process::Command::new("ping").args(["-n", "30", "127.0.0.1"]).stdout(std::process::Stdio::null()).spawn().unwrap();
        let pid = child.id();
        assert!(super::terminate_process(pid).is_ok(), "a running process is killed without an error");
        let status = child.wait().unwrap();
        assert_eq!(status.code(), Some(1), "the process ended with the kill's exit code");
        // Ended but still held open (as the exit thread holds a shell): killing it again isn't an error.
        assert!(super::terminate_process(pid).is_ok(), "a process that already exited counts as killed");
        // An id that can't belong to any process (Windows ids are small multiples of 4). A real id that was just
        // freed can be handed to another test's process, which made this check fail now and then.
        assert!(super::terminate_process(u32::MAX - 1).is_err(), "an id that names no process is reported as an error");
        drop(child);
    }

    #[cfg(windows)]
    #[test]
    fn reads_the_windows_build() {
        // Windows 10 1507 was build 10240; anything older can't run this app.
        assert!(super::os_build() >= 10240);
    }

    #[test]
    fn clamps_console_size() {
        let s = super::pty_size(0, 0);
        assert_eq!((s.cols, s.rows), (1, 1));
        let s = super::pty_size(120, 30);
        assert_eq!((s.cols, s.rows), (120, 30));
        let s = super::pty_size(u16::MAX, u16::MAX);
        assert_eq!((s.cols, s.rows), (1000, 1000));
    }

    #[test]
    fn encodes_like_powershell() {
        // [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes(...))
        assert_eq!(encode_command("a"), "YQA=");
        assert_eq!(encode_command("ab"), "YQBiAA==");
        assert_eq!(encode_command("abc"), "YQBiAGMA");
    }
}
