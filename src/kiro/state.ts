/**
 * Live view of a Kiro session's settings, fed by ACP messages.
 * UI pieces (the HUD, pickers) read from here and subscribe to changes,
 * so they don't care where in the layout they're mounted.
 */

export interface SelectOption {
  value: string;
  name: string;
  description?: string;
  /** Kiro's extra model info: credit multiplier and effort support. */
  meta?: { rateMultiplier?: number; hasEffort?: boolean };
}

export interface ConfigOption {
  id: string;
  name: string;
  currentValue: string;
  options: SelectOption[];
}

export interface ContextBreakdownRow {
  label: string;
  tokens: number;
  percent: number;
}

/** Presets that change how much Kiro does without asking, strongest first. */
export const POLICY_PRESETS: Record<string, string> = {
  "allow-all": "Allow all",
  "approve-for-me": "Approve for me",
};

/**
 * One key per file for the changed-files list. A relative path is resolved against the working
 * folder, so `src/a.ts` and `C:\proj\src\a.ts` are the same entry; `\` and `/` are the same, and
 * `.`/`..` are folded. Only Windows paths (with a drive letter, or UNC) compare case-insensitively:
 * in WSL, `/home/me/A.txt` and `/home/me/a.txt` are different files.
 */
export function fileKey(path: string, cwd: string): string {
  const slashed = (p: string) => p.replace(/\\/g, "/");
  let p = slashed(path);
  const absolute = /^[a-z]:\//i.test(p) || p.startsWith("/");
  if (!absolute && cwd) p = `${slashed(cwd).replace(/\/+$/, "")}/${p}`;
  const [first, ...rest] = p.split("/");
  const parts: string[] = [];
  for (const part of rest) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  const key = `${p.startsWith("//") ? "/" : ""}${first}/${parts.join("/")}`; // a UNC path keeps its "//"
  return /^[a-z]:\//i.test(key) || key.startsWith("//") ? key.toLowerCase() : key;
}

