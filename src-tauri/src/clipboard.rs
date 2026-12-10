//! Plain-text clipboard for copy and paste in terminal panes.

#[tauri::command(async)]
pub fn clipboard_read() -> Result<String, String> {
    clipboard_win::get_clipboard_string().map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn clipboard_write(text: String) -> Result<(), String> {
    clipboard_win::set_clipboard_string(&text).map_err(|e| e.to_string())
}
