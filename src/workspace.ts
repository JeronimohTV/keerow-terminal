import { getCurrentWindow, ProgressBarStatus } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { ShellPane, setWindowsBuild, type Pane } from "./shell-pane";
import { KiroPane, type KiroActivity } from "./kiro-pane";
import { DEFAULT_BINDINGS, chord, isAltGrText, label, type Action } from "./keybindings";
import type { Theme } from "./theme";

export interface Profile {
  id: string;
  name: string;
}

type Dir = "row" | "column";

/** Shortcuts that open or close something: a held key fires them once, not once per repeat. */
const ONCE_PER_PRESS = /^(newTab|closePane|splitRight|splitDown|profile\d+)$/;

/**
 * Moving an element in the page resets the scroll position of everything inside it (the Kiro log,
 * the folder list, a shell's scrollback). Note them before `move` and put them back after. Whatever
 * was scrolled to the end stays at the end, as the pane's new width changes how tall its content is.
 */
function keepScroll(root: HTMLElement, move: () => void) {
  const saved: [HTMLElement, number, boolean][] = [];
  for (const el of [root, ...root.querySelectorAll<HTMLElement>("*")]) {
    if (el.scrollTop > 0) saved.push([el, el.scrollTop, el.scrollTop + el.clientHeight >= el.scrollHeight - 2]);
  }
  move();
  const restore = () => {
    for (const [el, top, atEnd] of saved) el.scrollTop = atEnd ? el.scrollHeight : top;
  };
  restore();
  // The new size settles over the next frame (side panels hide or show, text rewraps), so whatever
  // was at the end is put back at the end once more.
  requestAnimationFrame(() => {
    for (const [el, , atEnd] of saved) if (atEnd) el.scrollTop = el.scrollHeight;
  });
}

/** Picker entry for a Kiro pane; every other profile is a shell from the backend. */
export const KIRO_PROFILE: Profile = { id: "kiro", name: "Kiro CLI" };

interface Leaf {
  kind: "leaf";
  el: HTMLElement;
  pane: Pane;
  tab: Tab;
  parent: Split | null;
  /** Profile id: "kiro" or a shell id. */
  profile: string;
  /** The shell this pane was before `kiro-cli` turned it into Kiro, so `/quit` can go back to it. */
  shellProfile?: string;
  /** Status bar text: the shell name, or Kiro's status. */
  shell: string;
  title: string | null;
  running: boolean;
  closed: boolean;
  /** What a Kiro pane is doing, for the taskbar. Always "idle" for a shell. */
  activity: KiroActivity;
}

interface Split {
  kind: "split";
  el: HTMLElement;
  dir: Dir;
  a: Node;
  b: Node;
  parent: Split | null;
}

type Node = Leaf | Split;

interface Tab {
  root: Node;
  el: HTMLElement;
  button: HTMLElement;
  label: HTMLElement;
  active: Leaf;
}

export interface WorkspaceEvents {
  /** Active pane changed or its shell started or stopped. */
  onStatus?: (shell: string, running: boolean) => void;
  /** Something the user asked for couldn't be done (for example: there is no shell). Shown briefly. */
  onNotice?: (text: string) => void;
}

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string) => {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  return el;
};

/** Titles that are just the shell's exe path carry no information, so the tab shows the profile name instead. */
const usefulTitle = (t: string) => (t && !/\.exe$/i.test(t.trim()) ? t : null);

/** Tabs, each holding a tree of split panes. */
const CLOSE_ICON = `<svg width="8" height="8" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1" aria-hidden="true"><path d="M0.5 0.5l9 9M9.5 0.5l-9 9"/></svg>`;

export class Workspace {
  private tabs: Tab[] = [];
  private current: Tab | null = null;

  constructor(
    private content: HTMLElement,
    private tabStrip: HTMLElement,
    private theme: Theme,
    private profiles: Profile[],
    private events: WorkspaceEvents = {},
  ) {
    window.addEventListener("keydown", (e) => this.onKey(e), { capture: true });
  }

  static async create(content: HTMLElement, tabStrip: HTMLElement, theme: Theme, events?: WorkspaceEvents) {
    await Promise.all([invoke("pty_reset"), invoke("acp_reset")]);
    const [shells, build] = await Promise.all([invoke<Profile[]>("pty_profiles"), invoke<number>("os_build").catch(() => 0)]);
    // No shell is fine: Kiro panes work without one. A shell is only needed when the user asks for one.
    setWindowsBuild(build);
    return new Workspace(content, tabStrip, theme, [KIRO_PROFILE, ...shells], events);
  }

