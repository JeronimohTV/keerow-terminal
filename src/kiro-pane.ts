import { getVersion } from "@tauri-apps/api/app";
import { AcpClient, AcpError } from "./acp-client";
import { buildBanner, buildKiroHeader } from "./banner";
import { renderMarkdown } from "./markdown";
import type { Theme } from "./theme";

export interface KiroPaneEvents {
  /** Status text for the status bar, e.g. "Kiro CLI · 1.3% context". */
  onStatus?: (text: string, running: boolean) => void;
  onTitle?: (title: string) => void;
  onFocus?: () => void;
  /** The user quit (/quit, Ctrl+D) or the agent exited. The owner turns this pane into a shell. */
  onQuit?: (reason: string | null) => void;
}

interface PermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

const QUIT_COMMANDS = new Set(["/quit", "/exit", "/q", "exit", "quit"]);
const TOOL_STATUS: Record<string, string> = { pending: "○", in_progress: "◌", completed: "✓", failed: "✗" };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** A Kiro CLI session over ACP, drawn by keerow-terminal. */
export class KiroPane {
  private client: AcpClient;
  private engine: "v2" | "v3" = "v3";
  private sessionId: string | null = null;
  private cwd = "";
  private busy = false;
  private quitting = false;
  private contextPct: number | null = null;

  private root = el("div", "kiro");
  private log = el("div", "kiro-log");
  private inputRow = el("div", "kiro-input-row");
  private input = el("textarea", "kiro-input");

  // Current streaming targets for the turn in progress.
  private agentMsg: { el: HTMLElement; text: string } | null = null;
  private thought: { el: HTMLDetailsElement; body: HTMLElement; text: string } | null = null;
  private tools = new Map<string, HTMLElement>();
  private renderQueued = false;
  private pendingPermission: ((optionId: string | null) => void) | null = null;

  constructor(
    private host: HTMLElement,
    private theme: Theme,
    private events: KiroPaneEvents = {},
  ) {
    this.client = this.makeClient();
  }

  private makeClient() {
    return new AcpClient({
      onNotification: (method, params) => this.onNotification(method, params),
      onRequest: (method, params) => this.onRequest(method, params),
      onExit: (code) => {
        if (this.quitting) return;
        this.events.onQuit?.(`Kiro CLI exited with code ${code}`);
      },
    });
  }

  async open() {
    this.input.rows = 1;
    this.input.placeholder = "Ask Kiro anything  ·  /quit to drop to a shell";
    this.input.spellcheck = false;
    this.inputRow.append(el("span", "kiro-prompt", ">"), this.input);
    this.root.append(this.log, this.inputRow);
    this.host.append(this.root);
    this.wireInput();
    this.log.append(buildBanner(this.theme), buildKiroHeader(this.engine));
    await this.connect();
  }

  focus() {
    this.input.focus();
  }

  private status(text?: string) {
    const ctx = this.contextPct === null ? "" : ` · ${this.contextPct.toFixed(1)}% context`;
    this.events.onStatus?.(text ?? `Kiro CLI${ctx}`, this.client.running);
  }

