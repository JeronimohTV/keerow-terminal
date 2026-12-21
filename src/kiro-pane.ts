import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { AcpClient, AcpError, ClientStopped } from "./acp-client";
import { buildBanner, buildKiroHeader } from "./banner";
import { renderMarkdown, settledBoundary } from "./markdown";
import { KiroState } from "./kiro/state";
import { KiroHud, DEFAULT_HUD_ITEMS } from "./kiro/hud";
import { BUILTIN_COMMANDS, UNAVAILABLE_MESSAGE, findBuiltin, type Choice, type CommandContext } from "./kiro/commands";
import { SlashMenu, type MenuEntry } from "./kiro/autocomplete";
import { PromptEditor } from "./kiro/prompt-input";
import { consentAnswer, consentOf, durationChoices, ruleChoices } from "./kiro/consent";
import { fileChange, mergeToolInfo, renderToolCall, renderToolDetails, type ToolInfo } from "./kiro/tool-details";
import { ActivityPanel, activityEntry } from "./kiro/activity";
import { InfoPanel, SHOW_SESSION_LIST } from "./kiro/info-panel";
import { READS_NEEDED, isInside, isWrite, outsidePaths, pathKey } from "./kiro/project-hint";
import type { Theme } from "./theme";
import { appendMarked, el, elMarked } from "./dom";
import { writeClipboard } from "./clipboard";

export type KiroActivity = "idle" | "busy" | "waiting";

export interface KiroPaneEvents {
  /** Status text for the status bar. */
  onStatus?: (text: string, running: boolean) => void;
  onTitle?: (title: string) => void;
  onFocus?: () => void;
  /** What Kiro is doing: nothing, working on a turn, or waiting for the user to answer an approval card. */
  onActivity?: (state: KiroActivity) => void;
  /** The user quit (/quit, Ctrl+D) or the agent exited. The owner turns this pane into a shell. */
  onQuit?: (reason: string | null) => void;
}

interface PermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

interface AgentCommand {
  name: string;
  description: string;
  hint?: string;
}

/** Bare words that also quit, for people who type them out of habit. */
const QUIT_WORDS = new Set(["exit", "quit"]);
/** Quitting works even while Kiro is busy, so a stuck turn can't trap the pane. */
const isQuit = (text: string) => QUIT_WORDS.has(text.trim().toLowerCase()) || /^\/(quit|exit|q)\s*$/i.test(text.trim());
/** How long Kiro gets to stop after Esc before the pane says it isn't responding. */
const CANCEL_GRACE_MS = 10_000;
const TOOL_STATUS: Record<string, string> = { pending: "○", in_progress: "◌", completed: "✓", failed: "✗" };
const IDLE_PLACEHOLDER = "Ask Kiro anything  ·  / for commands  ·  /quit to drop to a shell";
/** How long an approval card ignores keys after it appears. */
const PERM_KEY_GRACE_MS = 600;
const SWITCH_WHILE_BUSY = "Wait for Kiro to finish (or press Esc) before switching conversation.";

/**
 * Long-session limits. Past these, the oldest log blocks, activity entries (with the tool
 * inputs and outputs they hold) and saved replies are dropped, so memory and layout cost
 * stay flat however long a conversation runs.
 */
const MAX_LOG_BLOCKS = 1000;
const MAX_ACTIVITY_ENTRIES = 1500;
const MAX_RESPONSES = 50;

/** A Kiro CLI session over ACP, drawn by keerow-terminal. */
export class KiroPane {
  private client: AcpClient;
  private engine: "v2" | "v3" = "v3";
  private sessionId: string | null = null;
  /** A `session/new` is in flight: its id isn't known yet, so updates from any non-retired session are its own. */
  private starting = false;
  /** Sessions this pane has left (`/clear`, `/cd`, resume). Their late updates are dropped. */
  private retired = new Set<string>();
  private cwd = "";
  private busy = false;
  private quitting = false;

  readonly state = new KiroState();
  private agentCommands: AgentCommand[] = [];
  private hud: KiroHud;
  private menu: SlashMenu;

  private root = el("div", "kiro");
  /** Top area: the conversation log with the activity panel beside it. */
  private body = el("div", "kiro-body");
  /** Everything right of the info panel: the log area above the HUD and prompt. */
  private main = el("div", "kiro-main");
  private log = el("div", "kiro-log");
  /** True while the user is at the bottom of the log, so new output keeps it in view. */
  private stickToEnd = true;
  private activity: ActivityPanel;
  private info: InfoPanel;
  private inputRow = el("div", "kiro-input-row");
  /** A thin moving bar on the prompt area's top line while Kiro CLI is connecting. */
  private loadingBar = el("div", "kiro-loading");
  private input = el("textarea", "kiro-input");

  // Current streaming targets for the turn in progress.
  /**
   * The reply being streamed. Finished markdown blocks (up to `settled` characters, always ending
   * on a blank line outside a code fence) are rendered once into their own elements; only `tail`,
   * the unfinished last block, is re-rendered as text arrives.
   */
  private agentMsg: {
    el: HTMLElement;
    text: string;
    /** text length last rendered */
    shown: number;
    settled: number;
    tail: HTMLElement;
  } | null = null;
  private userMsg: { el: HTMLElement; text: string } | null = null;
  private thought: { el: HTMLDetailsElement; body: HTMLElement; text: string } | null = null;
  private tools = new Map<string, HTMLDetailsElement>();
  /** Everything Kiro has sent about each tool call, for approval cards. */
  private toolInfo = new Map<string, ToolInfo>();
  /** Tool calls already counted in the changed-files list (a "completed" update can repeat). */
  private recordedChanges = new Set<string>();
  /** Tool calls already counted towards a "switch to this project" suggestion. */
  private hintedTools = new Set<string>();
  private hintReads = new Map<string, { root: string; reads: number }>();
  private hintPending: string | null = null;
  /** Projects already offered (and turned down, or taken), so the card doesn't come back. */
  private hintDismissed = new Set<string>();
  private renderQueued = false;
  private promptObserver: ResizeObserver | null = null;
  /**
   * Cancellers for every card still waiting for an answer. Each card adds its own and removes it
   * when answered, so a second card can't hide the first from Esc, cancel or a log reset, and
   * every permission request Kiro sends gets a reply.
   */
  private openPermissions = new Set<() => void>();
  private openChoices = new Set<() => void>();
  /** Blocks opened by a HUD click, so a second click on the same item can remove them. */
  private hudPanel: { command: string; nodes: Node[] } | null = null;
  private inputObserver?: ResizeObserver;
  /** History, auto-closing pairs and indent for the prompt box. */
  private editor!: PromptEditor;
  private cancelTimer?: number;
  /** Esc went unanswered for CANCEL_GRACE_MS: the next Esc restarts Kiro CLI. */
  private unresponsive = false;
  /** A session/load is replaying history: its turn_completions are old turns. */
  private replaying = false;
  private banner?: ReturnType<typeof buildBanner>;
  /** Full agent text per completed turn, newest last (for /copy). */
  private responses: string[] = [];
  private turnText = "";