  get profileList() {
    return this.profiles;
  }

  /** Shortcut label for opening profile n (1-based), if it has one. */
  profileShortcut(index: number) {
    const binding = Object.entries(DEFAULT_BINDINGS).find(([, a]) => a === `profile${index + 1}`)?.[0];
    return binding ? label(binding) : "";
  }

  // ── Panes ─────────────────────────────

  /** The default shell: the first backend profile (PowerShell 7 or Windows PowerShell; on Linux, the user's own shell). Undefined when none was found. */
  private get defaultShell(): string | undefined {
    return this.profiles.find((p) => p.id !== KIRO_PROFILE.id)?.id;
  }

  /** Tell the user a shell is needed for what they asked, and that none was found. */
  private noShell(what: string) {
    this.events.onNotice?.(`No shell was found on this computer, so keerow-terminal can't ${what}.`);
  }

  private makeLeaf(tab: Tab | null, profile: string): Leaf {
    const el = h("div", "leaf");
    const leaf: Leaf = {
      kind: "leaf", el, tab: tab!, parent: null, profile, shell: "", title: null, running: false, closed: false, activity: "idle",
      pane: null as unknown as Pane, // set just below; the pane's callbacks need the leaf to exist
    };
    leaf.pane = profile === KIRO_PROFILE.id ? this.kiroPane(leaf) : this.shellPane(leaf, profile);
    el.addEventListener("mousedown", () => this.setActive(leaf));
    return leaf;
  }

  private host(leaf: Leaf) {
    const host = h("div", "term-host");
    leaf.el.replaceChildren(host);
    return host;
  }

  private kiroPane(leaf: Leaf, cwd?: string): Pane {
    return new KiroPane(
      this.host(leaf),
      this.theme,
      {
        onStatus: (text, running) => {
          leaf.shell = text;
          leaf.running = running;
          this.refresh(leaf);
        },
        onTitle: (title) => {
          leaf.title = title;
          this.refresh(leaf);
        },
        onFocus: () => this.setActive(leaf),
        onActivity: (state) => {
          leaf.activity = state;
          this.updateTaskbar();
        },
        onQuit: (reason) => this.kiroToShell(leaf, reason),
      },
      cwd,
    );
  }

  /** Quitting Kiro keeps the window: the pane becomes a shell in the same place and folder. */
  private kiroToShell(leaf: Leaf, reason: string | null) {
    if (leaf.closed) return;
    const cwd = (leaf.pane as KiroPane).workingDir || undefined;
    // Back to the shell this pane started as, if it's still installed; otherwise the default shell.
    const shell = this.profiles.some((p) => p.id === leaf.shellProfile) ? leaf.shellProfile : this.defaultShell;
    leaf.shellProfile = undefined;
    if (!shell) {
      // Nothing to turn the pane into. A deliberate quit closes it; a failure stays on screen so it can be read.
      if (reason === null) return this.closeLeaf(leaf);
      leaf.running = false;
      leaf.activity = "idle";
      this.updateTaskbar();
      (leaf.pane as KiroPane).showFailure(reason);
      this.refresh(leaf);
      return;
    }
    leaf.pane.dispose();
    leaf.activity = "idle";
    this.updateTaskbar();
    leaf.profile = shell;
    leaf.title = null;
    leaf.running = false;
    leaf.pane = this.shellPane(leaf, leaf.profile, reason ? `[${reason}]` : undefined, cwd);
    this.openLeaf(leaf, leaf.tab === this.current && leaf.tab.active === leaf);
  }

  /** Typing `kiro-cli` in a shell turns that pane into Kiro, working in the shell's folder. */
  private shellToKiro(leaf: Leaf, cwd: string) {
    if (leaf.closed) return;
    leaf.pane.dispose();
    leaf.activity = "idle";
    if (leaf.profile !== KIRO_PROFILE.id) leaf.shellProfile = leaf.profile;
    leaf.profile = KIRO_PROFILE.id;
    leaf.title = null;
    leaf.running = false;
    leaf.pane = this.kiroPane(leaf, cwd);
    this.openLeaf(leaf, leaf.tab === this.current && leaf.tab.active === leaf);
  }

