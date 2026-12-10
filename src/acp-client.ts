import { Channel, invoke } from "@tauri-apps/api/core";

/** JSON-RPC 2.0 over `kiro-cli acp` (newline-delimited, relayed by the Rust side). */

interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

type Message =
  | { jsonrpc: "2.0"; id: number | string; method: string; params?: unknown }
  | { jsonrpc: "2.0"; method: string; params?: unknown }
  | { jsonrpc: "2.0"; id: number | string; result?: unknown; error?: RpcError };

export class AcpError extends Error {
  constructor(public rpc: RpcError) {
    super(rpc.message);
  }
}

export interface AcpHandlers {
  onNotification?: (method: string, params: any) => void;
  /** Requests from the agent (e.g. session/request_permission). Throwing answers with an error. */
  onRequest?: (method: string, params: any) => Promise<unknown>;
  /** The agent process ended. `stderr` is the last few lines it wrote there (often why). */
  onExit?: (code: number, stderr: string) => void;
}

/** How long a request (other than a prompt turn) waits for Kiro's answer. */
const REQUEST_TIMEOUT_MS = 120_000;

/** Thrown by start() when the client was stopped before kiro-cli came up. Not an error to show. */
export class ClientStopped extends Error {
  constructor() {
    super("Kiro CLI was stopped while starting");
  }
}

export class AcpClient {
  private agentId: number | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  constructor(private handlers: AcpHandlers) {}

  /** Set by stop(): this client is finished, so its process's last messages and exit are ignored. */
  private stopped = false;

  /** Starts kiro-cli acp. Returns the working directory the agent runs in. */
  async start(engine?: "v2" | "v3", cwd?: string): Promise<{ cwd: string }> {
    // kiro-cli's output lines and its exit share one channel, so the exit can't overtake the last line.
    const onMessage = new Channel<{ line: string } | { exit: { code: number; stderr: string } }>();
    onMessage.onmessage = (event) => {
      if ("line" in event) {
        if (!this.stopped) this.receive(event.line);
        return;
      }
      const { code, stderr } = event.exit;
      this.agentId = null;
      if (this.stopped) return; // we killed it on purpose: not an exit the owner needs to handle
      for (const p of this.pending.values()) p.reject(new Error("Kiro CLI exited"));
      this.pending.clear();
      this.handlers.onExit?.(code, stderr);
    };
    const started = await invoke<{ id: number; cwd: string }>("acp_start", { engine, cwd, onMessage });
    const id = started.id;
    if (this.stopped) {
      // stop() ran while acp_start was in flight (the pane closed, or Kiro was restarted): this
      // process belongs to nobody now, so kill it instead of leaving it running unseen.
      invoke("acp_stop", { id }).catch(() => {});
      throw new ClientStopped();
    }
    this.agentId = id;
    return { cwd: started.cwd };
  }

  get running() {
    return this.agentId !== null;
  }

  /**
   * Send a request. It fails after `timeoutMs` without an answer, so a stuck agent can't leave
   * the pane waiting forever; a late answer is then ignored. `session/prompt` has no limit,
   * because a turn can legitimately run for a long time (Esc cancels it instead).
   */
  request<T = any>(method: string, params: unknown, timeoutMs = method === "session/prompt" ? 0 : REQUEST_TIMEOUT_MS): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? window.setTimeout(() => {
              if (!this.pending.delete(id)) return;
              reject(new Error(`Kiro CLI didn't answer ${method} within ${Math.ceil(timeoutMs / 1000)} seconds.`));
            }, timeoutMs)
          : undefined;
      const done = <V>(f: (v: V) => void) => (v: V) => {
        window.clearTimeout(timer);
        f(v);
      };
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) });
      this.write({ jsonrpc: "2.0", id, method, params }).catch((e) => {
        this.pending.delete(id);
        window.clearTimeout(timer);
        reject(e);
      });
    });
  }

  notify(method: string, params: unknown) {
    this.write({ jsonrpc: "2.0", method, params }).catch(() => {});
  }

  /**
   * Kill the agent and retire this client. The process exits a moment later on the Rust side;
   * that exit, and anything it printed first, is ignored rather than reported. Requests still
   * waiting are dropped (never settled): their owner is being replaced or closed.
   */
  stop() {
    this.stopped = true;
    this.pending.clear();
    if (this.agentId !== null) invoke("acp_stop", { id: this.agentId }).catch(() => {});
    this.agentId = null;
  }

  private write(msg: Message) {
    if (this.agentId === null) return Promise.reject(new Error("Kiro CLI isn't running"));
    return invoke("acp_send", { id: this.agentId, line: JSON.stringify(msg) });
  }

  private receive(line: string) {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // not JSON (log noise); ignore
    }
    // JSON-RPC messages are objects; anything else (`123`, `null`, an array) is noise too.
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return;
    if ("method" in msg && typeof msg.method !== "string") return; // a method must be a name
    if ("method" in msg && "id" in msg) {
      this.answer(msg.id, msg.method, msg.params);
    } else if ("method" in msg) {
      this.handlers.onNotification?.(msg.method, msg.params);
    } else if ("id" in msg) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new AcpError(msg.error));
      else p.resolve(msg.result);
    }
  }

  private async answer(id: number | string, method: string, params: unknown) {
    try {
      if (!this.handlers.onRequest) throw new AcpError({ code: -32601, message: `Method not found: ${method}` });
      const result = await this.handlers.onRequest(method, params);
      await this.write({ jsonrpc: "2.0", id, result });
    } catch (e) {
      const error = e instanceof AcpError ? e.rpc : { code: -32603, message: String(e) };
      await this.write({ jsonrpc: "2.0", id, error }).catch(() => {});
    }
  }
}