  constructor(
    private host: HTMLElement,
    private theme: Theme,
    private events: KiroPaneEvents = {},
    /** Folder to work in; the home folder if not given. */
    initialCwd?: string,
  ) {
    this.cwd = initialCwd ?? "";
    this.client = this.makeClient();
    this.activity = new ActivityPanel(theme.layout.activity?.position ?? "right", this.log);
    const info = theme.layout.info;
    this.info = new InfoPanel(
      info?.position ?? "left",
      this.state,
      { onFolder: (p) => this.fromPanel(this.showFolder(p)), onBrowse: () => this.fromPanel(this.browseFolder()), onOpenFolder: (p) => this.fromPanel(this.openFolder(p)), onFile: (p) => this.fromPanel(this.openFile(p)), onChangedFile: (id) => this.revealTool(id), onSession: (id) => (this.busy ? this.notice(SWITCH_WHILE_BUSY, "error") : void this.loadSession(id)), onDeleteSession: (id) => void this.deleteSession(id) },
      info?.weather ?? true,
    );
    const hud = theme.layout.hud;
    this.hud = new KiroHud(this.state, hud?.items ?? DEFAULT_HUD_ITEMS, (cmd) => this.toggleHudPanel(cmd));
    this.menu = new SlashMenu(
      () => this.menuEntries(),
      (entry) => {
        this.input.value = `/${entry.name} `;
        this.input.dispatchEvent(new Event("input"));
        this.menu.close();
        this.input.focus();
      },
    );
  }

  private makeClient() {
    return new AcpClient({
      onNotification: (method, params) => this.onNotification(method, params),
      onRequest: (method, params) => this.onRequest(method, params),
      onExit: (code, stderr) => {
        if (this.quitting) return;
        // kiro-cli explains a failed start on stderr (not signed in, a bad flag); show its last lines.
        const why = stderr.trim().split(/\r?\n/).slice(-3).join("\n");
        this.events.onQuit?.(`Kiro CLI exited with code ${code}${why ? `:\n${why}` : ""}`);
      },
    });
  }

  async open() {
    this.input.rows = 1;
    this.input.placeholder = IDLE_PLACEHOLDER;
    this.input.spellcheck = false;
    this.inputRow.append(this.menu.el, el("span", "kiro-prompt", ">"), this.input);
    // The info panel runs the full height of the pane. Beside it, the log and the activity
    // panel share the top, and the HUD and prompt run along the bottom.
    this.body.append(this.log);
    if (this.activity.position === "left") this.body.prepend(this.activity.el);
    else if (this.activity.position === "right") this.body.append(this.activity.el);
    this.loadingBar.hidden = true;
    this.main.append(this.body, this.inputRow, this.loadingBar);
    this.root.append(this.main);
    if (this.info.position === "left") this.root.prepend(this.info.el);
    else if (this.info.position === "right") this.root.append(this.info.el);
    this.mountHud();
    this.host.append(this.root);
    this.trackPromptHeight();
    this.wireInput();
    this.resetLog();
    await this.connect();
  }

  /**
   * Height of the prompt area (HUD + input) as `--prompt-h`, so the info panel's bottom section
   * can start on the same line as the HUD's top divider. Only side panels read it, so setting it
   * can't resize the HUD or input and loop.
   */
  private trackPromptHeight() {
    const measure = () => {
      const top = this.hud.el.parentElement === this.main && !this.hud.el.hidden && this.hud.el.nextElementSibling === this.inputRow ? this.hud.el : this.inputRow;
      const h = this.main.getBoundingClientRect().bottom - top.getBoundingClientRect().top;
      this.root.style.setProperty("--prompt-h", `${Math.round(h)}px`);
    };
    this.promptObserver = new ResizeObserver(measure);
    this.promptObserver.observe(this.inputRow);
    this.promptObserver.observe(this.hud.el);
  }

  /** The HUD lives in a slot picked by the theme, so it can move without touching the pane. */
  private mountHud() {
    const position = this.theme.layout.hud?.position ?? "above-input";
    if (position === "hidden") return;
    if (position === "top") this.main.prepend(this.hud.el);
    else if (position === "below-input") this.main.append(this.hud.el);
    else this.main.insertBefore(this.hud.el, this.inputRow);
    this.hud.el.dataset.position = position;
  }

  /** Trim a long session to the limits above. Runs after each turn and after a resume's replay. */
  private prune() {
    // The banner and Kiro header (the first two children) stay; then one note that output was trimmed.
    const keep = 2;
    if (this.log.childElementCount > keep + MAX_LOG_BLOCKS) {
      let note = this.log.children[keep] as HTMLElement | undefined;
      if (!note?.classList.contains("log-trimmed")) {
        note = el("div", "notice info log-trimmed", "Earlier messages were trimmed to keep keerow-terminal fast.");
        this.log.insertBefore(note, this.log.children[keep] ?? null);
      }
      while (this.log.childElementCount > keep + 1 + MAX_LOG_BLOCKS) this.log.children[keep + 1].remove();
    }
    this.activity.prune(MAX_ACTIVITY_ENTRIES);
    // Tool calls whose rows are gone (from the activity panel, or the log when it's hidden) take their details with them.
    for (const [id, row] of this.tools) {
      if (row.isConnected) continue;
      this.tools.delete(id);
      this.toolInfo.delete(id);
    }
    if (this.responses.length > MAX_RESPONSES) this.responses.splice(0, this.responses.length - MAX_RESPONSES);
  }

  private resetLog() {
    // Cards are about to leave the screen: answer them, so Kiro isn't left waiting on a reply.
    this.cancelCards(this.openPermissions);
    this.cancelCards(this.openChoices);
    // The banner is built once and moved back in; only the Kiro header depends on the engine.
    this.banner ??= buildBanner(this.theme);
    this.log.replaceChildren(this.banner.el, buildKiroHeader(this.engine));
    this.agentMsg = this.userMsg = this.thought = null;
    this.hintedTools.clear();
    this.hintReads.clear();
    this.hintDismissed.clear(); // a new conversation can offer the same project again
    this.hintPending = null;
    this.activity.reset();
    this.working = null; // the reset cleared it
    this.tools.clear();
    this.toolInfo.clear();
    this.recordedChanges.clear();
  }

  focus() {
    this.input.focus();
  }

  /** Answer every open card in `set` as cancelled. A permission card replies "cancelled" to Kiro. */
  private cancelCards(set: Set<() => void>) {
    for (const cancel of [...set]) cancel(); // each removes itself as it's answered
  }

  private status(text?: string) {
    this.events.onStatus?.(text ?? "Kiro CLI", this.client.running);
  }