  private shellPane(leaf: Leaf, profile: string, intro?: string, cwd?: string): Pane {
    return new ShellPane(
      this.host(leaf),
      this.theme,
      profile,
      {
        onStart: (shell) => {
          leaf.shell = shell;
          leaf.running = true;
          this.refresh(leaf);
        },
        onExit: (code) => this.onPaneExit(leaf, code),
        onTitle: (title) => {
          leaf.title = usefulTitle(title);
          this.refresh(leaf);
        },
        onFocus: () => this.setActive(leaf),
        onOpenKiro: (dir) => this.shellToKiro(leaf, dir),
        onSpawnFailed: () => {
          leaf.shell = this.profileName(leaf); // "Windows PowerShell · exited", not "Not started · exited"
          leaf.running = false;
          this.refresh(leaf);
        },
      },
      intro,
      cwd,
    );
  }

  private async openLeaf(leaf: Leaf, focus = true) {
    await leaf.pane.open();
    // Starting can take a moment; if another pane or tab was chosen meanwhile, leave the focus there.
    if (focus && !leaf.closed && this.current === leaf.tab && leaf.tab.active === leaf) leaf.pane.focus();
  }

  /** `exit` with code 0 closes the pane, like Windows Terminal. The last pane in the window stays, so the terminal never vanishes. */
  private onPaneExit(leaf: Leaf, code: number) {
    if (leaf.closed) return;
    leaf.running = false;
    // A shell that died before it finished starting never reported its name: use the profile's.
    if (!leaf.shell) leaf.shell = this.profileName(leaf);
    const lastPane = this.tabs.length === 1 && leaf.tab.root === leaf;
    if (code === 0 && !lastPane) this.closeLeaf(leaf);
    else {
      (leaf.pane as ShellPane).showExited(code);
      this.refresh(leaf);
    }
  }

  private setActive(leaf: Leaf) {
    if (leaf.closed) return;
    leaf.tab.active.el.classList.remove("active");
    leaf.tab.active = leaf;
    leaf.el.classList.add("active");
    this.refresh(leaf);
  }

  private profileName(leaf: Leaf) {
    return this.profiles.find((p) => p.id === leaf.profile)?.name ?? "Shell";
  }

  private refresh(leaf: Leaf) {
    const tab = leaf.tab;
    if (tab.active !== leaf) return;
    const name = leaf.title ?? (this.profiles.find((p) => p.id === leaf.profile)?.name || "Starting");
    tab.label.textContent = name;
    tab.button.title = name;
    if (tab === this.current) this.events.onStatus?.(leaf.shell || "Starting", leaf.running);
  }

  private taskbar: KiroActivity = "idle";

  /**
   * The taskbar button shows Kiro's state across the whole window: a moving bar while any pane works,
   * yellow and stopped while any pane waits for an approval (that needs you, so it wins), nothing when all are idle.
   */
  private updateTaskbar() {
    let state: KiroActivity = "idle";
    for (const tab of this.tabs) {
      for (const leaf of this.leaves(tab.root)) {
        if (leaf.closed) continue;
        if (leaf.activity === "waiting") state = "waiting";
        else if (leaf.activity === "busy" && state === "idle") state = "busy";
      }
    }
    if (state === this.taskbar) return;
    this.taskbar = state;
    const bar = state === "waiting" ? { status: ProgressBarStatus.Paused, progress: 100 } : state === "busy" ? { status: ProgressBarStatus.Indeterminate } : { status: ProgressBarStatus.None };
    getCurrentWindow().setProgressBar(bar).catch(() => {}); // only decoration: never worth an error
  }

  private leaves(node: Node): Leaf[] {
    return node.kind === "leaf" ? [node] : [...this.leaves(node.a), ...this.leaves(node.b)];
  }

  private setSize(node: Node, share: number) {
    node.el.style.flex = `${share} 1 0`;
  }

  splitActive(dir: Dir) {
    const tab = this.current;
    if (!tab) return;
    const target = tab.active;
    const profile = this.profileIdFor(target);
    if (!profile) return this.noShell("split a Kiro pane");
    const leaf = this.makeLeaf(tab, profile);
    const split: Split = { kind: "split", el: h("div", `split ${dir}`), dir, a: target, b: leaf, parent: target.parent };
    split.el.style.flex = target.el.style.flex;
    const divider = h("div", "divider");
    keepScroll(target.el, () => {
      this.replace(target, split);
      split.el.append(target.el, divider, leaf.el);
    });
    target.parent = split;
    leaf.parent = split;
    this.setSize(target, 0.5);
    this.setSize(leaf, 0.5);
    this.wireDivider(split, divider);
    tab.el.classList.add("has-splits");
    this.setActive(leaf);
    this.openLeaf(leaf);
  }

  /** New panes copy the shell of the pane they split from. Splitting a Kiro pane opens the default shell beside it. */
  private profileIdFor(leaf: Leaf): string | undefined {
    return leaf.profile === KIRO_PROFILE.id ? this.defaultShell : leaf.profile;
  }