  private async connect() {
    this.status("Starting Kiro CLI");
    try {
      const { cwd } = await this.client.start(this.engine === "v2" ? "v2" : undefined);
      this.cwd = cwd;
      await this.client.request("initialize", {
        protocolVersion: 1,
        // keerow-terminal doesn't serve files or terminals to the agent; Kiro uses its own tools.
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "keerow-terminal", version: await getVersion() },
      });
      const session = await this.client.request<{ sessionId: string }>("session/new", { cwd, mcpServers: [] });
      this.sessionId = session.sessionId;
      this.status();
    } catch (e) {
      this.notice(e instanceof Error ? e.message : String(e), "error");
      this.status("Kiro CLI unavailable");
    }
  }

  // ── Input ─────────────────────────────

  private wireInput() {
    const grow = () => {
      this.input.style.height = "auto";
      this.input.style.height = `${this.input.scrollHeight}px`;
    };
    this.input.addEventListener("input", grow);
    this.input.addEventListener("focus", () => this.events.onFocus?.());
    this.root.addEventListener("mousedown", () => this.events.onFocus?.());
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        const text = this.input.value;
        if (!text.trim() || this.busy) return;
        this.input.value = "";
        grow();
        this.submit(text);
      } else if (e.key === "Escape" && this.busy) {
        e.preventDefault();
        this.cancel();
      } else if (e.ctrlKey && e.key.toLowerCase() === "c" && this.busy && !window.getSelection()?.toString()) {
        e.preventDefault();
        this.cancel();
      } else if (e.ctrlKey && e.key.toLowerCase() === "d" && !this.input.value) {
        e.preventDefault();
        this.quit();
      }
    });
    // Clicking empty space in the log focuses the input, but don't steal a text selection.
    this.log.addEventListener("mouseup", () => {
      if (!window.getSelection()?.toString()) this.input.focus();
    });
  }

  private submit(text: string) {
    const cmd = text.trim();
    if (QUIT_COMMANDS.has(cmd.toLowerCase())) return this.quit();
    if (cmd === "kiro-cli --v2" || cmd === "kiro-cli --v3") return this.switchEngine(cmd.endsWith("v2") ? "v2" : "v3");
    this.prompt(text);
  }

  private quit() {
    this.quitting = true;
    this.events.onQuit?.(null);
  }

  private async switchEngine(engine: "v2" | "v3") {
    this.quitting = true;
    this.client.stop();
    this.quitting = false;
    this.engine = engine;
    this.sessionId = null;
    this.contextPct = null;
    this.client = this.makeClient();
    this.log.replaceChildren(buildBanner(this.theme), buildKiroHeader(engine));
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
    this.setBusy(true);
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
      this.endStreams();
      this.setBusy(false);
    }
  }

  private cancel() {
    if (!this.sessionId) return;
    this.pendingPermission?.(null);
    this.client.notify("session/cancel", { sessionId: this.sessionId });
  }

  private setBusy(busy: boolean) {
    this.busy = busy;
    this.root.classList.toggle("busy", busy);
    this.input.placeholder = busy ? "Working…  ·  Esc to cancel" : "Ask Kiro anything  ·  /quit to drop to a shell";
  }

  private endStreams() {
    if (this.thought) this.thought.el.open = false;
    this.agentMsg = null;
    this.thought = null;
  }

  // ── Agent → app ───────────────────────

  private onNotification(method: string, params: any) {
    if (method !== "session/update" || params?.sessionId !== this.sessionId) return;
    const u = params.update;
    switch (u?.sessionUpdate) {
      case "agent_message_chunk":
        return this.appendAgentText(u.content);
      case "agent_thought_chunk":
        return this.appendThought(u.content);
      case "tool_call":
        return this.toolCall(u);
      case "tool_call_update":
        return this.toolUpdate(u);
      case "session_info_update":
        return this.sessionInfo(u);
    }
  }

  private appendAgentText(content: any) {
    if (content?.type !== "text") return;
    if (this.thought) {
      this.thought.el.open = false; // answer started: tuck the thinking away
      this.thought = null;
    }
    if (!this.agentMsg) {
      const e = el("div", "msg agent md");
      this.log.append(e);
      this.agentMsg = { el: e, text: "" };
    }
    this.agentMsg.text += content.text;
    this.queueRender();
  }

  private appendThought(content: any) {
    if (content?.type !== "text") return;
    if (!this.thought) {
      const d = document.createElement("details");
      d.className = "thought";
      d.open = true;
      d.append(el("summary", "", "Thinking"));
      const body = el("div", "thought-body");
      d.append(body);
      this.log.append(d);
      this.thought = { el: d, body, text: "" };
    }
    this.thought.text += content.text;
    this.thought.body.textContent = this.thought.text;
    this.scrollToEnd();
  }

  /** Re-render the streaming message at most once per frame. */
  private queueRender() {
    if (this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      if (this.agentMsg) this.agentMsg.el.innerHTML = renderMarkdown(this.agentMsg.text);
      this.scrollToEnd();
    });
  }

  private toolCall(u: any) {
    this.agentMsg = null; // text after a tool call starts a new message block
    const status: string = u.status ?? "pending";
    const row = el("div", "tool");
    row.dataset.status = status;
    row.append(el("span", "tool-status", TOOL_STATUS[status] ?? "○"), el("span", "tool-title", u.title ?? "Tool call"));
    this.tools.set(u.toolCallId, row);
    this.log.append(row);
    this.scrollToEnd();
  }

  private toolUpdate(u: any) {
    const row = this.tools.get(u.toolCallId);
    if (!row) return this.toolCall(u);
    if (u.status) {
      row.dataset.status = u.status;
      row.querySelector(".tool-status")!.textContent = TOOL_STATUS[u.status] ?? "○";
    }
    if (u.title) row.querySelector(".tool-title")!.textContent = u.title;
  }

  private sessionInfo(u: any) {
    const k = u._meta?.kiro;
    if (u.title && (k?.kind === "focus_update" || !k?.kind)) this.events.onTitle?.(u.title);
    if (typeof k?.contextUsage?.usagePercentage === "number") {
      this.contextPct = k.contextUsage.usagePercentage;
      this.status();
    }
    if (k?.kind === "turn_completion") {
      const credits = k.promptTurnSummaries?.[0]?.usage;
      const secs = typeof k.elapsedTime === "number" ? `${(k.elapsedTime / 1000).toFixed(1)}s` : null;
      const parts = [typeof credits === "number" ? `Credits: ${credits.toFixed(2)}` : null, secs && `Time: ${secs}`].filter(Boolean);
      if (parts.length) this.log.append(el("div", "turn-meta", `▸ ${parts.join(" · ")}`));
      this.scrollToEnd();
    }
  }

  private async onRequest(method: string, params: any): Promise<unknown> {
    if (method === "session/request_permission") {
      const optionId = await this.askPermission(params);
      return { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } };
    }
    throw new AcpError({ code: -32601, message: `keerow-terminal doesn't support ${method}` });
  }

  /** Shows an approval card. Never answers on its own: only a click (or cancelling the turn) resolves it. */
  private askPermission(params: any): Promise<string | null> {
    const options: PermissionOption[] = params.options ?? [];
    const card = el("div", "perm");
    card.append(el("div", "perm-title", params.toolCall?.title ?? "Kiro wants to run a tool"));
    const buttons = el("div", "perm-options");
    card.append(buttons);
    this.log.append(card);
    this.scrollToEnd(true);

    return new Promise((resolve) => {
      const done = (optionId: string | null, label: string) => {
        this.pendingPermission = null;
        buttons.replaceChildren(el("span", "perm-answer", label));
        card.classList.add("answered");
        this.input.focus();
        resolve(optionId);
      };
      this.pendingPermission = (id) => done(id, "Cancelled");
      options.forEach((opt, i) => {
        const b = el("button", `perm-btn ${opt.kind.startsWith("reject") ? "reject" : "allow"}`);
        b.append(el("kbd", "", String(i + 1)), ` ${opt.name}`);
        b.addEventListener("click", () => done(opt.optionId, opt.name));
        buttons.append(b);
      });
      // Number keys pick an option while the card is waiting.
      const onKey = (e: KeyboardEvent) => {
        if (!this.pendingPermission) return card.removeEventListener("keydown", onKey);
        const opt = options[Number(e.key) - 1];
        if (opt) {
          e.preventDefault();
          card.removeEventListener("keydown", onKey);
          done(opt.optionId, opt.name);
        }
      };
      card.tabIndex = -1;
      card.addEventListener("keydown", onKey);
      (buttons.firstElementChild as HTMLElement | null)?.focus();
    });
  }

  // ── Log helpers ───────────────────────

  private notice(text: string, kind: "info" | "error" = "info") {
    this.log.append(el("div", `notice ${kind}`, text));
    this.scrollToEnd(true);
  }

  /** Follow new output only if the user is already at (or near) the bottom. */
  private scrollToEnd(force = false) {
    const nearBottom = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 80;
    if (force || nearBottom) this.log.scrollTop = this.log.scrollHeight;
  }

  get workingDir() {
    return this.cwd;
  }

  dispose() {
    this.quitting = true;
    this.pendingPermission?.(null);
    this.client.stop();
    this.root.remove();
  }
}
