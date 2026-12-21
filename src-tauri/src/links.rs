//! Opens web links in the user's default browser, and files from the folder panel in their
//! default app.
//!
//! Links: only plain http(s) URLs are accepted, so text from Kiro or a shell can't launch files,
//! `file://` paths or other protocol handlers.
//!
//! Files: a click opens the file the way a double-click in Explorer would, but only for types on an
//! allowlist (text and data, images, audio, video, PDF). Anything else, and on Linux anything with an
//! execute bit or a `#!` line, is shown in the file manager instead (selected in Explorer on
//! Windows; the folder is opened on Linux). Kiro can write files into these folders, so one click
//! must never run one.

use std::path::Path;

/// File types that are safe to open with whatever app is registered: plain text and data, images,
/// audio, video and PDF. Everything else (programs, scripts, shortcuts, installers, macro documents,
/// disk images, config files that apps run, types nobody has listed yet) is shown in the file
/// manager instead. An allowlist, because a blocklist always misses some type that runs code.
const SAFE: &[&str] = &[
    // Text and data
    "txt", "md", "markdown", "log", "csv", "tsv", "json", "jsonc", "yaml", "yml", "toml", "rst",
    // Images (not svg: a browser runs its scripts)
    "png", "jpg", "jpeg", "gif", "bmp", "webp", "ico", "tif", "tiff", "avif", "heic",
    // Audio
    "wav", "mp3", "flac", "ogg", "opus", "m4a", "aac", "wma", "aif", "aiff", "mid", "midi",
    // Video
    "mp4", "mkv", "webm", "mov", "avi", "m4v", "wmv", "mpg", "mpeg",
    // Documents
    "pdf",
];

/// Whether a click must only show the file in the file manager: its type isn't on the safe list,
/// or (on Linux) it has an execute bit or a `#!` line.
fn is_runnable(path: &Path) -> bool {
    let ext = path.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    if !SAFE.contains(&ext.as_str()) {
        return true;
    }
    #[cfg(windows)]
    {
        false
    }
    #[cfg(not(windows))]
    {
        // A file with any execute bit, or one that starts with `#!`, is a program whatever it's called.
        use std::io::Read;
        use std::os::unix::fs::PermissionsExt;
        let Ok(meta) = path.metadata() else { return false };
        if meta.permissions().mode() & 0o111 != 0 {
            return true;
        }
        let mut head = [0u8; 2];
        std::fs::File::open(path).and_then(|mut f| f.read_exact(&mut head)).is_ok() && &head == b"#!"
    }
}

/// Hands one path or URL to the desktop's default handler. The argument always starts with `/` or
/// `http`, never `-`, so it can't be read as an option. The child is reaped on a thread so it doesn't
/// linger as a zombie.
#[cfg(not(windows))]
fn xdg_open(target: &std::ffi::OsStr) -> Result<(), String> {
    use std::process::{Command, Stdio};
    let mut child = Command::new("xdg-open")
        .arg(target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => "xdg-open isn't installed, so links and files can't be opened".to_string(),
            _ => format!("Couldn't open {}: {e}", target.to_string_lossy()),
        })?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// How a file was handled: opened in its app, or shown in Explorer because it's a program.
#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Opened {
    Opened,
    Revealed,
}

/// The file to open: an existing, absolute, local file (no network paths, as in `dirs::checked_dir`).
fn checked_file(path: &str) -> Result<std::path::PathBuf, String> {
    let p = Path::new(path.trim());
    if !p.is_absolute() || crate::dirs::is_network_path(p) || path.contains('"') {
        return Err(format!("Can't open {path}"));
    }
    let p = dunce::canonicalize(p).map_err(|_| format!("File not found: {path}"))?;
    if !p.is_file() {
        return Err(format!("Not a file: {}", p.display()));
    }
    Ok(p)
}

#[tauri::command(async)]
pub fn open_file(path: String) -> Result<Opened, String> {
    let file = checked_file(&path)?;
    let reveal = is_runnable(&file);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = std::process::Command::new("explorer.exe");
        if reveal {
            // explorer wants `/select,"path"` as one argument with the quotes inside it, which
            // Rust's own quoting wouldn't produce. checked_file refused paths containing `"`.
            cmd.raw_arg(format!("/select,\"{}\"", file.display()));
        } else {
            cmd.arg(&file);
        }
        cmd.spawn().map_err(|e| format!("Couldn't open {}: {e}", file.display()))?;
        Ok(if reveal { Opened::Revealed } else { Opened::Opened })
    }
    #[cfg(not(windows))]
    {
        if reveal {
            // Show the folder rather than run the program. (There's no portable "select this file".)
            xdg_open(file.parent().unwrap_or(&file).as_os_str())?;
            Ok(Opened::Revealed)
        } else {
            xdg_open(file.as_os_str())?;
            Ok(Opened::Opened)
        }
    }
}

