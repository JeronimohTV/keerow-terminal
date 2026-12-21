//! Working folders for Kiro and shell panes.
//!
//! Every folder the frontend asks for goes through `checked_dir`, so a pane can only
//! start in a real, existing directory.

use std::path::{Path, PathBuf};

#[cfg(windows)]
const HOME_VAR: &str = "USERPROFILE";
#[cfg(not(windows))]
const HOME_VAR: &str = "HOME";

pub fn home() -> Result<PathBuf, String> {
    std::env::var_os(HOME_VAR).map(PathBuf::from).ok_or_else(|| format!("{HOME_VAR} isn't set"))
}

/// Resolve `path` (absolute, relative to `base`, or starting with `~`) to an existing directory.
pub fn checked_dir(base: Option<&str>, path: &str) -> Result<PathBuf, String> {
    let path = path.trim().trim_matches('"');
    // Drive letters are a Windows thing: on Linux "F:" and "C:foo" are ordinary folder names.
    #[cfg(windows)]
    let drive_root;
    #[cfg(windows)]
    let path = {
        // A bare drive like "F:" means that drive's current folder on Windows; users mean its root.
        if path.len() == 2 && path.ends_with(':') && path.as_bytes()[0].is_ascii_alphabetic() {
            drive_root = format!("{path}\\");
            drive_root.as_str()
        } else {
            path
        }
    };
    // "C:foo" is drive-relative: Windows reads it against C:'s own current folder, and joining it
    // onto a base replaces the base. It's nearly always a typo for C:\foo, so say so instead.
    #[cfg(windows)]
    {
        let b = path.as_bytes();
        if b.len() > 2 && b[1] == b':' && b[0].is_ascii_alphabetic() && b[2] != b'\\' && b[2] != b'/' {
            return Err(format!("{path} is relative to a drive's current folder. Use {}:\\{} instead.", &path[..1], &path[2..]));
        }
    }
    let candidate = if path == "~" {
        home()?
    } else if let Some(rest) = path.strip_prefix("~/").or_else(|| cfg!(windows).then(|| path.strip_prefix("~\\")).flatten()) {
        home()?.join(rest)
    } else {
        let p = Path::new(path);
        match base {
            Some(b) if p.is_relative() => Path::new(b).join(p),
            _ => p.to_path_buf(),
        }
    };
    // A network path (\\server\share, or the \\?\ and \\.\ device forms) would make Windows contact
    // that host just to check it, sending this user's credentials (NTLM) to whoever answers. A share
    // mapped to a drive letter still works.
    if is_network_path(&candidate) {
        return Err(format!(
            "Network paths like {} aren't supported. Map the share to a drive letter and use that instead.",
            candidate.display()
        ));
    }
    // dunce gives a normal "C:\..." path instead of Windows' "\\?\C:\..." form.
    let dir = dunce::canonicalize(&candidate).map_err(|_| format!("Folder not found: {}", candidate.display()))?;
    if !dir.is_dir() {
        return Err(format!("Not a folder: {}", dir.display()));
    }
    Ok(dir)
}

/// `\\server\share`, `//server/share`, `\\?\…` or `\\.\…`: anything that starts with two slashes.
/// Windows only: there, checking such a path contacts the host. On Linux `//tmp` is just `/tmp`.
#[cfg(windows)]
pub(crate) fn is_network_path(p: &Path) -> bool {
    let s = p.as_os_str().to_string_lossy();
    let b = s.as_bytes();
    b.len() >= 2 && matches!(b[0], b'\\' | b'/') && matches!(b[1], b'\\' | b'/')
}

#[cfg(not(windows))]
pub(crate) fn is_network_path(_: &Path) -> bool {
    false
}

/// The folder a pane should start in: the requested one if valid, otherwise the home folder.
pub fn start_dir(requested: Option<&str>) -> Result<PathBuf, String> {
    match requested {
        Some(p) if !p.trim().is_empty() => checked_dir(None, p),
        _ => home(),
    }
}

#[tauri::command(async)]
pub fn resolve_dir(base: Option<String>, path: String) -> Result<String, String> {
    checked_dir(base.as_deref(), &path).map(|p| p.display().to_string())
}