  private async connect() {
    this.status("Starting Kiro CLI");
    const client = this.client;
    this.loadingBar.hidden = false;
    try {
      const { cwd } = await client.start(this.engine === "v2" ? "v2" : undefined, this.cwd || undefined);
      this.cwd = cwd;
      this.state.cwd = cwd;
      await client.request("initialize", {
        protocolVersion: 1,
        // keerow-terminal doesn't serve files or terminals to the agent; Kiro uses its own tools.
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "keerow-terminal", version: await getVersion().catch(() => "unknown") }, // never a reason not to connect
      });
      await this.startSession();
    } catch (e) {
      // This client was stopped meanwhile (pane closed, Kiro restarted or engine switched): whoever
      // stopped it has taken over, so there's nothing to report here.
      if (e instanceof ClientStopped || client !== this.client || this.quitting) return;
      this.notice(e instanceof Error ? e.message : String(e), "error");
      this.status("Kiro CLI unavailable");
    } finally {
      // A newer connect (restart, engine switch) owns the bar now.
      if (client === this.client) this.loadingBar.hidden = true;
    }
  }

  private async startSession() {
    // Leave the old session first, so its late updates can't land in the fresh log while the new
    // session's early ones (command list, MCP status) are still accepted.
    this.retireSession();
    this.starting = true;
    let session: any;
    try {
      session = await this.client.request<any>("session/new", { cwd: this.cwd, mcpServers: [] });
    } finally {
      this.starting = false;
    }
    this.sessionId = session.sessionId;
    this.state.setConfigOptions(session.configOptions);
    this.state.setPresetStores(session._meta?.kiro?.presetStores);
    this.status();
    this.refreshUsage();
    void this.refreshSessions();
  }

  /** The saved conversations in Kiro's working folder, for the info panel. A failure just leaves the old list. */
  private async refreshSessions() {
    if (!SHOW_SESSION_LIST) return;
    const client = this.client;
    const cwd = this.cwd;
    try {
      const res = await client.request<{ sessions?: any[] }>("session/list", { cwd });
      if (client !== this.client || cwd !== this.cwd) return; // the folder or engine changed meanwhile
      this.state.sessions = (res?.sessions ?? []).slice(0, 50).map((s) => ({ id: String(s.sessionId), title: String(s.title ?? ""), updatedAt: String(s.updatedAt ?? "") }));
    } catch {
      return;
    }
    this.state.currentSessionId = this.sessionId ?? "";
    this.state.changed();
  }

  /** Delete a saved conversation (never the one this pane is in) and redraw the list. */
  private async deleteSession(sessionId: string) {
    if (sessionId === this.sessionId) return;
    try {
      await this.client.request("session/delete", { sessionId, cwd: this.cwd });
    } catch (e) {
      this.notice(e instanceof AcpError ? e.rpc.message : e instanceof Error ? e.message : String(e), "error");
    }
    void this.refreshSessions();
  }

  /**
   * Plan credits used and the limit. The v3 engine answers `_kiro/account/getUsage`; the v2 engine
   * only has the generic command route Kiro CLI's /usage uses. Both return the same `data`.
   */
  private async refreshUsage() {
    if (!this.sessionId) return;
    const sessionId = this.sessionId;
    try {
      const res = await this.client
        .request<any>("_kiro/account/getUsage", { sessionId })
        .catch(() => this.client.request<any>("_kiro.dev/commands/execute", { sessionId, command: { command: "usage", args: {} } }));
      const b = (res?.data?.usageBreakdowns ?? []).find((x: any) => x?.hasLimit && x.limit > 0);
      this.activity.setUsage(b ? { used: Math.max(0, b.used), limit: b.limit } : null, res?.message);
    } catch (e) {
      // Older kiro-cli or signed out: the row says so, and the tooltip carries Kiro's reason.
      this.activity.setUsage(null, e instanceof AcpError ? e.rpc.message : String(e));
    }
  }

  // ── Input ─────────────────────────────

  private wireInput() {
    this.editor = new PromptEditor(this.input, () => this.menu.close());
    const grow = () => {
      this.input.style.height = "auto";
      this.input.style.height = `${this.input.scrollHeight}px`;
    };
    this.input.addEventListener("input", () => {
      grow();
      this.menu.update(this.input.value);
    });
    // Re-fit when the input gets wider or narrower: its text (or placeholder) wraps differently.
    // Only a width change triggers it, and grow() only sets the height, so it can't loop.
    let width = 0;
    this.inputObserver = new ResizeObserver(([entry]) => {
      const w = Math.round(entry.contentRect.width);
      if (w === width) return;
      width = w;
      grow();
    });
    this.inputObserver.observe(this.input);
    this.input.addEventListener("blur", () => this.menu.close());
    this.input.addEventListener("focus", () => this.events.onFocus?.());
    this.root.addEventListener("mousedown", () => this.events.onFocus?.());
    this.input.addEventListener("keydown", (e) => {
      if (this.menu.handleKey(e) || this.editor.handleKey(e)) {
        e.preventDefault();
        return;
      }
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        // (Enter while an IME is composing confirms the character instead of sending.)
        e.preventDefault();
        const text = this.input.value;
        if (!text.trim() || (this.busy && !isQuit(text))) return;
        this.editor.remember(text);
        this.input.value = "";
        grow();
        this.submit(text);
      } else if (e.key === "Escape" && (this.busy || this.openChoices.size)) {
        e.preventDefault();
        if (this.openChoices.size) this.cancelCards(this.openChoices);
        else this.cancel();
      } else if (e.ctrlKey && e.key.toLowerCase() === "c" && this.busy && !window.getSelection()?.toString()) {
        e.preventDefault();
        this.cancel();
      } else if (e.ctrlKey && e.key.toLowerCase() === "d" && !this.input.value) {
        e.preventDefault();
        if (!this.busy) this.quit();
      }
    });
    // Clicking empty space in the log focuses the input, but don't steal a text selection.
    this.log.addEventListener("mouseup", () => {
      if (!window.getSelection()?.toString()) this.input.focus();
    });
    // Remember whether the user is at the bottom *before* new output lands. Measuring after a tall
    // block (a card, a long reply) has been added always looks "far from the bottom".
    this.log.addEventListener("scroll", () => {
      this.stickToEnd = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 80;
    });
    // The log shrinks when the prompt box grows; keep the end in view if we were following it.
    new ResizeObserver(() => {
      if (this.stickToEnd) this.log.scrollTop = this.log.scrollHeight;
    }).observe(this.log);
  }

  private submit(text: string) {
    this.releaseHudPanel(); // typing something new keeps any open panel as part of the history
    const cmd = text.trim();
    if (QUIT_WORDS.has(cmd.toLowerCase())) return this.quit();
    if (cmd === "kiro-cli --v2" || cmd === "kiro-cli --v3") return this.switchEngine(cmd.endsWith("v2") ? "v2" : "v3");
    // Only a "/" as the very first character is a command, so " /some/path" goes to Kiro as text.
    if (text.startsWith("/")) return this.runSlash(cmd);
    this.prompt(text);
  }

  // ── HUD panels ────────────────────────

  /**
   * A HUD click runs its command and remembers every block that command adds to the log.
   * Clicking the same item again removes those blocks; clicking another item swaps them.
   */
  private toggleHudPanel(command: string) {
    const open = this.hudPanel;
    if (open) {
      this.closeHudPanel();
      if (open.command === command) return;
    }
    // Only blocks the command itself writes belong to the panel. Watching the whole log would also
    // catch Kiro's reply streaming in meanwhile, and the second click would delete it.
    const nodes: Node[] = [];
    this.hudPanel = { command, nodes };
    this.runSlash(command, (n) => nodes.push(n));
  }

  private closeHudPanel() {
    const panel = this.hudPanel;
    if (!panel) return;
    this.hudPanel = null;
    this.cancelCards(this.openChoices); // an open picker counts as part of the panel
    for (const n of panel.nodes) n.parentNode?.removeChild(n);
  }

  /** Stop tracking the open panel without removing it. */
  private releaseHudPanel() {
    this.hudPanel = null;
  }

  /**
   * Run `f`, which appends to the log synchronously, and hand each block it added to `sink`.
   * Synchronous code can't interleave with Kiro's updates, so these are only `f`'s own blocks.
   */
  private capture<R>(sink: ((n: Node) => void) | undefined, f: () => R): R {
    if (!sink) return f();
    const last = this.log.lastChild;
    const result = f();
    for (let n = last ? last.nextSibling : this.log.firstChild; n; n = n.nextSibling) sink(n);
    return result;
  }

  // ── Slash commands ────────────────────

  private menuEntries(): MenuEntry[] {
    const builtin: MenuEntry[] = BUILTIN_COMMANDS.map((c) => ({
      name: c.name,
      args: c.args,
      description: c.description,
      source: "builtin",
      available: !!c.run,
    }));
    const names = new Set(builtin.map((b) => b.name));
    const kiro: MenuEntry[] = this.agentCommands
      .filter((c) => !names.has(c.name))
      .map((c) => ({ name: c.name, args: c.hint ? `[${c.hint}]` : undefined, description: c.description, source: "kiro", available: true }));
    // Kiro's commands that override a built-in placeholder (e.g. a "review" prompt) become available.
    for (const b of builtin) if (!b.available && this.agentCommands.some((c) => c.name === b.name)) b.available = true;
    return [...builtin, ...kiro];
  }

  /** `sink`, when given, receives every log block the command writes (see toggleHudPanel). */
  private async runSlash(text: string, sink?: (n: Node) => void) {
    const [, name = "", args = ""] = text.trim().match(/^\/(\S*)\s*([\s\S]*)$/) ?? [];
    const advertised = this.agentCommands.some((c) => c.name === name);
    const builtin = findBuiltin(name);
    if (builtin?.run) {
      this.capture(sink, () => this.log.append(el("div", "msg user cmd", text.trim())));
      this.scrollToEnd(true);
      try {
        await builtin.run(this.commandContext(sink), args);
      } catch (e) {
        this.capture(sink, () => this.notice(e instanceof AcpError ? e.rpc.message : String(e), "error"));
      }
      return;
    }
    // Commands Kiro advertises (custom agents, steering, prompts) are sent as prompt text, as ACP expects.
    if (advertised) return this.prompt(text.trim());
    if (builtin) return this.notice(UNAVAILABLE_MESSAGE(builtin.name));
    this.notice(`Unknown command /${name}. Type / to see the commands, or start with a space to send it to Kiro as text.`, "error");
  }

  private commandContext(sink?: (n: Node) => void): CommandContext {
    const pane = this;
    return {
      state: this.state,
      // Getters, not copies: a command that starts a new session or changes folder, then
      // carries on, must see the new values.
      get sessionId() {
        return pane.sessionId;
      },
      get cwd() {
        return pane.cwd;
      },
      info: (t) => this.capture(sink, () => this.notice(t)),
      error: (t) => this.capture(sink, () => this.notice(t, "error")),
      table: (title, rows) => this.capture(sink, () => this.table(title, rows)),
      choose: (title, choices) => this.capture(sink, () => this.choose(title, choices)),
      setConfig: (id, value) => this.setConfig(id, value),
      request: (method, params) => this.client.request(method, params),
      prompt: (t) => this.prompt(t),
      // Switching conversation mid-turn would mix the old turn's ending into the new log, so wait (as changeFolder does).
      newSession: async (p) => (this.busy ? this.notice(SWITCH_WHILE_BUSY, "error") : this.newSession(p)),
      loadSession: async (id) => (this.busy ? this.notice(SWITCH_WHILE_BUSY, "error") : this.loadSession(id)),
      setTitle: (t) => {
        this.events.onTitle?.(t);
        void this.refreshSessions(); // a rename shows in the list
      },
      changeFolder: (p) => this.changeFolder(p),
      lastResponses: (n) => this.responses.slice(-n).reverse(),
      clearHistory: () => this.editor.clearHistory(),
      copy: (t) => writeClipboard(t),
      quit: () => this.quit(),
      commands: () => this.menuEntries().map((m) => ({ name: m.name, description: m.description, available: m.available })),
    };
  }

  private async setConfig(configId: string, value: string) {
    const res = await this.client.request<any>("session/set_config_option", { sessionId: this.sessionId, configId, value });
    if (res?.configOptions) this.state.setConfigOptions(res.configOptions);
  }

  /** Info-panel clicks aren't awaited by anyone, so show their errors here instead of losing them. */
  private fromPanel(work: Promise<unknown>) {
    work.catch((e) => this.notice(e instanceof AcpError ? e.rpc.message : e instanceof Error ? e.message : String(e), "error"));
  }

  /**
   * Kiro is working somewhere the folder panel isn't showing: remember it, and once it's clearly
   * the project in use (one file change, or two reads) offer to show it when Kiro is idle.
   */
  private noteProjectHint(id: string) {
    const info = this.toolInfo.get(id);
    if (!info || this.replaying || this.hintedTools.has(id)) return;
    const paths = outsidePaths(info, this.cwd).filter((p) => !this.state.panelFolder || !isInside(p, this.state.panelFolder));
    if (!paths.length) return;
    this.hintedTools.add(id);
    const write = isWrite(info);
    void (async () => {
      const root: string | null = await invoke<string | null>("find_project_root", { path: paths[0] }).catch(() => null);
      if (!root || this.quitting) return;
      const key = pathKey(root);
      if (this.hintDismissed.has(key) || key === pathKey(this.state.panelFolder)) return;
      const seen = this.hintReads.get(key) ?? { root, reads: 0 };
      if (!write) seen.reads++;
      this.hintReads.set(key, seen);
      if (write || seen.reads >= READS_NEEDED) {
        this.hintPending = root;
        if (!this.busy) void this.offerProject();
      }
    })();
  }

  private offering = false;

  /** The "show this project?" card. It only changes the folder panel; it waits for Kiro to be idle so it doesn't land mid-reply. */
  private async offerProject() {
    const root = this.hintPending;
    if (!root || this.offering || this.busy || this.replaying || this.quitting) return;
    this.hintPending = null;
    const key = pathKey(root);
    if (this.hintDismissed.has(key) || key === pathKey(this.state.panelFolder)) return;
    this.hintDismissed.add(key);
    this.offering = true;
    try {
      const go = await this.choose(`Kiro is working in ${root}. Show it in the folder panel?`, [
        { label: "Show it", detail: root, value: true },
        { label: "Not now", value: false },
      ], true);
      if (go) await this.showFolder(root);
    } catch (e) {
      this.notice(e instanceof AcpError ? e.rpc.message : e instanceof Error ? e.message : String(e), "error");
    } finally {
      this.offering = false;
    }
  }
  /**
   * Show a folder in the info panel. The panel is only a viewer: this never moves Kiro or touches
   * the conversation (that's /cd, or asking Kiro). A relative path is taken from the folder shown.
   */
  private async showFolder(path: string) {
    let dir: string;
    try {
      dir = await invoke<string>("resolve_dir", { base: this.state.panelFolder || this.cwd, path });
    } catch (e) {
      return this.notice(String(e), "error");
    }
    this.state.panelFolder = dir;
    this.state.changed();
  }

  /** A file clicked in the folder panel: its default app opens it. Programs and scripts are only shown in Explorer. */
  private async openFile(path: string) {
    const how = await invoke<"opened" | "revealed">("open_file", { path });
    const name = path.split(/[\\/]/).pop() ?? path;
    if (how === "revealed") this.notice(`${name} isn't a type that opens from here (it could be a program), so it's shown in Explorer instead.`);
  }

  /** A folder Ctrl+clicked in the folder panel: it opens in File Explorer. The panel and the chat stay as they are. */
  private async openFolder(path: string) {
    await invoke("open_folder", { path });
  }

  private async browseFolder() {
    const picked = await openDialog({ directory: true, multiple: false, defaultPath: this.state.panelFolder || this.cwd, title: "Show a folder" });
    if (typeof picked === "string") await this.showFolder(picked);
  }

  /**
   * Kiro sessions belong to a folder, so moving means a new conversation there.
   * The backend checks the folder exists; a relative path is taken from the current folder.
   */
  private async changeFolder(path: string | null) {
    if (this.busy) return this.notice("Wait for Kiro to finish (or press Esc) before changing folder.", "error");
    let target = path;
    if (!target) {
      const picked = await openDialog({ directory: true, multiple: false, defaultPath: this.cwd, title: "Choose a folder for Kiro" });
      if (typeof picked !== "string") return;
      target = picked;
    }
    let dir: string;
    try {
      dir = await invoke<string>("resolve_dir", { base: this.cwd, path: target });
    } catch (e) {
      return this.notice(String(e), "error");
    }
    if (pathKey(dir) === pathKey(this.cwd)) return this.notice(`Already working in ${dir}.`);
    const previous = this.cwd;
    const shownBefore = this.state.panelFolder;
    this.cwd = dir;
    this.state.cwd = dir;
    this.state.panelFolder = dir;
    try {
      await this.newSession();
    } catch (e) {
      // Kiro couldn't start a conversation there. Go back to the old folder with a fresh
      // conversation, so the pane isn't left with no session and a folder it can't use.
      this.notice(`Couldn't start a conversation in ${dir}: ${e instanceof AcpError ? e.rpc.message : e instanceof Error ? e.message : String(e)}`, "error");
      this.cwd = previous;
      this.state.cwd = previous;
      this.state.panelFolder = shownBefore;
      this.state.changed();
      try {
        await this.startSession();
        this.notice(`Still working in ${previous}, in a new conversation.`);
      } catch (e2) {
        this.notice(`Couldn't start a conversation in ${previous} either: ${e2 instanceof Error ? e2.message : String(e2)}`, "error");
      }
      return;
    }
    this.notice(`Working in ${dir}.`);
  }

  private async newSession(initialPrompt?: string) {
    this.endStreams();
    this.resetLog();
    this.responses = [];
    this.state.reset();
    await this.startSession();
    this.notice("Started a new conversation.");
    if (initialPrompt) this.prompt(initialPrompt);
  }

  /** Resume a saved session. Kiro replays its history as session/update messages, which render as usual. */
  private async loadSession(sessionId: string) {
    this.endStreams();
    this.resetLog();
    this.responses = [];
    const savedState = this.state.snapshot();
    this.state.reset();
    const previous = this.sessionId;
    this.retireSession();
    this.sessionId = sessionId; // set first so the replayed updates are accepted
    this.replaying = true;
    this.setBusy(true);
    try {
      const res = await this.client.request<any>("session/load", { sessionId, cwd: this.cwd, mcpServers: [] });
      if (res?.configOptions) this.state.setConfigOptions(res.configOptions);
      this.state.setPresetStores(res?._meta?.kiro?.presetStores);
      this.endStreams();
      this.notice("Resumed session.");
    } catch (e) {
      // The load failed, so the session we were in is still the live one: keep using it rather than
      // a session id that doesn't exist.
      this.endStreams();
      this.sessionId = previous;
      this.state.restore(savedState); // the previous session is still live, so its model, policy and tools still apply
      if (previous) this.retired.delete(previous);
      this.notice(e instanceof AcpError ? e.rpc.message : String(e), "error");
      if (previous) this.notice("Your previous conversation is still active, but its messages were cleared from this view.");
    } finally {
      this.prune(); // a long session's replay can be bigger than the limits
      this.replaying = false;
      this.refreshUsage();
      void this.refreshSessions();
      this.setBusy(false);
      this.status();
    }
  }

  /** The agent is gone and there's no shell to fall back to: say why, and leave the pane open to read it. */
  showFailure(text: string) {
    this.notice(text, "error");
    this.setBusy(false);
  }

  private quit() {
    this.quitting = true;
    this.events.onQuit?.(null);
  }

  private async switchEngine(engine: "v2" | "v3") {
    // A stopped client ignores its process's exit, so the old engine dying can't drop this pane to a shell.
    this.client.stop();
    this.engine = engine;
    // The stopped client never settles its pending requests, so a session/load or session/new in
    // flight never reaches its finally: clear its flags here, and leave the old session for good.
    this.replaying = false;
    this.starting = false;
    this.retireSession();
    this.setBusy(false);
    this.state.reset();
    this.agentCommands = [];
    this.client = this.makeClient();
    this.resetLog();
    await this.connect();
  }

  // ── Turns ─────────────────────────────

  private async prompt(text: string) {
    if (!this.sessionId) {
      this.notice("Kiro CLI isn't connected.", "error");
      return;
    }
    this.log.append(el("div", "msg user", text));
    this.endStreams();
    this.turnText = "";
    this.setBusy(true);
    this.showWorking();
    this.scrollToEnd(true);
    try {
      const res = await this.client.request<{ stopReason: string }>("session/prompt", {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text }],
      });
      if (res.stopReason === "cancelled") this.notice("Cancelled.");
      else if (res.stopReason === "refusal") this.notice("Kiro declined to continue.", "error");
      else if (res.stopReason === "max_tokens") this.notice("Stopped: reached the response length limit.");
    } catch (e) {
      if (!this.quitting) this.notice(e instanceof AcpError ? e.rpc.message : String(e), "error");
    } finally {
      if (this.turnText.trim()) this.responses.push(this.turnText);
      this.prune();
      this.endStreams();
      this.setBusy(false);
    }
  }

  /**
   * Esc or Ctrl+C during a turn. If Kiro hasn't stopped CANCEL_GRACE_MS later (a hung engine never
   * answers the cancel), the pane says so, and the next Esc restarts Kiro CLI instead of waiting.
   */
  private cancel() {
    if (this.unresponsive) return void this.restartAgent();
    if (!this.sessionId) return;
    this.cancelCards(this.openPermissions);
    this.client.notify("session/cancel", { sessionId: this.sessionId });
    window.clearTimeout(this.cancelTimer);
    this.cancelTimer = window.setTimeout(() => {
      if (!this.busy) return;
      this.unresponsive = true;
      this.notice("Kiro CLI isn't responding. Press Esc again to restart it, or type /quit to drop to a shell.", "error");
    }, CANCEL_GRACE_MS);
  }

  /** Stop the stuck kiro-cli (its engine and MCP servers go with it) and start a fresh one here. */
  private async restartAgent() {
    // Remembered so the conversation that got stuck can be loaded back afterwards.
    const stuck = this.sessionId;
    this.unresponsive = false;
    window.clearTimeout(this.cancelTimer);
    this.cancelCards(this.openPermissions);
    this.cancelCards(this.openChoices);
    this.endStreams();
    // A stopped client drops its pending requests without settling them, so the stuck turn's
    // prompt() never reaches its finally: clear the busy state here instead.
    this.client.stop();
    this.client = this.makeClient();
    this.setBusy(false);
    // Same for a session/load or session/new in flight. The old session id belongs to the stopped
    // process: until connect() makes a new one, a prompt must not be sent to the new process with it.
    this.replaying = false;
    this.starting = false;
    this.retireSession();
    this.state.reset();
    this.agentCommands = [];
    this.notice("Restarted Kiro CLI. This is a new conversation; the old one stays on screen above.");
    await this.connect();
    if (stuck && this.sessionId) this.offerResume(stuck);
  }

  /** A notice with a button that loads the conversation that was running when Kiro was restarted. */
  private offerResume(sessionId: string) {
    const row = el("div", "notice", "To pick the stuck conversation up again: ");
    const resume = el("button", "notice-action", "Resume it");
    resume.title = "Load that conversation back from Kiro's saved sessions. Anything Kiro didn't save before it got stuck is missing.";
    resume.addEventListener("mousedown", (e) => e.preventDefault()); // keep the focus in the prompt
    resume.addEventListener("click", () => {
      if (this.busy) return this.notice(SWITCH_WHILE_BUSY, "error");
      resume.disabled = true;
      void this.loadSession(sessionId); // reports its own errors, and stays in the new conversation if it fails
    });
    row.append(resume);
    this.log.append(row);
    this.scrollToEnd(true);
  }

  private activityState: KiroActivity = "idle";

  /** Tell the owner when Kiro starts or stops working, or starts or stops waiting on an approval card. */
  private reportActivity() {
    const state: KiroActivity = this.openPermissions.size ? "waiting" : this.busy ? "busy" : "idle";
    if (state === this.activityState) return;
    this.activityState = state;
    this.events.onActivity?.(state);
  }

  private setBusy(busy: boolean) {
    this.busy = busy;
    if (!busy) {
      window.clearTimeout(this.cancelTimer);
      this.unresponsive = false;
    }
    this.root.classList.toggle("busy", busy);
    if (!busy && this.hintPending) window.setTimeout(() => void this.offerProject(), 0);
    this.input.placeholder = busy ? "Working…  ·  Esc to cancel" : IDLE_PLACEHOLDER;
    this.reportActivity();
  }

  private endStreams() {
    this.hideWorking();
    this.endThought();
    this.closeAgentMsg();
    this.userMsg = null;
  }

  // ── Agent → app ───────────────────────

  private retireSession() {
    if (this.sessionId) {
      // Leaving mid-turn: tell Kiro to stop that turn, so it doesn't carry on (or ask for approvals) unseen.
      if (this.busy && this.client.running) this.client.notify("session/cancel", { sessionId: this.sessionId });
      this.retired.add(this.sessionId);
    }
    this.sessionId = null;
  }

  /** Whether a notification's session is the current one (or the one being created). Ids are strings. */
  private isCurrent(sid: unknown): boolean {
    if (typeof sid !== "string") return false;
    if (sid === this.sessionId) return true;
    return this.sessionId === null && this.starting && !this.retired.has(sid);
  }

  private onNotification(method: string, params: any) {
    // _kiro/* updates may carry a sessionId; when they do, they must be the current session's.
    if (method.startsWith("_kiro/") && params?.sessionId !== undefined && !this.isCurrent(params.sessionId)) return;
    if (method === "_kiro/tools/didChange") {
      this.state.tools = (params?.tags ?? []).map((t: any) => ({ tag: t.tag, description: t.description ?? "", source: t.source ?? "" }));
      return this.state.changed();
    }
    if (method === "_kiro/mcp/status") {
      this.state.mcpServers = (params?.servers ?? []).map((s: any) => ({ name: s.name, status: s.status, toolCount: s.tools?.length ?? 0 }));
      return this.state.changed();
    }
    if (method === "_kiro/progressive_context/items_changed") {
      if (params?.status !== "success") return;
      this.state.skills = (params.items ?? [])
        .filter((i: any) => i?.type === "skill")
        .map((i: any) => ({ name: i.name, description: i.description ?? "", scope: i.scope ?? "" }));
      return this.state.changed();
    }
    if (method !== "session/update" || !this.isCurrent(params?.sessionId)) return;
    const u = params.update;
    switch (u?.sessionUpdate) {
      case "agent_message_chunk":
        return this.appendAgentText(u.content);
      case "user_message_chunk":
        return this.appendUserText(u.content); // replayed history when resuming a session
      case "agent_thought_chunk":
        return this.appendThought(u.content);
      case "tool_call":
        return this.toolCall(u);
      case "tool_call_update":
        return this.toolUpdate(u);
      case "config_option_update":
        return this.state.setConfigOptions(u.configOptions);
      case "available_commands_update":
        this.agentCommands = (u.availableCommands ?? []).map((c: any) => ({ name: c.name, description: c.description ?? "", hint: c.input?.hint }));
        return;
      case "session_info_update":
        return this.sessionInfo(u);
    }
  }

  private appendUserText(content: any) {
    if (content?.type !== "text") return;
    if (!this.userMsg) {
      this.endStreams();
      const e = el("div", "msg user");
      this.log.append(e);
      this.userMsg = { el: e, text: "" };
    }
    this.userMsg.text += content.text;
    this.userMsg.el.textContent = this.userMsg.text;
    this.scrollToEnd();
  }

  private appendAgentText(content: any) {
    if (content?.type !== "text") return;
    this.hideWorking();
    this.userMsg = null;
    if (this.thought) this.endThought();
    if (!this.agentMsg) {
      const e = el("div", "msg agent md");
      const tail = el("div", "md-block");
      e.append(tail);
      this.log.append(e);
      this.agentMsg = { el: e, text: "", shown: 0, settled: 0, tail };
    }
    this.agentMsg.text += content.text;
    this.turnText += content.text;
    this.queueRender();
  }

  /** Reasoning goes to the activity panel as a collapsed "Thinking >" entry. */
  private appendThought(content: any) {
    if (content?.type !== "text") return;
    this.hideWorking(); // the real reasoning takes its place
    this.userMsg = null;
    if (!this.thought) {
      const { entry, body } = activityEntry("thought", "Thinking");
      entry.classList.add("live");
      body.classList.add("thought-body");
      this.activity.add(entry);
      this.thought = { el: entry, body, text: "" };
    }
    this.thought.text += content.text;
    this.thought.body.textContent = this.thought.text;
    if (this.thought.el.open) this.activity.follow();
  }

  /**
   * Stopgap while Kiro sends no reasoning for new `auto` sessions (see KNOWN-ISSUES-UPSTREAM.md):
   * a live `Thinking…` entry while Kiro works and nothing else is showing yet. Real reasoning,
   * reply text or a tool call replaces it, and it goes when the turn ends.
   */
  private working: HTMLElement | null = null;
  private showWorking() {
    if (this.working || !this.busy || this.replaying || this.thought) return;
    const { entry, body } = activityEntry("thought working", "Thinking…");
    entry.classList.add("live");
    body.classList.add("thought-body");
    body.textContent = "Kiro is working. The model isn't sharing its reasoning for this step.";
    this.activity.add(entry);
    this.working = entry;
  }

  private hideWorking() {
    this.working?.remove();
    this.working = null;
  }

  private endThought() {
    this.thought?.el.classList.remove("live");
    this.thought = null;
  }

  /** Re-render the streaming message at most once per frame. */
  private queueRender() {
    if (this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      this.renderAgentMsg();
      this.scrollToEnd();
    });
  }

  /**
   * Draw new text. Blocks that are complete move out of the tail and are never rendered again,
   * so a long reply costs work in proportion to the new text, and a selection in an earlier
   * block survives. While the user has a selection inside the tail, it isn't redrawn until the
   * reply ends (`force`), so selecting streaming text doesn't get wiped every frame.
   */
  private renderAgentMsg(force = false) {
    const msg = this.agentMsg;
    if (!msg || msg.shown === msg.text.length) return;
    // While the tail is selected nothing is drawn, not even the settled blocks: they'd be shown
    // twice, once moved out and once still in the tail that isn't redrawn.
    const sel = window.getSelection();
    const selectingTail = !!sel && !sel.isCollapsed && (msg.tail.contains(sel.anchorNode) || msg.tail.contains(sel.focusNode));
    if (selectingTail && !force) {
      this.queueRenderOnSelectionEnd();
      return;
    }
    const boundary = settledBoundary(msg.text, msg.settled);
    if (boundary > msg.settled) {
      const done = el("div", "md-block");
      done.innerHTML = renderMarkdown(msg.text.slice(msg.settled, boundary));
      msg.el.insertBefore(done, msg.tail);
      msg.settled = boundary;
    }
    msg.tail.innerHTML = renderMarkdown(msg.text.slice(msg.settled));
    msg.shown = msg.text.length;
  }

  private selectionWait = false;
  private selectionCheck: (() => void) | null = null;
  /** Retry a deferred tail render once the selection is gone. */
  private queueRenderOnSelectionEnd() {
    if (this.selectionWait) return;
    this.selectionWait = true;
    const check = () => {
      const sel = window.getSelection();
      const tail = this.agentMsg?.tail;
      if (!tail || !sel || sel.isCollapsed || !(tail.contains(sel.anchorNode) || tail.contains(sel.focusNode))) {
        document.removeEventListener("selectionchange", check);
        this.selectionCheck = null;
        this.selectionWait = false;
        this.queueRender();
      }
    };
    this.selectionCheck = check;
    document.addEventListener("selectionchange", check);
  }

  /**
   * End the current reply block. Text that arrived since the last frame is drawn now:
   * the queued frame only renders whichever block is current when it fires.
   */
  private closeAgentMsg() {
    this.renderAgentMsg(true);
    this.agentMsg = null;
  }

  private toolCall(u: any) {
    // The same id again (Kiro re-announcing a call) updates its row instead of adding a second one.
    if (this.tools.get(u.toolCallId)?.isConnected) {
      this.toolUpdate(u);
      return;
    }
    this.hideWorking();
    this.closeAgentMsg(); // text after a tool call starts a new message block
    this.userMsg = null;
    this.endThought();
    this.toolInfo.set(u.toolCallId, mergeToolInfo(this.toolInfo.get(u.toolCallId), u));
    this.noteProjectHint(u.toolCallId);
    const status: string = u.status ?? "pending";
    // "Tool name >" in the activity panel. The body (input, change, output) is built when opened.
    const { entry: row, head, body } = activityEntry("tool", u.title ?? "Tool call");
    row.dataset.status = status;
    head.prepend(el("span", "tool-status", TOOL_STATUS[status] ?? "○"));
    row.addEventListener("toggle", () => {
      if (row.open) this.renderToolBody(u.toolCallId);
      else body.replaceChildren();
    });
    this.tools.set(u.toolCallId, row);
    this.activity.add(row);
    if (status === "completed") this.recordFileChange(u.toolCallId); // e.g. replayed when resuming
  }

  /** A finished tool call that changed a file goes into the info panel's changed-files list. */
  private recordFileChange(id: string) {
    const info = this.toolInfo.get(id);
    if (!info || this.recordedChanges.has(id)) return;
    const change = fileChange(info);
    if (!change) return;
    this.recordedChanges.add(id);
    this.state.addFileChange(change, id);
  }

  /** Open a tool call's entry in the activity panel and bring it into view. */
  private revealTool(id: string) {
    const row = this.tools.get(id);
    if (!row) return;
    row.open = true;
    row.scrollIntoView({ block: "nearest" });
    row.classList.add("flash");
    window.setTimeout(() => row.classList.remove("flash"), 900);
  }

  private renderToolBody(id: string) {
    const row = this.tools.get(id);
    const info = this.toolInfo.get(id);
    if (row?.open && info) row.querySelector(".act-body")!.replaceChildren(renderToolCall(info));
  }

  private toolUpdate(u: any) {
    const row = this.tools.get(u.toolCallId);
    if (!row) return this.toolCall(u);
    this.toolInfo.set(u.toolCallId, mergeToolInfo(this.toolInfo.get(u.toolCallId), u));
    this.noteProjectHint(u.toolCallId);
    if (u.status) {
      row.dataset.status = u.status;
      row.querySelector(".tool-status")!.textContent = TOOL_STATUS[u.status] ?? "○";
    }
    if (u.title) row.querySelector(".act-title")!.textContent = u.title;
    if (u.status === "completed") this.recordFileChange(u.toolCallId);
    this.renderToolBody(u.toolCallId); // keep an open tool line live as output arrives
    if (u.status === "completed" || u.status === "failed") this.showWorking(); // Kiro is on to its next step
  }

  private sessionInfo(u: any) {
    const k = u._meta?.kiro;
    if (u.title && (k?.kind === "focus_update" || !k?.kind)) this.events.onTitle?.(u.title);
    if (typeof k?.contextUsage?.usagePercentage === "number") this.state.setContext(k.contextUsage.usagePercentage, k.breakdown);
    if (k?.kind === "turn_completion") {
      // One summary per turn in practice (seen with several tool calls), but add up every
      // credit entry in case Kiro splits a turn.
      const summaries: any[] = Array.isArray(k.promptTurnSummaries) ? k.promptTurnSummaries : [];
      const counted = summaries.filter((s) => typeof s?.usage === "number" && (s.unit ?? "credit") === "credit");
      const credits = counted.length ? counted.reduce((sum, s) => sum + s.usage, 0) : null;
      const secs = typeof k.elapsedTime === "number" ? k.elapsedTime / 1000 : null;
      this.activity.turnDone(credits, secs);
      // A resume replays every turn_completion; plan usage is fetched once after it instead.
      if (!this.replaying) {
        this.refreshUsage();
        void this.refreshSessions(); // the conversation now exists on disk, and may have a title
      }
      this.scrollToEnd(!this.replaying);
    }
  }

  private async onRequest(method: string, params: any): Promise<unknown> {
    if (method === "session/request_permission") {
      // A session we've left (/clear, /cd, a resume, a folder click) can still ask: never show its
      // card, as approving would run a tool from a conversation that's no longer on screen.
      if (!this.isCurrent(params?.sessionId)) return { outcome: { outcome: "cancelled" } };
      const answer = await this.askPermission(params);
      if (!answer) return { outcome: { outcome: "cancelled" } };
      return { outcome: { outcome: "selected", optionId: answer.optionId }, ...(answer.meta ? { _meta: answer.meta } : {}) };
    }
    throw new AcpError({ code: -32601, message: `keerow-terminal doesn't support ${method}` });
  }

  /**
   * Shows an approval card. Never answers on its own: only a click (or cancelling the turn) resolves it.
   * Kiro's request only names the tool, so the card adds the command, paths and diff Kiro sent earlier.
   */
  private async askPermission(params: any): Promise<{ optionId: string; meta?: unknown } | null> {
    const options: PermissionOption[] = params.options ?? [];
    const id = params.toolCall?.toolCallId;
    const info = mergeToolInfo(id ? this.toolInfo.get(id) : undefined, params.toolCall ?? {});
    const optionId = await this.card(
      "perm",
      info.title ?? "Kiro wants to run a tool",
      options.map((o) => ({ label: o.name, value: o.optionId, tone: o.kind.startsWith("reject") ? "reject" : "allow" })),
      this.openPermissions,
      renderToolDetails(info),
    );
    if (!optionId) return null;
    // "Always allow" / "Always deny": ask what the rule covers and for how long. Left unanswered,
    // Kiro saves only this exact file or command, for this conversation.
    const kind = options.find((o) => o.optionId === optionId)?.kind;
    const consent = consentOf(params);
    if (!consent || !consent.saveable || (kind !== "allow_always" && kind !== "reject_always")) return { optionId };
    const verb = kind === "allow_always" ? "Always allow" : "Always deny";
    const rule = await this.choose(
      `${verb}: what?`,
      ruleChoices(consent).map((r) => ({ label: r.label, detail: r.detail, value: r.resource })),
      true,
    );
    if (rule === null) return null;
    if (rule === "") return { optionId }; // no rule to send: Kiro saves the exact match for this conversation
    const durations = durationChoices(consent);
    let scope = durations[0]?.scope ?? "session";
    if (durations.length > 1) {
      const picked = await this.choose(
        `${verb}: for how long?`,
        durations.map((d, i) => ({ label: d.label, detail: d.detail, value: d.scope, current: i === 0 })), // the shortest is pre-selected
        true,
      );
      if (picked === null) return null;
      scope = picked;
    }
    return { optionId, meta: consentAnswer(consent, scope, rule) };
  }
  /** Inline picker for slash commands. Esc dismisses it. */
  private choose<T>(title: string, choices: Choice<T>[], guarded = false): Promise<T | null> {
    return this.card(
      "choice",
      title,
      choices.map((c) => ({ label: c.label, detail: c.detail, value: c.value, current: c.current })),
      this.openChoices,
      undefined,
      guarded,
    );
  }

  /**
   * Card with numbered options; resolves with the picked value, or null when cancelled.
   * While unanswered, its canceller sits in `open`, so the pane can cancel every open card.
   */
  private card<T>(
    kind: "perm" | "choice",
    title: string,
    options: { label: string; detail?: string; value: T; tone?: string; current?: boolean }[],
    open: Set<() => void>,
    details?: HTMLElement,
    guarded = kind === "perm",
  ): Promise<T | null> {
    const card = el("div", kind);
    card.append(elMarked("div", `${kind}-title`, title));
    if (details) card.append(details);
    const list = el("div", `${kind}-options`);
    card.append(list);
    this.log.append(card);
    this.scrollToEnd(true);

    return new Promise((resolve) => {
      let answered = false;
      const cancel = () => done(null, "Cancelled");
      const done = (value: T | null, label: string) => {
        if (answered) return;
        answered = true;
        open.delete(cancel);
        if (open === this.openPermissions) this.reportActivity();
        list.replaceChildren(el("span", "card-answer", label));
        card.classList.add("answered");
        this.input.focus();
        resolve(value);
      };
      open.add(cancel);
      if (open === this.openPermissions) this.reportActivity();
      // An approval card takes focus so its number keys work, but it only starts listening once
      // the user has stopped typing for a moment: keys before that were meant for the prompt, and
      // must never approve a tool. Every such key goes on to the prompt and restarts the wait.
      let armedAt = guarded ? performance.now() + PERM_KEY_GRACE_MS : 0;
      const armed = () => performance.now() >= armedAt;
      // The option the arrow keys have picked, which Enter takes. An approval card starts with none,
      // so Enter on its own never approves anything; a picker starts on its current option.
      const buttons: HTMLButtonElement[] = [];
      let selected = -1;
      const select = (i: number) => {
        selected = i;
        buttons.forEach((b, j) => b.classList.toggle("selected", j === i));
        if (!guarded) buttons[i]?.focus(); // a guarded card keeps focus itself, for the typing pass-through
      };
      options.forEach((opt, i) => {
        const b = el("button", `card-btn ${opt.tone ?? ""}${opt.current ? " current" : ""}`);
        b.append(el("kbd", "", i < 9 ? String(i + 1) : " "), " ");
        appendMarked(b, opt.label);
        if (opt.detail) b.append(elMarked("span", "card-detail", opt.detail));
        // Clicks wait for the grace period too: a card can appear under the pointer.
        b.addEventListener("click", () => {
          if (!armed()) return;
          done(opt.value, opt.label);
        });
        buttons.push(b);
        list.append(b);
      });
      // Number keys pick an option while the card has focus; Esc cancels a picker.
      card.tabIndex = -1;
      card.addEventListener("keydown", (e) => {
        if (answered) return;
        // Esc or Ctrl+C on an approval card stops the turn, as in the prompt box. They can't approve
        // anything, so they work even during the grace period.
        if (kind === "choice" && e.key === "Escape") {
          e.preventDefault();
          done(null, "Cancelled");
          return;
        }
        const stop = e.key === "Escape" || (e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === "c" && !window.getSelection()?.toString());
        if (kind === "perm" && stop) {
          e.preventDefault();
          this.cancel();
          return;
        }
        // Other shortcuts (Ctrl+Shift+T, Alt+Arrow, ...) are never an answer.
        if (e.ctrlKey || e.altKey || e.metaKey) return;
        // Arrow keys move the selection, Enter takes it. On an approval card they wait for the same
        // pause as the number keys, so keys meant for the prompt can't pick or approve anything.
        const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
        if (step && armed()) {
          e.preventDefault();
          if (!e.repeat || !guarded) select(selected < 0 ? (step > 0 ? 0 : buttons.length - 1) : (selected + step + buttons.length) % buttons.length);
          return;
        }
        if (e.key === "Enter" && selected >= 0 && armed() && !e.repeat) {
          e.preventDefault();
          done(options[selected].value, options[selected].label);
          return;
        }
        const opt = options[Number(e.key) - 1];
        if (guarded && (!armed() || e.repeat || !opt)) {
          // Still typing (or a held key): the text belongs in the prompt, and the card waits again.
          armedAt = performance.now() + PERM_KEY_GRACE_MS;
          if ([...e.key].length === 1 || e.key === "Backspace") {
            e.preventDefault();
            this.typeIntoPrompt(e.key);
          } else if (e.key === "Enter" || e.key === " ") e.preventDefault();
          return;
        }
        if (!armed()) {
          e.preventDefault();
          return;
        }
        if (opt && !e.repeat) {
          e.preventDefault();
          done(opt.value, opt.label);
        }
      });
      // A picker selects (and focuses) its current option so Enter keeps it. An approval card focuses
      // the card itself with nothing selected, so a stray Enter or Space can't approve anything.
      if (guarded) {
        card.focus();
        // A guarded picker can pre-select its current option: Enter still waits for the grace period.
        const start = options.findIndex((o) => o.current);
        if (kind === "choice" && start >= 0) select(start);
      } else select(Math.max(0, options.findIndex((o) => o.current)));
    });
  }

  // ── Log helpers ───────────────────────

  /** Put a key typed on an approval card into the prompt, at its caret, without moving focus off the card. */
  private typeIntoPrompt(key: string) {
    const i = this.input;
    const { selectionStart: s, selectionEnd: end } = i;
    if (key === "Backspace") {
      if (s === end && s > 0) i.setRangeText("", s - 1, s, "end");
      else if (s !== end) i.setRangeText("", s, end, "end");
    } else i.setRangeText(key, s, end, "end");
    i.dispatchEvent(new Event("input", { bubbles: true }));
  }

  private notice(text: string, kind: "info" | "error" = "info") {
    this.log.append(el("div", `notice ${kind}`, text));
    this.scrollToEnd(true);
  }

  private table(title: string, rows: [string, string][]) {
    const box = el("div", "kiro-table");
    box.append(el("div", "kiro-table-title", title));
    for (const [k, v] of rows) {
      const row = el("div", "kiro-table-row");
      row.append(el("span", "kt-key", k), el("span", "kt-value", v));
      box.append(row);
    }
    if (!rows.length) box.append(el("div", "kiro-table-row", "Nothing to show."));
    this.log.append(box);
    this.scrollToEnd(true);
  }

  /** Follow new output only if the user is already at (or near) the bottom. */
  private scrollToEnd(force = false) {
    if (force) this.stickToEnd = true;
    if (!this.stickToEnd) return;
    this.log.scrollTop = this.log.scrollHeight;
    // Cards and markdown can still settle their height after this frame.
    if (force) requestAnimationFrame(() => this.stickToEnd && (this.log.scrollTop = this.log.scrollHeight));
  }

  get workingDir() {
    return this.cwd;
  }

  dispose() {
    this.quitting = true;
    this.cancelCards(this.openPermissions);
    this.cancelCards(this.openChoices);
    this.hud.dispose();
    this.info.dispose();
    this.promptObserver?.disconnect();
    this.inputObserver?.disconnect();
    this.banner?.dispose();
    window.clearTimeout(this.cancelTimer);
    if (this.selectionCheck) document.removeEventListener("selectionchange", this.selectionCheck);
    this.selectionCheck = null;
    this.client.stop();
    this.root.remove();
  }
}