/// Open a folder from the folder panel in a File Explorer window. Only an existing local folder is
/// accepted (the same check as the panel itself), and Explorer is given it as a plain argument.
#[tauri::command(async)]
pub fn open_folder(path: String) -> Result<(), String> {
    let dir = crate::dirs::checked_dir(None, &path)?;
    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(&dir)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Couldn't open {}: {e}", dir.display()))
    }
    #[cfg(not(windows))]
    {
        xdg_open(dir.as_os_str())
    }
}

fn checked_url(url: &str) -> Result<&str, String> {
    let url = url.trim();
    let lower = url.to_ascii_lowercase();
    let rest = lower.strip_prefix("https://").or_else(|| lower.strip_prefix("http://"));
    let valid = matches!(rest, Some(r) if !r.is_empty())
        && url.len() <= 4096
        && !url.chars().any(|c| c.is_whitespace() || c.is_control() || c == '"');
    if valid {
        return Ok(url);
    }
    // Echo only the start of a rejected value: it came from the page and can be long.
    let shown: String = url.chars().take(200).collect();
    let more = if url.chars().count() > 200 { "..." } else { "" };
    Err(format!("Not a web link: {shown}{more}"))
}

#[tauri::command(async)]
pub fn open_url(url: String) -> Result<(), String> {
    let url = checked_url(&url)?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // url.dll hands the link to the default browser without going through cmd's parsing.
        std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", url])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Couldn't open the browser: {e}"))
    }
    #[cfg(not(windows))]
    {
        xdg_open(std::ffi::OsStr::new(url))
    }
}

#[cfg(test)]
mod tests {
    use super::{checked_file, checked_url, is_runnable};
    use std::path::Path;

    #[test]
    fn programs_and_scripts_are_never_run() {
        for f in [
            "a.exe", "b.BAT", "c.ps1", "d.lnk", "e.vbs", "f.msi", "g.cmd", "h.url", "i.reg", "j.hta", "k.rdp", "l.jnlp", "m.theme",
            "n.diagcab", "o.xll", "p.iqy", "q.slk", "r.wsc", "s.sct", "t.pyw", "u.pyz", "v.library-ms", "w.search-ms", "x.vsto",
            "y.cab", "z.iso", "a.vhd", "b.website", "c.docm", "d.xlsm", "e.pptm", "f.service", "g.svg", "h.html", "i.unknownext",
            "README", "j.png.exe", "k.pdf.lnk",
        ] {
            assert!(is_runnable(Path::new(f)), "{f}");
        }
        for f in ["song.wav", "notes.md", "pic.png", "data.json", "clip.mp4", "doc.pdf", "SHOUT.JPG", "t.csv"] {
            assert!(!is_runnable(Path::new(f)), "{f}");
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn linux_programs_are_never_run() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("keerow-runnable-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let make = |name: &str, body: &str, mode: u32| {
            let p = dir.join(name);
            std::fs::write(&p, body).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(mode)).unwrap();
            p
        };
        assert!(is_runnable(&make("tool", "binary", 0o755)), "an execute bit");
        assert!(is_runnable(&make("script", "#!/bin/sh\necho hi\n", 0o644)), "a #! line");
        assert!(is_runnable(&make("setup.sh", "echo hi", 0o644)), "a script extension");
        assert!(is_runnable(&make("app.desktop", "[Desktop Entry]", 0o644)), "a launcher");
        assert!(!is_runnable(&make("notes.md", "# hello", 0o644)));
        assert!(is_runnable(&make("README", "plain text", 0o644)), "no extension is not on the safe list");
        assert!(is_runnable(&make("run.md", "#!/bin/sh", 0o644)), "a safe type with a #! line");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_existing_local_files() {
        let dir = std::env::temp_dir().join(format!("keerow-open-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("x.md");
        std::fs::write(&file, "x").unwrap();
        assert!(checked_file(file.to_str().unwrap()).is_ok());
        assert!(checked_file(dir.to_str().unwrap()).is_err()); // a folder
        assert!(checked_file(dir.join("missing.md").to_str().unwrap()).is_err());
        assert!(checked_file("relative.md").is_err());
        assert!(checked_file("\\\\server\\share\\x.md").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_web_links() {
        assert!(checked_url("https://kiro.dev/docs?a=1&b=2").is_ok());
        assert!(checked_url("HTTP://example.com").is_ok());
        for bad in ["file:///C:/Windows/System32/calc.exe", "https://", "javascript:alert(1)", "C:\\x.exe", "https://a.com/\" x", "https://a.com/ b"] {
            assert!(checked_url(bad).is_err(), "{bad}");
        }
        let long = format!("x{}", "y".repeat(5000));
        assert!(checked_url(&long).unwrap_err().len() < 250);
    }
}
