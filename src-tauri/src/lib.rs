mod acp;
mod clipboard;
mod pty;

use tauri::{Manager, RunEvent};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(pty::Ptys::default())
        .manage(acp::Agents::default())
        .invoke_handler(tauri::generate_handler![
            pty::pty_profiles,
            pty::pty_reset,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            acp::acp_start,
            acp::acp_send,
            acp::acp_stop,
            acp::acp_reset,
            clipboard::clipboard_read,
            clipboard::clipboard_write,
        ])
        .build(tauri::generate_context!())
        .expect("error while building keerow-terminal")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                app.state::<pty::Ptys>().kill_all();
                app.state::<acp::Agents>().kill_all();
            }
        });
}
