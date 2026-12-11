import type { KiroState } from "./state";
import { POLICY_PRESETS } from "./state";

/**
 * Kiro CLI's slash commands, as far as ACP allows.
 *
 * Kiro's built-in commands (/model, /compact, ...) belong to its own terminal UI and aren't
 * advertised over ACP, so keerow-terminal implements them on top of the matching ACP
 * settings and `_kiro/*` requests. Commands Kiro does advertise (custom agents, steering,
 * prompts) are passed through to Kiro as prompt text.
 */

export interface Choice<T> {
  label: string;
  detail?: string;
  value: T;
  current?: boolean;
}

export interface CommandContext {
  state: KiroState;
  readonly sessionId: string | null;
  readonly cwd: string;
  info(text: string): void;
  error(text: string): void;
  /** Rows of label/value pairs, e.g. for /context. */
  table(title: string, rows: [string, string][]): void;
  /** Inline picker. Resolves null if dismissed. */
  choose<T>(title: string, choices: Choice<T>[]): Promise<T | null>;
  setConfig(id: string, value: string): Promise<void>;
  request<T = any>(method: string, params: unknown): Promise<T>;
  prompt(text: string): void;
  newSession(initialPrompt?: string): Promise<void>;
  loadSession(sessionId: string): Promise<void>;
  setTitle(title: string): void;
  /** Start a new conversation in another folder. No path opens a folder picker. */
  changeFolder(path: string | null): Promise<void>;
  lastResponses(count: number): string[];
  /** Forget every saved prompt (the up-arrow history). */
  clearHistory(): void;
  copy(text: string): Promise<void>;
  quit(): void;
  /** All commands, for /help. */
  commands(): { name: string; description: string; available: boolean }[];
}

export interface SlashCommand {
  name: string;
  aliases?: string[];
  args?: string;
  description: string;
  /** Missing `run` means Kiro's own terminal UI is needed for this one. */
  run?: (ctx: CommandContext, args: string) => Promise<void> | void;
}

const UNAVAILABLE_HINT = "isn't available in keerow-terminal yet. Run `kiro-cli chat` in a shell tab to use it.";

async function pickConfig(ctx: CommandContext, id: string, title: string, args: string) {
  const opt = ctx.state.get(id);
  if (!opt) {
    ctx.error(id === "effortLevel" ? "This model has no effort setting. Pick a model that supports it with /model." : `Kiro didn't report a ${title.toLowerCase()} setting.`);
    return;
  }
  let value: string | null = args.trim() || null;
  if (value) {
    const match = opt.options.find((o) => o.value.toLowerCase() === value!.toLowerCase() || o.name.toLowerCase() === value!.toLowerCase());
    if (!match) return ctx.error(`Unknown ${title.toLowerCase()} "${value}". Options: ${opt.options.map((o) => o.value).join(", ")}`);
    value = match.value;
  } else {
    value = await ctx.choose(
      title,
      opt.options.map((o) => ({
        label: o.name,
        detail: [o.meta?.rateMultiplier ? `${o.meta.rateMultiplier}x credits` : "", o.description ?? ""].filter(Boolean).join(" · "),
        value: o.value,
        current: o.value === opt.currentValue,
      })),
    );
    if (!value) return;
  }
  await ctx.setConfig(id, value);
  ctx.info(`${title} set to ${ctx.state.label(id) ?? value}.`);
}

async function setPolicy(ctx: CommandContext, policy: string) {
  if (policy !== "approve-for-me" && policy !== "ask-for-approval") return ctx.error('Use "ask-for-approval" or "approve-for-me".');
  // Kiro 3.x wants the scope spelled out and rejects a sessionId on these methods.
  const where = { scope: "workspace", workspaceRoot: ctx.cwd };
  const state = ctx.state;
  // Presets that apply from the user's settings file, not this workspace: this command can't remove those.
  const fromUser = state.presets.filter((p) => !state.workspacePresets.includes(p) && p in POLICY_PRESETS);
  const change = async (action: "add" | "remove", presetId: string) => {
    await ctx.request(`_kiro/permissions/presets/${action}`, { presetId, ...where });
    state.workspacePresets = action === "add" ? [...new Set([...state.workspacePresets, presetId])] : state.workspacePresets.filter((p) => p !== presetId);
  };
  try {
    // Either choice replaces "Allow all", the stronger preset, so the policy shown matches the one chosen.
    for (const stronger of state.workspacePresets.filter((p) => p === "allow-all" || (policy === "ask-for-approval" && p === "approve-for-me"))) {
      await change("remove", stronger);
    }
    if (policy === "approve-for-me" && !state.workspacePresets.includes("approve-for-me")) await change("add", "approve-for-me");
  } finally {
    // Also when a step failed half way: `change` has already updated workspacePresets for the steps that went through.
    state.presets = [...new Set([...state.workspacePresets, ...fromUser])];
    state.changed();
  }
  ctx.info(`Approval policy: ${policy === "approve-for-me" ? "Approve for me" : "Ask for approval"} (this workspace).`);
  if (fromUser.length) ctx.error(`${fromUser.map((p) => POLICY_PRESETS[p]).join(", ")} is still on from your user settings (~/.kiro/settings/permissions.yaml). Change it there.`);
}

