import { invoke } from "@tauri-apps/api/core";

/** Open a web link in the default browser. The backend refuses anything that isn't http(s). */
export function openLink(url: string) {
  invoke("open_url", { url }).catch((e) => console.warn(e));
}

/**
 * Every `<a href>` in the app opens in the browser instead of navigating the app's own window.
 * Agent markdown, the Kiro header and any future links all go through here.
 */
export function installLinkHandler() {
  document.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!a) return;
    e.preventDefault();
    // Don't open a link when the click ends a text selection inside it.
    if (window.getSelection()?.toString()) return;
    openLink(a.getAttribute("href")!);
  });
  // Middle-click would otherwise try to open a new webview window.
  document.addEventListener("auxclick", (e) => {
    if ((e.target as HTMLElement | null)?.closest?.("a[href]")) e.preventDefault();
  });
}
