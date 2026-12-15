//! Makes the keerow icon show when the app runs as an AppImage.
//!
//! Wayland and most Linux shells pick a window's icon by matching its app id to an installed
//! `.desktop` file. A `.deb` installs one; a loose AppImage has none, so its windows get a generic
//! icon. When the AppImage runtime has set `APPIMAGE`, the app therefore writes the same two things
//! the `.deb` would install, into the user's own data folder: `applications/keerow-terminal.desktop`
//! and the icons. Nothing outside `$XDG_DATA_HOME` (default `~/.local/share`) is touched, and
//! nothing at all happens when the app isn't an AppImage.
//!
//! The icon bytes are built into the app (`src-tauri/icons`), not read from a theme, so customising
//! the terminal doesn't change them. The files are only rewritten when their content differs, so a
//! moved AppImage gets its entry fixed at the next launch.

use std::path::{Path, PathBuf};

const ICON_128: &[u8] = include_bytes!("../icons/128x128.png");
const ICON_256: &[u8] = include_bytes!("../icons/128x128@2x.png");

/// The `.desktop` file for an AppImage at `appimage`. None if the path can't be put in an `Exec=`
/// line without escaping rules this doesn't implement: it must be absolute, UTF-8, and free of
/// control characters and of `" ` $ \ %`. Spaces are fine; the path is quoted.
fn desktop_entry(appimage: &Path) -> Option<String> {
    let path = appimage.to_str()?;
    let bad = |c: char| c.is_control() || matches!(c, '"' | '`' | '$' | '\\' | '%');
    if !appimage.is_absolute() || path.chars().any(bad) {
        return None;
    }
    Some(format!(
        "[Desktop Entry]\nCategories=Utility;\nComment=An unofficial, fan-made terminal for Kiro CLI\nExec=\"{path}\"\nStartupWMClass=keerow-terminal\nIcon=keerow-terminal\nName=keerow-terminal\nTerminal=false\nType=Application\n"
    ))
}

/// Write `bytes` to `path` unless the file already holds exactly that. Goes through a temporary file
/// and a rename, so a desktop reading the folder never sees half a file.
fn write_if_changed(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if std::fs::read(path).is_ok_and(|current| current == bytes) {
        return Ok(());
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, path)
}

/// Register the AppImage at `appimage` under `data_home`.
fn integrate(appimage: &Path, data_home: &Path) -> std::io::Result<()> {
    let entry = desktop_entry(appimage).ok_or_else(|| std::io::Error::other("the AppImage path can't be used in a desktop entry"))?;
    write_if_changed(&data_home.join("icons/hicolor/128x128/apps/keerow-terminal.png"), ICON_128)?;
    write_if_changed(&data_home.join("icons/hicolor/256x256/apps/keerow-terminal.png"), ICON_256)?;
    write_if_changed(&data_home.join("applications/keerow-terminal.desktop"), entry.as_bytes())
}

/// Called once at startup. Does nothing unless the AppImage runtime set `APPIMAGE` to an existing file.
/// Best effort: a failure only means the icon stays generic, so it is reported on stderr and ignored.
pub fn integrate_from_env() {
    let Some(appimage) = std::env::var_os("APPIMAGE").map(PathBuf::from).filter(|p| p.is_absolute() && p.is_file()) else {
        return;
    };
    let data_home = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| crate::dirs::home().ok().map(|h| h.join(".local/share")));
    let Some(data_home) = data_home else { return };
    if let Err(e) = integrate(&appimage, &data_home) {
        eprintln!("keerow-terminal: couldn't register the AppImage icon: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("keerow-appimage-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn writes_the_entry_and_icons_and_quotes_spaces() {
        let data = scratch("write");
        integrate(Path::new("/opt/My Apps/keerow.AppImage"), &data).unwrap();
        let entry = std::fs::read_to_string(data.join("applications/keerow-terminal.desktop")).unwrap();
        assert!(entry.contains("Exec=\"/opt/My Apps/keerow.AppImage\"\n"), "{entry}");
        assert!(entry.contains("StartupWMClass=keerow-terminal\n") && entry.contains("Icon=keerow-terminal\n"));
        assert_eq!(std::fs::read(data.join("icons/hicolor/128x128/apps/keerow-terminal.png")).unwrap(), ICON_128);
        assert_eq!(std::fs::read(data.join("icons/hicolor/256x256/apps/keerow-terminal.png")).unwrap(), ICON_256);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn an_unchanged_entry_is_left_alone_and_a_moved_appimage_is_fixed() {
        let data = scratch("update");
        let file = data.join("applications/keerow-terminal.desktop");
        integrate(Path::new("/opt/a.AppImage"), &data).unwrap();
        let first = std::fs::metadata(&file).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(30));
        integrate(Path::new("/opt/a.AppImage"), &data).unwrap();
        assert_eq!(std::fs::metadata(&file).unwrap().modified().unwrap(), first, "rewritten without a change");
        integrate(Path::new("/opt/b.AppImage"), &data).unwrap();
        assert!(std::fs::read_to_string(&file).unwrap().contains("Exec=\"/opt/b.AppImage\""));
        assert!(!data.join("applications/keerow-terminal.tmp").exists(), "temporary file left behind");
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn paths_that_would_need_escaping_are_refused_and_nothing_is_written() {
        let data = scratch("refuse");
        for bad in ["relative.AppImage", "/opt/a\"b.AppImage", "/opt/a$b.AppImage", "/opt/a`b.AppImage", "/opt/a\\b.AppImage", "/opt/a%b.AppImage", "/opt/a\nb.AppImage"] {
            assert!(integrate(Path::new(bad), &data).is_err(), "{bad:?}");
        }
        assert_eq!(std::fs::read_dir(&data).unwrap().count(), 0, "something was written");
        let _ = std::fs::remove_dir_all(&data);
    }
}
