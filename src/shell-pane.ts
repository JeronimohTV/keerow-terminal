import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Channel, invoke } from "@tauri-apps/api/core";
import "@xterm/xterm/css/xterm.css";
import type { Theme } from "./theme";
import { openLink } from "./links";
import { readClipboard, writeClipboard } from "./clipboard";

/** Report drawn output to the backend once this many bytes have built up (it pauses a shell at about 1 MB outstanding). */
const ACK_BATCH = 128 * 1024;

interface Spawned {
  id: number;
  shell: string;
  token: string;
}

export interface ShellPaneEvents {
  /** Shell started; `shell` is the profile name, e.g. "Windows PowerShell". */
  onStart?: (shell: string) => void;
  /** Shell exited. The owner decides whether to close the pane or call showExited(). */
  onExit?: (code: number) => void;
  /** A program set the window title (OSC 0/2). */
  onTitle?: (title: string) => void;
  onFocus?: () => void;
  /** `kiro-cli` was typed in this shell (PowerShell hook): open Kiro in this folder. */
  onOpenKiro?: (cwd: string) => void;
  /** The shell couldn't be started. The pane shows why and offers Enter to retry. */
  onSpawnFailed?: (message: string) => void;
}

/** The Windows build, set once at startup (see setWindowsBuild); 0 when unknown. */
let windowsBuild = 0;
export function setWindowsBuild(build: number) {
  windowsBuild = build;
}

function xtermTheme(theme: Theme): ITheme {
  const c = theme.colors;
  return {
    background: c.background,
    foreground: c.text,
    cursor: c.accentSoft,
    cursorAccent: c.background,
    selectionBackground: c.accentDeep,
    ...theme.terminal.ansi,
  };
}

/**
 * Text from outside the terminal's own output (kiro-cli's stderr, an error message) made safe to write
 * into it: control characters are dropped, so an escape sequence in it can't set the tab title or move
 * the cursor, and each line starts at the left (`\r\n`). Tabs are kept.
 */
export function plainLines(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
    .replace(/\n/g, "\r\n");
}

/** Anything that can live in a leaf of the split tree. */
export interface Pane {
  open(): Promise<void>;
  focus(): void;
  dispose(): void;
}

/** One shell session over ConPTY, rendered with xterm.js. */
export class ShellPane implements Pane {
  private term: Terminal;
  private fit = new FitAddon();
  private id: number | null = null;
  private exited = false;
  private disposed = false;
  /** A pty_spawn is in flight. */
  private spawning = false;
  /** This shell's open-kiro secret (empty when its startup script doesn't define `kiro-cli`). */
  private token = "";
  private resizeObserver?: ResizeObserver;

  constructor(
    private host: HTMLElement,
    private theme: Theme,
    private profile: string,
    private events: ShellPaneEvents = {},
    /** Grey line printed before the shell starts, e.g. why a Kiro pane became a shell. */
    private intro?: string,
    /** Folder to start in; the home folder if not given. */
    private cwd?: string,
  ) {
    const t = theme.terminal;
    this.term = new Terminal({
      fontFamily: theme.fonts.main.family,
      fontSize: theme.fonts.main.size,
      lineHeight: t.lineHeight,
      cursorStyle: t.cursorStyle,
      cursorBlink: t.cursorBlink,
      scrollback: t.scrollback,
      theme: xtermTheme(theme),
      allowTransparency: false,
      // Every profile (PowerShell, cmd, Git Bash, WSL) runs through ConPTY. With the build number,
      // xterm.js knows whether ConPTY reflows (21376+) and then rewraps text on resize too;
      // without it, reflow stays off and lines ending in a non-space are assumed to wrap.
      windowsPty: { backend: "conpty", buildNumber: windowsBuild || undefined },
      // OSC 8 hyperlinks that programs print: Ctrl+click opens them, like Windows Terminal.
      linkHandler: { activate: (e, uri) => e.ctrlKey && openLink(uri), allowNonHttpProtocols: false },
    });
  }