/// `path` with `.` and `..` folded away, without touching the disk, and without a `\\?\` prefix.
fn lexical_normal(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in dunce::simplified(path).components() {
        match c {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Whether two folder paths name the same folder: ignoring letter case on Windows, where
/// `c:\users\me` and `C:\Users\Me` are one folder. Both should already be `lexical_normal`.
fn same_folder(a: &Path, b: &Path) -> bool {
    if cfg!(windows) {
        a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
    } else {
        a == b
    }
}

const PROJECT_MARKERS: [&str; 6] = [".git", ".kiro", "package.json", "Cargo.toml", "pyproject.toml", "go.mod"];
const MAX_CLIMB: usize = 12;

/// The project a file belongs to: the nearest folder above it with a marker (`.git`, `package.json`, ...),
/// else the nearest existing folder around it. Never climbs to the home folder or a drive root, so a
/// stray `.git` there doesn't make everything one project. `None` when the path isn't absolute or
/// sits on a network share (checking would contact the host, as in `checked_dir`).
pub fn project_root(path: &str, home: Option<&Path>) -> Option<PathBuf> {
    let raw = Path::new(path.trim().trim_matches('"'));
    if !raw.is_absolute() || is_network_path(raw) {
        return None;
    }
    // Fold `.` and `..` first: the climb goes by parent, which would be wrong for `a/../b`.
    let normal = lexical_normal(raw);
    let p = normal.as_path();
    let home = home.map(lexical_normal);
    let is_stop = |d: &Path| d.parent().is_none() || home.as_deref().is_some_and(|h| same_folder(h, d));
    // The folder the file lives in (or the folder itself), as far as it exists.
    let mut start = if p.is_dir() { Some(p) } else { p.parent() };
    while let Some(d) = start {
        if d.is_dir() {
            break;
        }
        start = d.parent();
    }
    let start = start?;
    let mut dir = start;
    for _ in 0..MAX_CLIMB {
        if is_stop(dir) {
            break;
        }
        if PROJECT_MARKERS.iter().any(|m| dir.join(m).exists()) {
            return Some(dir.to_path_buf());
        }
        dir = dir.parent()?;
    }
    Some(start.to_path_buf())
}

#[tauri::command(async)]
pub fn find_project_root(path: String) -> Option<String> {
    let home = home().ok();
    project_root(&path, home.as_deref()).map(|p| dunce::simplified(&p).display().to_string())
}
const MAX_LISTED: usize = 500;

/// What the folder panel shows: the subfolders and the files in a folder, each sorted by name.
#[derive(serde::Serialize, Debug, PartialEq)]
pub struct Listing {
    pub dirs: Vec<String>,
    pub files: Vec<String>,
}

/// Visible subfolders and files of `path`. Hidden and system entries are left out, like Explorer,
/// and so are dot-names (`.git`, `.env`, …), which are tool config rather than things to open.
#[tauri::command(async)]
pub fn list_folder(path: String) -> Result<Listing, String> {
    let dir = checked_dir(None, &path)?;
    let entries = std::fs::read_dir(&dir).map_err(|e| format!("Can't read {}: {e}", dir.display()))?;
    let (mut dirs, mut files) = (Vec::new(), Vec::new());
    // The hidden check comes first: it uses the attributes read_dir already has, while is_dir()
    // asks the disk again. path().is_dir() follows symlinks and junctions (file_type() doesn't),
    // so linked folders show. Hidden/system still comes from the entry itself, like Explorer.
    // Stop once there are enough: a folder with 100,000 entries shouldn't be checked in full.
    // NTFS lists names in order already, so the first ones found are the first ones by name.
    for e in entries.filter_map(|e| e.ok()).filter(|e| !is_hidden(e)).take(MAX_LISTED) {
        let Ok(name) = e.file_name().into_string() else { continue };
        if e.path().is_dir() { dirs.push(name) } else { files.push(name) }
    }
    dirs.sort_by_key(|n| n.to_lowercase());
    files.sort_by_key(|n| n.to_lowercase());
    Ok(Listing { dirs, files })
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
        assert!(checked_dir(None, "definitely-not-a-real-folder").is_err());
        assert!(checked_dir(Some(&home.display().to_string()), "definitely-not-a-real-folder").is_err());
    }

    #[cfg(windows)]
    #[test]
    fn lists_a_drive_root() {
        assert!(checked_dir(None, r"C:\definitely\not\a\real\folder").is_err());
        assert_eq!(checked_dir(None, "c:").unwrap(), dunce::canonicalize(r"C:\").unwrap());
        let listed = list_folder(r"C:\".into()).unwrap().dirs;
        assert!(listed.iter().any(|n| n.eq_ignore_ascii_case("Windows")));
        assert!(!listed.iter().any(|n| n.eq_ignore_ascii_case("System Volume Information")));
    }

    #[cfg(windows)]
    #[test]
    fn rejects_drive_relative_paths() {
        let home = home().unwrap().display().to_string();
        let err = checked_dir(Some(&home), "C:Windows").unwrap_err();
        assert!(err.contains(r"C:\Windows"), "{err}");
        assert!(checked_dir(Some(&home), r"C:\Windows").is_ok());
        assert!(checked_dir(Some(&home), "C:/Windows").is_ok());
    }

    /// Refused before any disk or network access: 10.255.255.1 doesn't answer, so a lookup would take ~20 s.
    #[cfg(windows)]
    #[test]
    fn rejects_network_paths_without_contacting_the_host() {
        let start = std::time::Instant::now();
        for p in [r"\\10.255.255.1\x", "//10.255.255.1/x", r"\\?\UNC\10.255.255.1\x", r"\\.\pipe\x"] {
            let err = checked_dir(None, p).unwrap_err();
            assert!(err.contains("Network paths"), "{p}: {err}");
        }
        // Reached through a relative path from a network base, too.
        assert!(checked_dir(Some(r"\\10.255.255.1\x"), "sub").unwrap_err().contains("Network paths"));
        assert!(start.elapsed() < std::time::Duration::from_secs(2), "took {:?}", start.elapsed());
        // Local paths still work.
        assert!(checked_dir(None, r"C:\Windows").is_ok());
    }

    /// On Linux a colon or a double slash is nothing special: they are plain folder and path names.
    #[cfg(not(windows))]
    #[test]
    fn windows_path_rules_do_not_apply() {
        let root = dunce::canonicalize(std::env::temp_dir()).unwrap().join(format!("keerow-dirs-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("C:foo")).unwrap();
        std::fs::create_dir_all(root.join("F:")).unwrap();
        let base = root.display().to_string();
        assert_eq!(checked_dir(Some(&base), "C:foo").unwrap(), root.join("C:foo"));
        assert_eq!(checked_dir(Some(&base), "F:").unwrap(), root.join("F:"));
        // `//tmp` is `/tmp`, not a network share.
        assert!(checked_dir(None, "//tmp").is_ok());
        // `~/x` still means the home folder, and `~\x` is just a name.
        assert!(checked_dir(None, "~").is_ok());
        assert!(checked_dir(Some(&base), "~\\x").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A scratch folder under %TEMP% with one of each kind of subfolder.
    #[cfg(windows)]
    fn scratch() -> PathBuf {
        use std::process::Command;
        let root = std::env::temp_dir().join(format!("keerow-dirs-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for d in ["plain", "Zeta", ".dotted", "hidden", "system", "target-for-link"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        std::fs::write(root.join("a-file.txt"), "x").unwrap();
        let attrib = |flag: &str, name: &str| {
            assert!(Command::new("attrib").arg(flag).arg(root.join(name)).status().unwrap().success());
        };
        attrib("+h", "hidden");
        attrib("+s", "system");
        // A junction needs no admin rights, unlike a symlink.
        let ok = Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(root.join("linked"))
            .arg(root.join("target-for-link"))
            .output()
            .unwrap()
            .status
            .success();
        assert!(ok, "mklink /J failed");
        root
    }

    #[test]
    fn finds_the_project_root_of_a_file() {
        let root = std::env::temp_dir().join(format!("keerow-root-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("proj").join(".git")).unwrap();
        std::fs::create_dir_all(root.join("proj").join("src").join("deep")).unwrap();
        std::fs::create_dir_all(root.join("loose")).unwrap();
        let file = root.join("proj").join("src").join("deep").join("new-file.rs"); // doesn't exist yet
        assert_eq!(project_root(file.to_str().unwrap(), Some(&root)), Some(root.join("proj")));
        // No marker anywhere: the file's own folder.
        let loose = root.join("loose").join("a.txt");
        assert_eq!(project_root(loose.to_str().unwrap(), Some(&root)), Some(root.join("loose")));
        // A Kiro-only project (just a .kiro folder) counts, so a steering file inside it finds the project root.
        std::fs::create_dir_all(root.join("kiro-only").join(".kiro").join("steering")).unwrap();
        let steering = root.join("kiro-only").join(".kiro").join("steering").join("x.md");
        assert_eq!(project_root(steering.to_str().unwrap(), Some(&root)), Some(root.join("kiro-only")));
        // The home folder itself is never a project, even with a marker in it.
        std::fs::create_dir_all(root.join(".git")).unwrap();
        assert_eq!(project_root(loose.to_str().unwrap(), Some(&root)), Some(root.join("loose")));
        // The same folders written another way still count as the home folder: `..` segments, and on
        // Windows a different letter case. Before, the climb passed home and stopped at its marker.
        let dotted = root.join("proj").join("..").join("loose").join("a.txt");
        assert_eq!(project_root(dotted.to_str().unwrap(), Some(&root)), Some(root.join("loose")));
        #[cfg(windows)]
        {
            let shouting = loose.to_str().unwrap().to_uppercase();
            let got = project_root(&shouting, Some(&root)).unwrap();
            assert_eq!(got.to_str().unwrap().to_lowercase(), root.join("loose").to_str().unwrap().to_lowercase());
            let quiet_home = PathBuf::from(root.to_str().unwrap().to_lowercase());
            let got = project_root(loose.to_str().unwrap(), Some(&quiet_home)).unwrap();
            assert_eq!(got.to_str().unwrap().to_lowercase(), root.join("loose").to_str().unwrap().to_lowercase());
        }
        assert_eq!(project_root("relative\\x.txt", None), None);
        assert_eq!(project_root("\\\\server\\share\\x.txt", None), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(windows)]
    #[test]
    fn lists_visible_folders_links_and_files() {
        let root = scratch();
        std::fs::write(root.join(".env"), "x").unwrap();
        std::fs::write(root.join("B-song.wav"), "x").unwrap();
        let listed = list_folder(root.display().to_string());
        let _ = std::fs::remove_dir_all(&root); // removes the junction itself, not its target's contents twice
        let listed = listed.unwrap();
        assert_eq!(listed.dirs, vec!["linked", "plain", "target-for-link", "Zeta"]);
        assert_eq!(listed.files, vec!["a-file.txt", "B-song.wav"]);
    }
}
