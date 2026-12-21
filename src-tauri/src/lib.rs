mod acp;
#[cfg(target_os = "linux")]
mod appimage;
mod clipboard;
mod dirs;
mod job;
mod links;
#[cfg(target_os = "linux")]
mod login_path;
mod pty;

use tauri::{Manager, RunEvent};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Started from a menu, the app has a bare PATH: take the user's shell's if kiro-cli isn't found (Linux only).
    #[cfg(target_os = "linux")]
    login_path::fix_if_needed();
    // As an AppImage, register the icon with the desktop before any window exists (Linux only).
    #[cfg(target_os = "linux")]
    appimage::integrate_from_env();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(pty::Ptys::default())
        .manage(acp::Agents::default())
        .invoke_handler(tauri::generate_handler![
            pty::pty_profiles,
            pty::os_build,
            pty::pty_reset,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_ack,
            pty::pty_resize,
            pty::pty_kill,
            acp::acp_start,
            acp::acp_send,
            acp::acp_stop,
            acp::acp_reset,
            dirs::resolve_dir,
            dirs::list_folder,
            dirs::find_project_root,
            links::open_url,
            links::open_file,
            links::open_folder,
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