  async open() {
    // xterm.js measures the cell size once, so the font must be loaded first.
    // Load the theme's own font list (whichever entries are web fonts), not a fixed name.
    const font = this.theme.fonts.main;
    // Bold and italic too: the renderer draws each glyph once and keeps it, so a bold or italic
    // glyph drawn before its face has loaded would stay in a fallback font.
    await Promise.all(
      ["", "bold ", "italic ", "italic bold "].map((style) =>
        document.fonts.load(`${style}${font.size}px ${font.family}`).catch(() => []),
      ),
    );
    if (this.disposed) return; // closed while the font loaded
    this.term.loadAddon(this.fit);
    // Plain URLs in shell output: Ctrl+click opens them, so a normal click can still select text.
    this.term.loadAddon(new WebLinksAddon((e, uri) => e.ctrlKey && openLink(uri)));
    this.term.open(this.host);
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      this.term.loadAddon(webgl);
    } catch {
      // No WebGL: xterm.js falls back to its DOM renderer.
    }
    this.fitNow();
    this.wireInput();
    this.term.textarea?.addEventListener("focus", () => this.events.onFocus?.());
    this.term.onTitleChange((title) => this.events.onTitle?.(title));
    // OSC 7777;keerow;open-kiro;<token>;<base64 folder> comes from the `kiro-cli` function in
    // PowerShell's startup script; OSC 7777;keerow;open-kiro-path;<token>;<folder as text> from the
    // kiro-cli script that Command Prompt and Git Bash run (the folder is everything after the token,
    // `;` included). Either is only honoured with this shell's secret token, so a program's
    // output can't fake it and close the shell.
    this.term.parser.registerOscHandler(7777, (data) => {
      const [app, action, token, ...rest] = data.split(";");
      if (app !== "keerow" || (action !== "open-kiro" && action !== "open-kiro-path")) return false;
      const arg = rest.join(";");
      if (!this.token || token !== this.token || !arg) return true; // swallow fakes silently
      let folder: string;
      if (action === "open-kiro-path") {
        folder = arg;
      } else {
        try {
          folder = new TextDecoder().decode(Uint8Array.from(atob(arg), (c) => c.charCodeAt(0)));
        } catch {
          return true; // malformed
        }
      }
      // Opening Kiro disposes this terminal, which xterm is still parsing: do it after this write.
      setTimeout(() => {
        if (!this.disposed) this.events.onOpenKiro?.(folder);
      }, 0);
      return true;
    });
    this.resizeObserver = new ResizeObserver(() => requestAnimationFrame(() => this.fitNow()));
    this.resizeObserver.observe(this.host);
    this.term.onResize(({ cols, rows }) => {
      if (this.id !== null) invoke("pty_resize", { id: this.id, cols, rows }).catch(() => {});
    });
    // The intro (e.g. why Kiro exited) comes from kiro-cli's stderr, so it's shown as plain text.
    if (this.intro) this.term.write(`\x1b[90m${plainLines(this.intro)}\x1b[0m\r\n`);
    await this.spawn();
  }

  /** Skip fitting while hidden (e.g. a background tab); a 0-px box would shrink the shell to 2 columns. */
  private fitNow() {
    if (this.disposed) return; // a resize frame can still be queued after the pane closes
    if (this.host.clientWidth > 0 && this.host.clientHeight > 0) this.fit.fit();
  }

  focus() {
    this.term.focus();
  }

  /**
   * Start the shell. The pane can close while `pty_spawn` is in flight (a quick tab close, or a
   * swap to Kiro), so a shell that arrives after that is killed straight away instead of being
   * left running with no window. Only one spawn runs at a time, so a double Enter after an exit
   * can't start two shells and orphan the first.
   */
  private async spawn() {
    if (this.spawning || this.disposed) return;
    this.spawning = true;
    // The shell can exit before pty_spawn returns (a missing WSL distro, say). Its exit message then
    // arrives first, and the code after the await must not mark the dead shell as running.
    let died = false;
    const onExit = (code: number) => {
      died = true;
      this.id = null;
      if (this.disposed) return; // killed on purpose (closed, or swapped for a Kiro pane)
      this.events.onExit?.(code);
    };
    // Output arrives as raw bytes; the exit comes last on the same channel as {exit: code}, so it can't overtake the output.
    const onData = new Channel<ArrayBuffer | number[] | { exit: number }>();
    onData.onmessage = (chunk) => {
      if (!(chunk instanceof ArrayBuffer) && !Array.isArray(chunk)) return onExit(chunk.exit);
      if (this.disposed) return; // output already in flight when the pane closed
      const bytes = chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : Uint8Array.from(chunk);
      // Tell the backend once xterm has taken the bytes in; it pauses the shell while too many are outstanding.
      this.term.write(bytes, () => this.ackDrawn(bytes.length));
    };
    const size = { cols: this.term.cols, rows: this.term.rows };
    let spawned: Spawned;
    try {
      spawned = await invoke<Spawned>("pty_spawn", { profile: this.profile, cwd: this.cwd, ...size, onData });
    } catch (e) {
      if (this.disposed) return;
      // Say why in the pane instead of leaving it blank on "Starting"; Enter tries again.
      const message = String(e);
      this.exited = true;
      this.term.write(`\x1b[31mCouldn't start the shell: ${plainLines(message)}\x1b[0m\r\n\x1b[90mPress Enter to try again.\x1b[0m\r\n`);
      this.events.onSpawnFailed?.(message);
      return;
    } finally {
      this.spawning = false;
    }
    if (this.disposed) {
      invoke("pty_kill", { id: spawned.id }).catch(() => {});
      return;
    }
    if (died) return; // already reported through onExit; the pane shows it as exited
    this.id = spawned.id;
    this.token = spawned.token;
    this.ackDrawn(0); // bytes drawn before the id was known
    this.exited = false;
    // A resize while pty_spawn was in flight had no shell to reach (onResize skips a null id).
    if (this.term.cols !== size.cols || this.term.rows !== size.rows) {
      invoke("pty_resize", { id: this.id, cols: this.term.cols, rows: this.term.rows }).catch(() => {});
    }
    this.events.onStart?.(spawned.shell);
  }

  /** Output bytes xterm has taken in that the backend hasn't been told about yet. */
  private unacked = 0;

  /** Report drawn output to the backend in batches, so a flood costs a few calls a second, not one per chunk. */
  private ackDrawn(bytes: number) {
    this.unacked += bytes;
    if (this.unacked < ACK_BATCH || this.id === null) return;
    const n = this.unacked;
    this.unacked = 0;
    invoke("pty_ack", { id: this.id, bytes: n }).catch(() => {});
  }

  /** Keep the pane open after the shell exits; Enter starts a new one. */
  showExited(code: number) {
    this.exited = true;
    this.term.write(`\r\n\x1b[90m[process exited with code ${code}] Press Enter to restart.\x1b[0m\r\n`);
  }

  private send(data: string) {
    if (this.id !== null) invoke("pty_write", { id: this.id, data }).catch(() => {});
  }

  /**
   * Copy the selection. True when there was one, even if the clipboard refused it (then the
   * selection stays, so the user can try again), so a right-click never pastes over a failed copy.
   */
  private async copySelection() {
    const text = this.term.getSelection();
    if (!text) return false;
    try {
      await writeClipboard(text);
      this.term.clearSelection();
    } catch (e) {
      console.error("Copy failed:", e);
    }
    return true;
  }

  private async paste() {
    const text = await readClipboard();
    if (text && !this.disposed) this.term.paste(text); // the pane may have closed while the clipboard was read
  }

  /** Windows Terminal-style keys: Ctrl+C copies when text is selected, otherwise it interrupts. */
  private wireInput() {
    this.term.onData((data) => {
      if (this.exited) {
        if (data === "\r") this.spawn();
        return;
      }
      this.send(data);
    });

    this.term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown" || !e.ctrlKey || e.altKey) return true;
      const key = e.key.toLowerCase();
      if (key === "c" && (e.shiftKey || this.term.hasSelection())) {
        e.preventDefault();
        this.copySelection();
        return false;
      }
      if (key === "v") {
        e.preventDefault(); // stop the browser's own paste so text isn't pasted twice
        this.paste();
        return false;
      }
      return true;
    });

    // Right-click: copy if there's a selection, otherwise paste.
    this.host.addEventListener("contextmenu", async (e) => {
      e.preventDefault();
      if (!(await this.copySelection())) await this.paste();
      this.term.focus();
    });
  }

  dispose() {
    this.disposed = true;
    this.resizeObserver?.disconnect();
    if (this.id !== null) invoke("pty_kill", { id: this.id }).catch(() => {});
    this.id = null;
    this.term.dispose();
  }
}
