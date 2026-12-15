//! Plain-text clipboard for copy and paste in terminal panes.

#[cfg(windows)]
#[tauri::command(async)]
pub fn clipboard_read() -> Result<String, String> {
    clipboard_win::get_clipboard_string().map_err(|e| e.to_string())
}

#[cfg(windows)]
#[tauri::command(async)]
pub fn clipboard_write(text: String) -> Result<(), String> {
    clipboard_win::set_clipboard_string(&text).map_err(|e| e.to_string())
}

// TODO(linux): a real clipboard. Until then both commands report that it's missing.
#[cfg(not(windows))]
#[tauri::command(async)]
pub fn clipboard_read() -> Result<String, String> {
    Err("The clipboard isn't supported on this platform yet".into())
}

#[cfg(not(windows))]
#[tauri::command(async)]
pub fn clipboard_write(_text: String) -> Result<(), String> {
    Err("The clipboard isn't supported on this platform yet".into())
}
