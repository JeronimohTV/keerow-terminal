//! Opens web links in the user's default browser, and files from the folder panel in their
//! default app.
//!
//! Links: only plain http(s) URLs are accepted, so text from Kiro or a shell can't launch files,
//! `file://` paths or other protocol handlers.
//!
//! Files: a click opens the file the way a double-click in Explorer would, except programs and
//! scripts (`.exe`, `.bat`, `.ps1`, shortcuts, …). Kiro can write files into these folders, so one
//! click must never run one: those are shown selected in Explorer instead.

use std::path::Path;

/// File types Windows would run rather than open: programs, scripts, shortcuts and installers.
const RUNNABLE: &[&str] = &[
    "exe", "com", "bat", "cmd", "ps1", "psm1", "psd1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "msi", "msp", "mst",
    "scr", "pif", "lnk", "url", "hta", "cpl", "reg", "appref-ms", "application", "jar", "msc", "gadget", "inf",
    "scf", "settingcontent-ms", "appx", "msix", "appxbundle", "msixbundle", "chm",
];

fn is_runnable(path: &Path) -> bool {
    let ext = path.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    if RUNNABLE.contains(&ext.as_str()) {
        return true;
    }
    // Anything else this PC treats as a program (PATHEXT), e.g. .py when Python registered it.
    let pathext = std::env::var("PATHEXT").unwrap_or_default().to_ascii_lowercase();
    !ext.is_empty() && pathext.split(';').any(|p| p.trim_start_matches('.') == ext)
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
        let _ = reveal;
        Err("Opening files is only supported on Windows for now".into())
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
        let _ = dir;
        Err("Opening folders is only supported on Windows for now".into())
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
        let _ = url;
        Err("Opening links is only supported on Windows for now".into())
    }
}

#[cfg(test)]
mod tests {
    use super::{checked_file, checked_url, is_runnable};
    use std::path::Path;

    #[test]
    fn programs_and_scripts_are_never_run() {
        for f in ["a.exe", "b.BAT", "c.ps1", "d.lnk", "e.vbs", "f.msi", "g.cmd", "h.url", "i.reg", "j.hta"] {
            assert!(is_runnable(Path::new(f)), "{f}");
        }
        for f in ["song.wav", "notes.md", "pic.png", "data.json", "README", "clip.mp4"] {
            assert!(!is_runnable(Path::new(f)), "{f}");
        }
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