export const BUILTIN_COMMANDS: SlashCommand[] = [
  {
    name: "help",
    description: "List slash commands",
    run: (ctx) => {
      const all = ctx.commands();
      ctx.table("Slash commands", all.map((c) => [`/${c.name}`, c.available ? c.description : `${c.description} (not available yet)`]));
    },
  },
  { name: "model", args: "[model]", description: "Pick the model for this session", run: (ctx, a) => pickConfig(ctx, "model", "Model", a) },
  { name: "effort", args: "[level]", description: "Set how much reasoning the model applies", run: (ctx, a) => pickConfig(ctx, "effortLevel", "Effort", a) },
  { name: "agent", aliases: ["mode"], args: "[name]", description: "Switch agent or mode", run: (ctx, a) => pickConfig(ctx, "mode", "Agent", a) },
  {
    name: "plan",
    args: "[prompt]",
    description: "Switch to plan mode, optionally with a prompt",
    run: async (ctx, a) => {
      await ctx.setConfig("mode", "plan");
      ctx.info("Switched to plan mode.");
      if (a.trim()) ctx.prompt(a.trim());
    },
  },
  {
    name: "spec",
    args: "[prompt]",
    description: "Switch to spec mode, optionally with a prompt",
    run: async (ctx, a) => {
      await ctx.setConfig("mode", "spec");
      ctx.info("Switched to spec mode.");
      if (a.trim()) ctx.prompt(a.trim());
    },
  },
  { name: "autopilot", args: "[on|off]", description: "Autopilot runs tools without asking; Supervised asks first", run: (ctx, a) => pickConfig(ctx, "autopilot", "Autopilot", a) },
  {
    name: "permissions",
    args: "[policies ask-for-approval|approve-for-me]",
    description: "Show or change the approval policy",
    run: async (ctx, a) => {
      const [sub, choice] = a.trim().split(/\s+/);
      if (sub === "policies" && choice) return setPolicy(ctx, choice);
      // "allow-all" matches neither choice, so picking either one changes it.
      const active = ctx.state.presets.includes("allow-all") ? "allow-all" : ctx.state.presets.includes("approve-for-me") ? "approve-for-me" : "ask-for-approval";
      ctx.table("Allow policy", [
        ["Autopilot", ctx.state.label("autopilot") ?? "unknown"],
        ["Approvals", Object.keys(POLICY_PRESETS).filter((p) => ctx.state.presets.includes(p)).map((p) => POLICY_PRESETS[p]).join(", ") || "Ask for approval"],
        ["Presets in effect", ctx.state.presets.join(", ") || "none"],
      ]);
      if (sub !== "policies" && sub) return;
      const picked = await ctx.choose("Approval policy for this workspace", [
        { label: "Ask for approval", detail: "Ask before every action your rules don't cover", value: "ask-for-approval", current: active === "ask-for-approval" },
        { label: "Approve for me", detail: "Kiro approves routine actions, blocks risky ones, asks when unsure", value: "approve-for-me", current: active === "approve-for-me" },
      ]);
      if (picked && picked !== active) await setPolicy(ctx, picked);
    },
  },
  { name: "cd", args: "[folder]", description: "Work in another folder (new conversation). No folder opens a picker", run: (ctx, a) => ctx.changeFolder(a.trim() || null) },
  { name: "clear", description: "Start a fresh conversation", run: (ctx) => ctx.newSession() },
  {
    name: "chat",
    args: "new [prompt] | resume",
    description: "Start a new conversation or resume one",
    run: async (ctx, a) => {
      // The prompt after "new" is kept as typed, newlines included.
      const [, sub, rest] = /^(\S*)\s*([\s\S]*)$/.exec(a.trim())!;
      if (sub === "resume") return BUILTIN_COMMANDS.find((c) => c.name === "sessions")!.run!(ctx, "");
      if (!sub || sub === "new") return ctx.newSession(rest || undefined);
      ctx.error("Use /chat new [prompt] or /chat resume.");
    },
  },
  {
    name: "sessions",
    args: "[rename <name>]",
    description: "Browse and resume sessions, or rename this one",
    run: async (ctx, a) => {
      const [sub, ...rest] = a.trim().split(/\s+/);
      if (sub === "rename") {
        const title = rest.join(" ").trim();
        if (!title) return ctx.error("Usage: /sessions rename <name>");
        await ctx.request("_kiro/session/rename", { sessionId: ctx.sessionId, title });
        ctx.setTitle(title);
        return ctx.info(`Renamed to "${title}".`);
      }
      const { sessions = [] } = await ctx.request<{ sessions: any[] }>("session/list", { cwd: ctx.cwd });
      const others = sessions.filter((s) => s.sessionId !== ctx.sessionId).slice(0, 30);
      if (!others.length) return ctx.info("No other sessions in this folder.");
      const id = await ctx.choose(
        "Resume a session",
        others.map((s) => ({ label: s.title || "Untitled", detail: s.updatedAt ? new Date(s.updatedAt).toLocaleString() : "", value: s.sessionId as string })),
      );
      if (id) await ctx.loadSession(id);
    },
  },
  {
    name: "compact",
    description: "Summarise older history to free up context",
    run: async (ctx) => {
      ctx.info("Compacting…");
      await ctx.request("_kiro/session/compact", { sessionId: ctx.sessionId });
      ctx.info("Compacted.");
    },
  },
  {
    name: "context",
    description: "Show what's using the context window",
    run: (ctx) => {
      const s = ctx.state;
      const rows: [string, string][] = s.contextBreakdown.map((r) => [r.label, `${r.tokens.toLocaleString()} tokens · ${r.percent.toFixed(1)}%`]);
      rows.unshift(["Total used", s.contextPct === null ? "unknown" : `${s.contextPct.toFixed(1)}%`]);
      ctx.table("Context", rows);
    },
  },
  {
    name: "recap",
    description: "Short recap of the conversation so far",
    run: async (ctx) => {
      const res = await ctx.request<any>("_kiro/session/recap", { sessionId: ctx.sessionId });
      const text = typeof res === "string" ? res : res?.recap ?? res?.text ?? res?.summary;
      if (text) ctx.info(String(text));
      else ctx.info("Kiro didn't return a recap.");
    },
  },
  {
    name: "copy",
    args: "[n]",
    description: "Copy the latest response (or the Nth latest)",
    run: async (ctx, a) => {
      const arg = a.trim();
      if (arg && !/^[1-9]\d*$/.test(arg)) return ctx.error("Use /copy, or /copy N with N a whole number (2 is the response before the latest).");
      const n = arg ? Number(arg) : 1;
      const text = ctx.lastResponses(n)[n - 1];
      if (!text) {
        const have = ctx.lastResponses(Infinity).length;
        return ctx.error(have ? `There ${have === 1 ? "is only 1 response" : `are only ${have} responses`} so far.` : "Nothing to copy yet.");
      }
      await ctx.copy(text);
      ctx.info(n === 1 ? "Copied the latest response." : `Copied response #${n}.`);
    },
  },
  {
    name: "history",
    args: "clear",
    description: "Clear the saved prompt history (the up-arrow recall)",
    run: (ctx, a) => {
      if (a.trim() !== "clear") return ctx.error("Use /history clear.");
      ctx.clearHistory();
      ctx.info("Prompt history cleared.");
    },
  },
  {
    name: "title",
    args: "<name>",
    description: "Set this session's title",
    run: (ctx, a) => BUILTIN_COMMANDS.find((c) => c.name === "sessions")!.run!(ctx, `rename ${a}`),
  },
  {
    name: "tools",
    description: "List the tool groups this session can use",
    run: (ctx) => ctx.table("Tools", ctx.state.tools.map((t) => [t.tag, `${t.description} (${t.source})`])),
  },
  {
    name: "mcp",
    description: "Show MCP server status",
    run: (ctx) =>
      ctx.state.mcpServers.length
        ? ctx.table("MCP servers", ctx.state.mcpServers.map((s) => [s.name, `${s.status}${s.toolCount ? ` · ${s.toolCount} tools` : ""}`]))
        : ctx.info("No MCP servers."),
  },
  { name: "quit", aliases: ["exit", "q"], description: "Leave Kiro and drop to a shell", run: (ctx) => ctx.quit() },

  // Kiro CLI commands that need its own terminal UI or features keerow-terminal doesn't drive yet.
  ...(
    [
      ["checkpoint", "List and restore checkpoints"],
      ["rewind", "Rewind the conversation"],
      ["tangent", "Side conversations"],
      ["spawn", "Spawn a parallel session"],
      ["workflow", "Background workflows"],
      ["knowledge", "Manage the knowledge base"],
      ["powers", "Install and manage powers"],
      ["prompts", "Manage saved prompts"],
      ["config", "Review agents, MCP, steering and hooks"],
      ["settings", "Kiro CLI settings"],
      ["fullscreen", "Fullscreen mode"],
      ["transcript", "Render the transcript"],
      ["guide", "Switch to the help agent"],
      ["code", "Code intelligence and LSP"],
      ["sandbox", "Sandboxed environments"],
      ["todo", "Todo list"],
      ["logdump", "Collect logs"],
      ["upgrade-agent", "Review upgraded agents"],
    ] as const
  ).map(([name, description]) => ({ name, description })),
];

export const UNAVAILABLE_MESSAGE = (name: string) => `/${name} ${UNAVAILABLE_HINT}`;

export function findBuiltin(name: string) {
  const n = name.toLowerCase();
  return BUILTIN_COMMANDS.find((c) => c.name === n || c.aliases?.includes(n));
}
