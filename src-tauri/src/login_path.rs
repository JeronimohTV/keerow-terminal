//! Gives an app that was started from the desktop menu the `PATH` the user's shell has.
//!
//! A program launched from a menu, dock or autostart gets the session's bare `PATH` (`/usr/bin:/bin`
//! and friends), not the one the user's shell builds from `~/.profile` and `~/.bashrc`. So
//! `~/.local/bin`, where Kiro CLI installs, and tools from nvm or cargo aren't found, here or in
//! the shells and Kiro engines the app starts. Started from a terminal, the app already has the
//! full `PATH` and none of this runs.
//!
//! Only when `kiro-cli` can't be found on the current `PATH` is the user's shell (`$SHELL`) asked for
//! its own, as an interactive login shell, with a time limit. The result is added behind the
//! current `PATH`, so nothing the session already had is overridden.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const MARK: &str = "__keerow_path__";
const LIMIT: Duration = Duration::from_secs(5);

/// The `PATH` a shell prints between two markers (so greetings and rc-file noise are ignored).
fn between_marks(output: &str) -> Option<&str> {
    let start = output.find(MARK)? + MARK.len();
    let len = output[start..].find(MARK)?;
    Some(&output[start..start + len])
}

/// Ask `shell` for its `PATH`. None if it can't be run, takes longer than `limit`, or prints nothing usable.
fn query_shell(shell: &Path, limit: Duration) -> Option<String> {
    let fish = shell.file_name().is_some_and(|n| n == "fish");
    let script = if fish {
        format!("printf '%s%s%s' {MARK} (string join : $PATH) {MARK}")
    } else {
        format!("printf '%s%s%s' {MARK} \"$PATH\" {MARK}")
    };
    let mut child = Command::new(shell)
        .args(["-i", "-l", "-c", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    // Read on a thread so a shell that never ends can be killed after the limit.
    let mut out = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut text = Vec::new();
        let _ = std::io::Read::read_to_end(&mut out, &mut text);
        let _ = tx.send(text);
    });
    let deadline = Instant::now() + limit;
    let text = loop {
        match rx.recv_timeout(Duration::from_millis(20)) {
            Ok(text) => break text,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) if Instant::now() < deadline => {}
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    let _ = child.wait();
    let path = between_marks(&String::from_utf8_lossy(&text))?.trim().to_string();
    (!path.is_empty()).then_some(path)
}

/// `current` followed by every absolute folder of `extra` that it doesn't already have.
fn merge(current: &OsString, extra: &str) -> OsString {
    let mut folders: Vec<PathBuf> = std::env::split_paths(current).collect();
    for dir in std::env::split_paths(extra) {
        if dir.is_absolute() && !folders.contains(&dir) {
            folders.push(dir);
        }
    }
    std::env::join_paths(folders).unwrap_or_else(|_| current.clone())
}

/// Called once at startup, before any other thread exists. Best effort: if anything fails the
/// `PATH` stays as it was and `kiro-cli` is reported as missing, as before.
pub fn fix_if_needed() {
    if crate::pty::find_program("kiro-cli").is_some() {
        return;
    }
    let Some(shell) = std::env::var_os("SHELL").map(PathBuf::from).filter(|p| p.is_absolute() && p.is_file()) else {
        return;
    };
    let Some(login) = query_shell(&shell, LIMIT) else { return };
    let merged = merge(&std::env::var_os("PATH").unwrap_or_default(), &login);
    // SAFETY: this runs at the start of `run()`, before Tauri or any thread of ours exists, so nothing
    // else can be reading the environment while it changes.
    unsafe { std::env::set_var("PATH", merged) };
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    /// A stand-in for the user's shell: an executable script that ignores its arguments.
    fn fake_shell(name: &str, body: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("keerow-loginpath-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("shell");
        std::fs::write(&file, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        file
    }

    #[test]
    fn takes_the_path_between_the_markers_and_ignores_noise() {
        assert_eq!(between_marks("hello\n__keerow_path__/a:/b__keerow_path__\nbye"), Some("/a:/b"));
        assert_eq!(between_marks("no markers here"), None);
        assert_eq!(between_marks("__keerow_path__only one"), None);
    }

    #[test]
    fn asks_the_shell_for_its_path() {
        let shell = fake_shell("ok", "echo 'Welcome!'; printf '%s%s%s' __keerow_path__ '/home/me/.local/bin:/usr/bin' __keerow_path__; echo done");
        assert_eq!(query_shell(&shell, Duration::from_secs(5)).as_deref(), Some("/home/me/.local/bin:/usr/bin"));
        let _ = std::fs::remove_dir_all(shell.parent().unwrap());
    }

    #[test]
    fn a_shell_that_hangs_is_stopped_at_the_limit() {
        let shell = fake_shell("hang", "sleep 30");
        let start = Instant::now();
        assert_eq!(query_shell(&shell, Duration::from_millis(300)), None);
        assert!(start.elapsed() < Duration::from_secs(3), "took {:?}", start.elapsed());
        let _ = std::fs::remove_dir_all(shell.parent().unwrap());
    }

    #[test]
    fn a_shell_that_prints_nothing_useful_gives_nothing() {
        let shell = fake_shell("empty", "printf '%s%s%s' __keerow_path__ '' __keerow_path__");
        assert_eq!(query_shell(&shell, Duration::from_secs(5)), None);
        let _ = std::fs::remove_dir_all(shell.parent().unwrap());
    }

    #[test]
    fn the_sessions_own_path_comes_first_and_only_absolute_new_folders_are_added() {
        let merged = merge(&OsString::from("/usr/bin:/bin"), "/home/me/.local/bin:/usr/bin:relative/dir:/opt/x");
        assert_eq!(merged, OsString::from("/usr/bin:/bin:/home/me/.local/bin:/opt/x"));
    }
}
