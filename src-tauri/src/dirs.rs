//! Working folders for Kiro and shell panes.
//!
//! Every folder the frontend asks for goes through `checked_dir`, so a pane can only
//! start in a real, existing directory.

use std::path::{Path, PathBuf};

pub fn home() -> Result<PathBuf, String> {
    std::env::var_os("USERPROFILE").map(PathBuf::from).ok_or_else(|| "USERPROFILE isn't set".into())
}

/// Resolve `path` (absolute, relative to `base`, or starting with `~`) to an existing directory.
pub fn checked_dir(base: Option<&str>, path: &str) -> Result<PathBuf, String> {
    let path = path.trim().trim_matches('"');
    // A bare drive like "F:" means that drive's current folder on Windows; users mean its root.
    let drive_root;
    let path = if path.len() == 2 && path.ends_with(':') && path.as_bytes()[0].is_ascii_alphabetic() {
        drive_root = format!("{path}\\");
        drive_root.as_str()
    } else {
        path
    };
    let candidate = if path == "~" {
        home()?
    } else if let Some(rest) = path.strip_prefix("~\\").or_else(|| path.strip_prefix("~/")) {
        home()?.join(rest)
    } else {
        let p = Path::new(path);
        match base {
            Some(b) if p.is_relative() => Path::new(b).join(p),
            _ => p.to_path_buf(),
        }
    };
    // dunce gives a normal "C:\..." path instead of Windows' "\\?\C:\..." form.
    let dir = dunce::canonicalize(&candidate).map_err(|_| format!("Folder not found: {}", candidate.display()))?;
    if !dir.is_dir() {
        return Err(format!("Not a folder: {}", dir.display()));
    }
    Ok(dir)
}

/// The folder a pane should start in: the requested one if valid, otherwise the home folder.
pub fn start_dir(requested: Option<&str>) -> Result<PathBuf, String> {
    match requested {
        Some(p) if !p.trim().is_empty() => checked_dir(None, p),
        _ => home(),
    }
}

#[tauri::command]
pub fn resolve_dir(base: Option<String>, path: String) -> Result<String, String> {
    checked_dir(base.as_deref(), &path).map(|p| p.display().to_string())
}

const MAX_LISTED: usize = 500;

/// Visible subfolders of `path`, sorted by name. Hidden and system folders are left out, like
/// Explorer, and so are dot-folders (`.git`, `.cache`, …), which are tool config rather than places to work.
#[tauri::command]
pub fn list_dirs(path: String) -> Result<Vec<String>, String> {
    let dir = checked_dir(None, &path)?;
    let entries = std::fs::read_dir(&dir).map_err(|e| format!("Can't read {}: {e}", dir.display()))?;
    let mut names: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false) && !is_hidden(e))
        .filter_map(|e| e.file_name().into_string().ok())
        .collect();
    names.sort_by_key(|n| n.to_lowercase());
    names.truncate(MAX_LISTED);
    Ok(names)
}

#[cfg(windows)]
fn is_hidden(e: &std::fs::DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    const HIDDEN: u32 = 0x2;
    const SYSTEM: u32 = 0x4;
    e.file_name().to_string_lossy().starts_with('.')
        || e.metadata().map(|m| m.file_attributes() & (HIDDEN | SYSTEM) != 0).unwrap_or(true)
}

#[cfg(not(windows))]
fn is_hidden(e: &std::fs::DirEntry) -> bool {
    e.file_name().to_string_lossy().starts_with('.')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_relative_and_home() {
        let home = home().unwrap();
        assert_eq!(checked_dir(None, "~").unwrap(), dunce::canonicalize(&home).unwrap());
        let parent = home.parent().unwrap().display().to_string();
        assert_eq!(checked_dir(Some(&home.display().to_string()), "..").unwrap(), dunce::canonicalize(&parent).unwrap());
        assert!(checked_dir(None, r"C:\definitely\not\a\real\folder").is_err());
        assert_eq!(checked_dir(None, "c:").unwrap(), dunce::canonicalize(r"C:\").unwrap());
        let listed = list_dirs(r"C:\".into()).unwrap();
        assert!(listed.iter().any(|n| n.eq_ignore_ascii_case("Windows")));
        assert!(!listed.iter().any(|n| n.eq_ignore_ascii_case("System Volume Information")));
    }
}
