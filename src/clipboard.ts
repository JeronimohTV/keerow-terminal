import { invoke } from "@tauri-apps/api/core";

/**
 * Plain-text clipboard. Windows uses the native commands. Where those aren't available (Linux),
 * this falls back to the web view's own clipboard, which needs no extra Rust dependency.
 */
export async function writeClipboard(text: string): Promise<void> {
  try {
    await invoke("clipboard_write", { text });
  } catch {
    await navigator.clipboard.writeText(text);
  }
}

export async function readClipboard(): Promise<string> {
  try {
    return await invoke<string>("clipboard_read");
  } catch {
    return await navigator.clipboard.readText().catch(() => "");
  }
}