export class KiroState {
  /** The folder this Kiro session works in. */
  cwd = "";
  /**
   * The folder the info panel shows. It's only a viewer: browsing it never moves Kiro or touches the
   * conversation. Empty until a folder is picked (Kiro then runs in the home folder, which isn't listed).
   */
  panelFolder = "";
  config = new Map<string, ConfigOption>();
  /** Permission presets that currently apply (e.g. "approve-for-me"). */
  presets: string[] = [];
  /** The presets that apply because of this workspace's own settings (the others come from the user's settings file). */
  workspacePresets: string[] = [];
  contextPct: number | null = null;
  contextBreakdown: ContextBreakdownRow[] = [];
  tools: { tag: string; description: string; source: string }[] = [];
  mcpServers: { name: string; status: string; toolCount: number }[] = [];
  /** Skills Kiro can load in this session (from its progressive-context catalogue). */
  skills: { name: string; description: string; scope: string }[] = [];
  /** Files Kiro changed this session, newest last. Counts add up across edits to the same file. */
  changedFiles = new Map<string, { path: string; change: string; added: number; removed: number; toolCallId: string }>();
  /** Saved conversations in the working folder, newest first, and which one this pane is in. */
  sessions: { id: string; title: string; updatedAt: string }[] = [];
  currentSessionId = "";
  private listeners = new Set<() => void>();

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    fn();
    return () => this.listeners.delete(fn);
  }

  changed() {
    for (const fn of this.listeners) fn();
  }

  reset() {
    this.config.clear();
    this.presets = [];
    this.workspacePresets = [];
    this.contextPct = null;
    this.contextBreakdown = [];
    this.changedFiles.clear();
    this.tools = [];
    this.mcpServers = [];
    this.skills = [];
    this.changed();
  }

  /** A copy of what `reset()` clears, so a failed switch to another session can put it back. */
  snapshot() {
    return {
      config: new Map(this.config),
      presets: [...this.presets],
      workspacePresets: [...this.workspacePresets],
      contextPct: this.contextPct,
      contextBreakdown: [...this.contextBreakdown],
      changedFiles: new Map(this.changedFiles),
      tools: [...this.tools],
      mcpServers: [...this.mcpServers],
      skills: [...this.skills],
    };
  }

  restore(s: ReturnType<KiroState["snapshot"]>) {
    this.config = s.config;
    this.presets = s.presets;
    this.workspacePresets = s.workspacePresets;
    this.contextPct = s.contextPct;
    this.contextBreakdown = s.contextBreakdown;
    this.changedFiles = s.changedFiles;
    this.tools = s.tools;
    this.mcpServers = s.mcpServers;
    this.skills = s.skills;
    this.changed();
  }

  /** Record a finished tool call's file change. A file created then edited stays "created". */
  addFileChange(c: { path: string; change: string; added: number; removed: number }, toolCallId: string) {
    const key = fileKey(c.path, this.cwd);
    const prev = this.changedFiles.get(key);
    this.changedFiles.delete(key); // re-insert so the most recent change sorts last
    this.changedFiles.set(key, {
      path: c.path,
      change: prev?.change === "created" && c.change === "edited" ? "created" : c.change,
      added: (prev?.added ?? 0) + c.added,
      removed: (prev?.removed ?? 0) + c.removed,
      toolCallId,
    });
    this.changed();
  }

  // ── Readers ──

  get(id: string) {
    return this.config.get(id);
  }

  label(id: string): string | null {
    const opt = this.config.get(id);
    if (!opt) return null;
    return opt.options.find((o) => o.value === opt.currentValue)?.name ?? opt.currentValue;
  }

  get model() {
    return this.config.get("model")?.currentValue ?? null;
  }

  /** null when the current model has no effort setting (e.g. "auto"). */
  get effort() {
    return this.label("effortLevel");
  }

  /** Kiro CLI's wording for the approval policy: "approve for me", "allow all" or "ask for approval". */
  get approvalPolicy(): string {
    const preset = Object.keys(POLICY_PRESETS).find((p) => this.presets.includes(p));
    return preset ? POLICY_PRESETS[preset].toLowerCase() : "ask for approval";
  }

  // ── Writers (from ACP) ──

  setConfigOptions(options: any[]) {
    this.config.clear();
    for (const o of options ?? []) {
      if (o?.type !== "select") continue;
      this.config.set(o.id, {
        id: o.id,
        name: o.name,
        currentValue: o.currentValue,
        options: (o.options ?? []).map((x: any) => ({
          value: x.value,
          name: x.name ?? x.value,
          description: x.description,
          meta: x._meta?.kiro,
        })),
      });
    }
    this.changed();
  }

  /** From session/new's `_meta.kiro.presetStores`: presets that apply in this workspace. */
  setPresetStores(stores: any[] | undefined) {
    // No `presetStores` in the reply means Kiro said nothing about presets, not that none apply.
    if (!Array.isArray(stores)) return;
    const applied = new Set<string>();
    const workspace = new Set<string>();
    for (const s of stores ?? [])
      for (const p of s?.read?.presets ?? []) {
        if (p.status !== "applies") continue;
        applied.add(p.id);
        if (s.scope === "workspace") workspace.add(p.id);
      }
    this.presets = [...applied];
    this.workspacePresets = [...workspace];
    this.changed();
  }

  setContext(pct: number, breakdown?: any) {
    this.contextPct = pct;
    if (breakdown) {
      const names: Record<string, string> = {
        contextFiles: "Context files",
        tools: "Tools",
        memory: "Memory",
        kiroResponses: "Kiro's responses",
        yourPrompts: "Your prompts",
        sessionFiles: "Session files",
      };
      this.contextBreakdown = Object.entries(breakdown)
        .filter(([, v]: any) => typeof v?.tokens === "number")
        .map(([k, v]: any) => ({ label: names[k] ?? k, tokens: v.tokens, percent: v.percent ?? 0 }));
    }
    this.changed();
  }
}
