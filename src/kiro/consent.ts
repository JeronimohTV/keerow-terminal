/**
 * "Always allow" / "Always deny": which rule Kiro saves, and for how long.
 *
 * Kiro's permission request carries what it is asking about in `_meta.kiro.consent`. An answer
 * with no `_meta.kiro.consent` makes Kiro remember the exact file or command for this conversation
 * only, so every new file asks again. Answering with a scope and a resource saves a wider rule.
 */

export interface ConsentRequest {
  capability: string;
  resource?: string;
  triggeringResource?: string;
  workspaceRoot?: string;
  /** How long Kiro lets this rule last. */
  scopes: string[];
  /** False when Kiro can't save a rule for this ask (a deny rule matched, an unparseable command). */
  saveable: boolean;
}

/** What Kiro's answer carries back: its `_meta.kiro.consent`. */
export interface ConsentAnswer {
  capability: string;
  scope: string;
  resource?: string;
  workspaceRoot?: string;
}

export interface RuleChoice {
  label: string;
  detail?: string;
  /**
   * The resource the rule matches: an exact file or command, a pattern, or `*` for the whole tool.
   * Empty means no rule is sent: Kiro then remembers the exact file or command for this conversation only.
   */
  resource: string;
}

export interface DurationChoice {
  label: string;
  detail?: string;
  scope: string;
}

const str = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v : undefined);

/** Kiro's consent details from a `session/request_permission` request, or null if it sent none. */
export function consentOf(params: any): ConsentRequest | null {
  const c = params?._meta?.kiro?.consent;
  const capability = str(c?.capability);
  if (!capability) return null;
  const scopes = Array.isArray(c.scopes) ? c.scopes.filter((s: unknown): s is string => typeof s === "string") : [];
  return {
    capability,
    resource: str(c.resource),
    triggeringResource: str(c.triggeringResource),
    workspaceRoot: str(c.workspaceRoot),
    scopes: scopes.length ? scopes : ["session"],
    saveable: c.persistableConsent !== false && !c.alwaysAllowUnavailableReason,
  };
}

/** Is `resource` a file path (rather than a command)? Kiro writes paths with `/`, even on Windows. */
const isPath = (r: string) => /^[a-z]:\//i.test(r) || r.startsWith("/");

/** The folder holding `path`, written the way Kiro writes folders, or undefined at the top level. */
function parentFolder(path: string): string | undefined {
  const p = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const i = p.lastIndexOf("/");
  if (i === -1) return undefined;
  if (i === 0) return "/";
  const dir = p.slice(0, i);
  return /^[a-z]:$/i.test(dir) ? `${dir}/` : dir;
}

/** Programs that run whatever they are given, so "any `bash *`" would approve arbitrary code. */
const INTERPRETERS = new Set([
  "sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "pwsh", "powershell", "cmd", "python", "python2", "python3", "py",
  "node", "nodejs", "deno", "bun", "ruby", "perl", "php", "lua", "npx", "pnpx", "uvx", "pipx", "eval", "exec", "xargs", "ssh",
]);
const isInterpreter = (word: string) => INTERPRETERS.has(word.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase());

/** Whether a command chains, pipes, redirects or substitutes, so a pattern on its first words would cover more than they say. */
const isCompound = (cmd: string) => /&&|\|\||[;|<>`\n\r]|\$\(|&/.test(cmd);

const WHOLE: Record<string, string> = {
  fs_write: "Every file write",
  fs_read: "Every file read",
  shell: "Every shell command",
};

/** Whether `text` has characters Kiro may read as a pattern, so sending it as a rule might match more than it. */
const hasPatternChars = (text: string) => /[*?[\]{}]/.test(text);

/** The "only this" choice. A name with pattern characters sends no rule, and Kiro saves the exact match itself. */
function exactChoice(label: string, target: string): RuleChoice {
  if (!hasPatternChars(target)) return { label, detail: target, resource: target };
  return { label, detail: `${target}  (this conversation only: the name has pattern characters)`, resource: "" };
}

/** What the rule can match, narrowest first. */
export function ruleChoices(c: ConsentRequest): RuleChoice[] {
  const out: RuleChoice[] = [];
  const target = c.triggeringResource ?? c.resource;
  if (target && target !== "*") {
    if (c.capability === "shell") {
      // Same patterns Kiro's own terminal offers: the command word, or the command word and subcommand.
      const words = target.trim().split(/\s+/);
      const first = words[0] ?? "";
      const plain = (w: string) => w !== "" && w !== "*" && !w.includes("=") && !["sudo", "doas", "env"].includes(w);
      out.push(exactChoice("Only this exact command", target));
      // A chained or redirected command, or one that runs a script, only gets "exact" and "whole tool":
      // a pattern on its first word would also approve other commands that start the same way.
      if (words.length > 1 && plain(first) && !isCompound(target)) {
        const sub = words[1] ?? "";
        if (/^[A-Za-z][A-Za-z0-9_-]*$/.test(sub) && !["sudo", "doas", "env"].includes(sub) && `${first} ${sub} *` !== target.trim()) {
          out.push({ label: `${first} ${sub} …`, detail: `Any "${first} ${sub}" command`, resource: `${first} ${sub} *` });
        }
        if (!isInterpreter(first)) out.push({ label: `${first} …`, detail: `Any "${first}" command`, resource: `${first} *` });
      }
    } else {
      out.push(exactChoice(isPath(target) ? "Only this file" : "Only this one", target));
      // Kiro's terminal offers a folder only for writes.
      const dir = c.capability === "fs_write" ? parentFolder(target) : undefined;
      // Not for a file at the top of a drive: "/**" or "C:/**" would cover the whole disk, not a folder.
      const isRoot = dir === "/" || /^[a-z]:\/$/i.test(dir ?? "");
      if (dir && dir !== "." && !isRoot && !/[*?[\]{}!$]/.test(dir)) {
        out.push({
          label: "This folder and everything under it",
          detail: dir,
          resource: dir.endsWith("/") ? `${dir}**` : `${dir}/**`,
        });
      }
    }
  }
  out.push({ label: WHOLE[c.capability] ?? `Everything the ${c.capability} tool does`, detail: "The whole tool, any target", resource: "*" });
  return out;
}

const DURATION: Record<string, { label: string; detail: string }> = {
  session: { label: "This conversation", detail: "Forgotten when the conversation ends" },
  workspace: { label: "This workspace", detail: "Saved for this workspace folder" },
  user: { label: "Always, for you", detail: "Saved in your user settings" },
};

/** How long the rule can last, from the scopes Kiro offered for this ask, shortest first. */
export function durationChoices(c: ConsentRequest): DurationChoice[] {
  const order = Object.keys(DURATION);
  return order.filter((s) => c.scopes.includes(s)).map((scope) => ({ scope, ...DURATION[scope]! }));
}

export function consentAnswer(c: ConsentRequest, scope: string, resource: string): { kiro: { consent: ConsentAnswer } } {
  return {
    kiro: { consent: { capability: c.capability, scope, resource, ...(c.workspaceRoot ? { workspaceRoot: c.workspaceRoot } : {}) } },
  };
}
