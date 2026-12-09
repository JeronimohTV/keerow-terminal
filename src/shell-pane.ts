import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Channel, invoke } from "@tauri-apps/api/core";
import "@xterm/xterm/css/xterm.css";
import type { Theme } from "./theme";
import { openLink } from "./links";

interface Spawned {
  id: number;
  shell: string;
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
      // Tells xterm.js the far end is ConPTY, which changes how it handles reflow on resize.
      windowsPty: { backend: "conpty" },
      // OSC 8 hyperlinks that programs print: Ctrl+click opens them, like Windows Terminal.
      linkHandler: { activate: (e, uri) => e.ctrlKey && openLink(uri), allowNonHttpProtocols: false },
    });
  }

  async open() {
    // xterm.js measures the cell size once, so the font must be loaded first.
    await document.fonts.load(`${this.theme.fonts.main.size}px "Space Mono"`);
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
    // OSC 7777;keerow;open-kiro;<base64 folder> comes from the `kiro-cli` function in the shell's startup script.
    this.term.parser.registerOscHandler(7777, (data) => {
      const [app, action, b64] = data.split(";");
      if (app !== "keerow" || action !== "open-kiro" || !b64) return false;
      try {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        this.events.onOpenKiro?.(new TextDecoder().decode(bytes));
      } catch {
        // malformed: ignore
      }
      return true;
    });
    this.resizeObserver = new ResizeObserver(() => requestAnimationFrame(() => this.fitNow()));
    this.resizeObserver.observe(this.host);
    this.term.onResize(({ cols, rows }) => {
      if (this.id !== null) invoke("pty_resize", { id: this.id, cols, rows }).catch(() => {});
    });
    if (this.intro) this.term.write(`\x1b[90m${this.intro}\x1b[0m\r\n`);
    await this.spawn();
  }

  /** Skip fitting while hidden (e.g. a background tab); a 0-px box would shrink the shell to 2 columns. */
  private fitNow() {
    if (this.host.clientWidth > 0 && this.host.clientHeight > 0) this.fit.fit();
  }

  focus() {
    this.term.focus();
  }

  private async spawn() {
    const onData = new Channel<ArrayBuffer | number[]>();
    onData.onmessage = (chunk) => {
      this.term.write(chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : Uint8Array.from(chunk));
    };
    const onExit = new Channel<number>();
    onExit.onmessage = (code) => {
      this.id = null;
      if (this.disposed) return; // killed on purpose (closed, or swapped for a Kiro pane)
      this.events.onExit?.(code);
    };
    const { id, shell } = await invoke<Spawned>("pty_spawn", {
      profile: this.profile,
      cwd: this.cwd,
      cols: this.term.cols,
      rows: this.term.rows,
      onData,
      onExit,
    });
    this.id = id;
    this.exited = false;
    this.events.onStart?.(shell);
  }

  /** Keep the pane open after the shell exits; Enter starts a new one. */
  showExited(code: number) {
    this.exited = true;
    this.term.write(`\r\n\x1b[90m[process exited with code ${code}] Press Enter to restart.\x1b[0m\r\n`);
  }

  private send(data: string) {
    if (this.id !== null) invoke("pty_write", { id: this.id, data }).catch(() => {});
  }

  private async copySelection() {
    const text = this.term.getSelection();
    if (!text) return false;
    await invoke("clipboard_write", { text });
    this.term.clearSelection();
    return true;
  }

  private async paste() {
    const text = await invoke<string>("clipboard_read").catch(() => "");
    if (text) this.term.paste(text);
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
