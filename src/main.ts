import { getCurrentWindow } from "@tauri-apps/api/window";
import { getVersion } from "@tauri-apps/api/app";
import { applyTheme, type Theme } from "./theme";
import { Workspace } from "./workspace";
import { bindingFor, label } from "./keybindings";
import { installLinkHandler } from "./links";
import keerowDark from "./themes/keerow-dark.json";

const theme = keerowDark as Theme;
applyTheme(theme);
installLinkHandler();

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!;

$("#theme-name").textContent = theme.name;
getVersion()
  .then((v) => ($("#version").textContent = `v${v}`))
  .catch(() => {}); // the version label is only a nicety

const statusDot = $("#status-dot");
const statusText = $("#status-text");
const menu = $("#profile-menu");
const closeMenu = () => (menu.hidden = true);

let lastStatus = { shell: "Starting", running: true };
let noticeTimer: number | undefined;
const showStatus = () => {
  statusDot.classList.toggle("off", !lastStatus.running);
  statusText.textContent = lastStatus.running ? lastStatus.shell : `${lastStatus.shell} · exited`;
  statusText.title = "";
};

Workspace.create($("#workspace"), $("#tabs"), theme, {
  onStatus(shell, running) {
    lastStatus = { shell, running };
    window.clearTimeout(noticeTimer);
    showStatus();
  },
  // A request that couldn't be done: say so in the status bar for a few seconds, then go back to the pane's status.
  onNotice(text) {
    statusDot.classList.add("off");
    statusText.textContent = text;
    statusText.title = text;
    window.clearTimeout(noticeTimer);
    noticeTimer = window.setTimeout(showStatus, 6000);
  },
})
  .then((ws) => {
    ws.newTab("kiro"); // the app opens straight into Kiro CLI
    $("#btn-new-tab").addEventListener("click", () => ws.newTab());
    const newTabKeys = bindingFor("newTab"); // from the bindings, so the tooltip can't go stale
    $("#btn-new-tab").title = newTabKeys ? `New tab (${label(newTabKeys)})` : "New tab";

    // Shell picker: one entry per detected profile, with its Ctrl+Shift+n shortcut.
    menu.replaceChildren(
      ...ws.profileList.map((p, i) => {
        const item = document.createElement("button");
        item.className = "menu-item";
        const name = document.createElement("span");
        name.textContent = p.name;
        const keys = document.createElement("kbd");
        keys.textContent = ws.profileShortcut(i);
        item.append(name, keys);
        item.addEventListener("click", () => {
          closeMenu();
          ws.newTab(p.id);
        });
        return item;
      }),
    );
    $("#btn-profiles").addEventListener("click", (e) => {
      e.stopPropagation();
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
      menu.style.top = `${r.bottom}px`;
      menu.style.right = `${window.innerWidth - r.right}px`;
      menu.hidden = !menu.hidden;
    });
    document.addEventListener("mousedown", (e) => {
      if (!menu.contains(e.target as Node) && (e.target as HTMLElement).id !== "btn-profiles") closeMenu();
    });
    window.addEventListener("keydown", (e) => e.key === "Escape" && closeMenu());
    window.addEventListener("blur", closeMenu);
  })
  .catch((e) => {
    statusDot.classList.add("off");
    // This only runs when the workspace itself couldn't be set up (resetting old sessions or
    // listing shells failed); a single pane failing reports in that pane. Say what went wrong.
    const why = e instanceof Error ? e.message : String(e);
    statusText.textContent = `keerow-terminal couldn't start: ${why}`;
    statusText.title = why;
    console.error(e);
  });

const win = getCurrentWindow();
// Clicking these must not take keyboard focus from the active pane (Enter would then press the button again).
for (const id of ["#btn-min", "#btn-max", "#btn-close"]) $(id).addEventListener("mousedown", (e) => e.preventDefault());
$("#btn-min").addEventListener("click", () => win.minimize());
$("#btn-max").addEventListener("click", () => win.toggleMaximize());
$("#btn-close").addEventListener("click", () => win.close());