  /** Put `next` where `old` sits in the tree and the DOM. */
  private replace(old: Node, next: Node) {
    const parent = old.parent;
    next.parent = parent;
    if (!parent) this.tabOf(old).root = next;
    else if (parent.a === old) parent.a = next;
    else parent.b = next;
    old.el.replaceWith(next.el);
  }

  private tabOf(node: Node): Tab {
    return node.kind === "leaf" ? node.tab : this.tabOf(node.a);
  }

  private wireDivider(split: Split, divider: HTMLElement) {
    divider.addEventListener("pointerdown", (down) => {
      if (down.button !== 0) return; // only the main button drags
      down.preventDefault();
      divider.setPointerCapture(down.pointerId);
      const move = (e: PointerEvent) => {
        const r = split.el.getBoundingClientRect();
        const pos = split.dir === "row" ? (e.clientX - r.left) / r.width : (e.clientY - r.top) / r.height;
        const share = Math.min(0.9, Math.max(0.1, pos));
        this.setSize(split.a, share);
        this.setSize(split.b, 1 - share);
      };
      // Any way the drag can end: release, cancel (alt-tab, touch interrupted) or losing the capture.
      // Ending only on pointerup left the divider following the mouse after a cancel.
      const end = () => {
        divider.removeEventListener("pointermove", move);
        divider.removeEventListener("pointerup", end);
        divider.removeEventListener("pointercancel", end);
        divider.removeEventListener("lostpointercapture", end);
        if (divider.hasPointerCapture(down.pointerId)) divider.releasePointerCapture(down.pointerId);
      };
      divider.addEventListener("pointermove", move);
      divider.addEventListener("pointerup", end);
      divider.addEventListener("pointercancel", end);
      divider.addEventListener("lostpointercapture", end);
    });
  }

  closeLeaf(leaf: Leaf) {
    if (leaf.closed) return;
    leaf.closed = true;
    this.updateTaskbar();
    const tab = leaf.tab;
    leaf.pane.dispose();
    const parent = leaf.parent;
    if (!parent) return this.removeTab(tab);
    const sibling = parent.a === leaf ? parent.b : parent.a;
    sibling.el.style.flex = parent.el.style.flex;
    // Moving the sibling's element in the DOM blurs anything focused inside it, so note it first.
    const hadFocus = sibling.el.contains(document.activeElement);
    keepScroll(sibling.el, () => this.replace(parent, sibling));
    if (tab.root.kind === "leaf") tab.el.classList.remove("has-splits");
    // Only a closed active pane hands focus on; a background pane exiting leaves the active one alone.
    if (tab.active !== leaf) {
      if (hadFocus && tab === this.current) tab.active.pane.focus();
      return;
    }
    const next = this.leaves(sibling)[0];
    this.setActive(next);
    if (tab === this.current) next.pane.focus();
  }

  /** Move focus to the nearest pane in that direction. False when there is none, so the key can go to the shell. */
  focusDirection(dir: "left" | "right" | "up" | "down"): boolean {
    const tab = this.current;
    if (!tab) return false;
    const from = tab.active.el.getBoundingClientRect();
    const cx = from.left + from.width / 2;
    const cy = from.top + from.height / 2;
    let best: Leaf | null = null;
    let bestDist = Infinity;
    for (const leaf of this.leaves(tab.root)) {
      if (leaf === tab.active) continue;
      const r = leaf.el.getBoundingClientRect();
      const ok =
        dir === "left" ? r.right <= from.left + 1 :
        dir === "right" ? r.left >= from.right - 1 :
        dir === "up" ? r.bottom <= from.top + 1 :
        r.top >= from.bottom - 1;
      if (!ok) continue;
      const d = Math.hypot(r.left + r.width / 2 - cx, r.top + r.height / 2 - cy);
      if (d < bestDist) [best, bestDist] = [leaf, d];
    }
    if (!best) return false;
    this.setActive(best);
    best.pane.focus();
    return true;
  }

  // ── Tabs ──────────────────────────────

  newTab(profileId: string | undefined = this.defaultShell) {
    if (!profileId) return this.noShell("open a shell tab");
    const el = h("div", "tab-content");
    const button = h("div", "tab");
    const labelEl = h("span", "tab-label");
    const close = h("button", "tab-close");
    close.innerHTML = CLOSE_ICON; // a fixed SVG, no user text
    close.setAttribute("aria-label", "Close tab");
    button.append(labelEl, close);
    // root and active are set once the first leaf exists; the leaf needs `tab` first.
    const tab = { el, button, label: labelEl } as Partial<Tab> as Tab;
    const leaf = this.makeLeaf(tab, profileId);
    tab.root = leaf;
    tab.active = leaf;
    leaf.el.classList.add("active");
    el.append(leaf.el);
    this.setSize(leaf, 1);
    labelEl.textContent = this.profiles.find((p) => p.id === profileId)?.name ?? "Shell";

    button.addEventListener("mousedown", (e) => {
      if (e.button === 1) e.preventDefault(); // middle-click closes, don't autoscroll
    });
    button.addEventListener("click", () => this.activateTab(tab));
    button.addEventListener("auxclick", (e) => e.button === 1 && this.closeTab(tab));
    // Keep focus in the active pane: a click on the close button would otherwise focus it, and removing a background tab then drops focus to the page.
    close.addEventListener("mousedown", (e) => e.preventDefault());
    close.addEventListener("click", (e) => {
      e.stopPropagation();
      this.closeTab(tab);
    });

    this.tabs.push(tab);
    this.tabStrip.append(button);
    this.content.append(el);
    this.activateTab(tab);
    this.openLeaf(leaf);
  }

  activateTab(tab: Tab) {
    if (this.current) {
      this.current.el.classList.remove("shown");
      this.current.button.classList.remove("active");
    }
    this.current = tab;
    tab.el.classList.add("shown");
    tab.button.classList.add("active");
    tab.button.scrollIntoView({ block: "nearest", inline: "nearest" });
    this.refresh(tab.active);
    requestAnimationFrame(() => tab.active.pane.focus());
  }

  closeTab(tab: Tab) {
    for (const leaf of this.leaves(tab.root)) {
      leaf.closed = true;
      leaf.pane.dispose();
    }
    this.removeTab(tab);
  }

  private removeTab(tab: Tab) {
    const i = this.tabs.indexOf(tab);
    if (i < 0) return;
    this.tabs.splice(i, 1);
    this.updateTaskbar(); // the closed tab's panes may have been the ones that were busy or waiting
    tab.el.remove();
    tab.button.remove();
    if (this.tabs.length === 0) {
      getCurrentWindow().close();
      return;
    }
    if (this.current === tab) this.activateTab(this.tabs[Math.min(i, this.tabs.length - 1)]);
  }

  /** Switch to the next or previous tab. False when there is only one, so the key can go to the shell. */
  private cycleTab(step: number): boolean {
    if (!this.current || this.tabs.length < 2) return false;
    const i = this.tabs.indexOf(this.current);
    this.activateTab(this.tabs[(i + step + this.tabs.length) % this.tabs.length]);
    return true;
  }

  // ── Keys ──────────────────────────────

  private onKey(e: KeyboardEvent) {
    if (e.type !== "keydown" || isAltGrText(e)) return; // AltGr typing, not a shortcut
    const action = DEFAULT_BINDINGS[chord(e)];
    if (!action) return;
    // Holding a key that opens or closes something would do it once per repeat (a held Ctrl+Shift+W
    // closed every pane, then the window). Switching tabs or panes by holding is fine.
    if (e.repeat && ONCE_PER_PRESS.test(action)) {
      e.preventDefault();
      e.stopPropagation(); // the repeat must not reach the shell either
      return;
    }
    if (!this.run(action)) return;
    e.preventDefault();
    e.stopPropagation(); // keep the shortcut out of the shell
  }

  /** Returns false when the action doesn't apply, so the key still reaches the shell. */
  private run(action: Action): boolean {
    const n = Number(action.replace(/\D/g, ""));
    if (action.startsWith("tab") && n) {
      const tab = this.tabs[n - 1];
      if (!tab) return false;
      this.activateTab(tab);
      return true;
    }
    if (action.startsWith("profile") && n) {
      const profile = this.profiles[n - 1];
      if (!profile) return false;
      this.newTab(profile.id);
      return true;
    }
    switch (action) {
      case "newTab": this.newTab(); return true;
      case "closePane": if (this.current) this.closeLeaf(this.current.active); return true;
      case "nextTab": return this.cycleTab(1);
      case "prevTab": return this.cycleTab(-1);
      case "splitRight": this.splitActive("row"); return true;
      case "splitDown": this.splitActive("column"); return true;
      case "focusLeft": return this.focusDirection("left");
      case "focusRight": return this.focusDirection("right");
      case "focusUp": return this.focusDirection("up");
      case "focusDown": return this.focusDirection("down");
    }
    return false;
  }
}
