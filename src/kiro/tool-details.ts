import { lineDiff, splitLines, trimContext } from "./diff";

/**
 * What Kiro has told us about one tool call. Kiro's permission request only carries the id and
 * title, so the details come from the `tool_call` / `tool_call_update` messages sent just before it.
 */
export interface ToolInfo {
  toolCallId: string;
  title?: string;
  kind?: string;
  rawInput?: Record<string, unknown>;
  content?: any[];
  locations?: { path: string; line?: number }[];
  rawOutput?: unknown;
}

export function mergeToolInfo(prev: ToolInfo | undefined, u: any): ToolInfo {
  return {
    toolCallId: u.toolCallId,
    title: u.title ?? prev?.title,
    kind: u.kind ?? prev?.kind,
    rawInput: u.rawInput ?? prev?.rawInput,
    content: u.content ?? prev?.content,
    locations: u.locations ?? prev?.locations,
    rawOutput: u.rawOutput ?? prev?.rawOutput,
  };
}

const KIND_LABEL: Record<string, string> = {
  edit: "Edit file",
  delete: "Delete",
  move: "Move",
  execute: "Run command",
  read: "Read",
  search: "Search",
  fetch: "Fetch",
  think: "Think",
};

/** Input fields shown elsewhere on the card (or too noisy to list). */
const SHOWN_FIELDS = new Set(["command", "path", "file_path", "filePath", "text", "content", "oldStr", "newStr", "old_str", "new_str", "oldText", "newText", "cwd"]);
const MAX_PREVIEW_LINES = 40;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

function diffBlock(oldText: string, newText: string): HTMLElement {
  const pre = el("pre", "td-diff");
  const lines = oldText ? trimContext(lineDiff(oldText, newText)) : splitLines(newText).map((text) => ({ op: "+" as const, text }));
  const shown = lines.slice(0, MAX_PREVIEW_LINES * 3);
  for (const l of shown) {
    const row = el("span", `td-line ${l.op === "+" ? "add" : l.op === "-" ? "del" : l.op === "…" ? "skip" : "ctx"}`);
    row.textContent = l.op === "…" ? `  ⋯ ${l.text}` : `${l.op} ${l.text}`;
    pre.append(row);
  }
  if (lines.length > shown.length) pre.append(el("span", "td-line skip", `  ⋯ ${lines.length - shown.length} more lines`));
  return pre;
}

/** Everything useful to know before approving: kind, command, paths and the change itself. */
export function renderToolDetails(info: ToolInfo): HTMLElement {
  const box = el("div", "tool-details");
  const input = info.rawInput ?? {};

  if (info.kind) box.append(el("div", "td-kind", KIND_LABEL[info.kind] ?? info.kind));

  const command = str(input.command);
  if (command) {
    const cwd = str(input.cwd);
    if (cwd) box.append(el("div", "td-path", `in ${cwd}`));
    box.append(el("pre", "td-command", command));
  }

  const paths = new Set<string>();
  for (const loc of info.locations ?? []) paths.add(loc.line ? `${loc.path}:${loc.line}` : loc.path);
  for (const key of ["path", "file_path", "filePath"]) if (str(input[key])) paths.add(str(input[key])!);
  for (const p of paths) box.append(el("div", "td-path", p));

  // The change: Kiro's own diff if it sent one, otherwise from the tool's input.
  const diff = info.content?.find((c) => c?.type === "diff");
  const oldStr = str(input.oldStr) ?? str(input.old_str) ?? str(input.oldText);
  const newStr = str(input.newStr) ?? str(input.new_str) ?? str(input.newText);
  const written = str(input.text) ?? str(input.content);
  if (diff && typeof diff.newText === "string") box.append(diffBlock(diff.oldText ?? "", diff.newText));
  else if (newStr !== undefined) box.append(diffBlock(oldStr ?? "", newStr));
  else if (written !== undefined) box.append(diffBlock("", written));

  // Anything else the tool was given, so nothing is hidden.
  const rest = Object.entries(input).filter(([k]) => !SHOWN_FIELDS.has(k));
  if (rest.length) {
    const more = document.createElement("details");
    more.className = "td-more";
    more.append(el("summary", "", `Other inputs (${rest.length})`));
    const pre = el("pre", "td-json", JSON.stringify(Object.fromEntries(rest), null, 2));
    more.append(pre);
    box.append(more);
  }
  return box;
}

const MAX_OUTPUT_LINES = 200;

export interface FileChange {
  path: string;
  change: "created" | "edited" | "deleted" | "moved";
  added: number;
  removed: number;
}

/**
 * The file a finished tool call changed, if it changed one: from Kiro's diff when it sent one,
 * otherwise from the tool's input. Line counts come from the same diff the cards show.
 */
export function fileChange(info: ToolInfo): FileChange | null {
  const input = info.rawInput ?? {};
  const diff = info.content?.find((c) => c?.type === "diff");
  const path = str(diff?.path) ?? info.locations?.[0]?.path ?? str(input.path) ?? str(input.file_path) ?? str(input.filePath);
  if (!path) return null;
  if (info.kind === "delete") return { path, change: "deleted", added: 0, removed: 0 };
  if (info.kind === "move") return { path, change: "moved", added: 0, removed: 0 };
  const oldStr = str(input.oldStr) ?? str(input.old_str) ?? str(input.oldText);
  const newStr = str(input.newStr) ?? str(input.new_str) ?? str(input.newText);
  const written = str(input.text) ?? str(input.content);
  let before: string | undefined;
  let after: string | undefined;
  if (diff && typeof diff.newText === "string") [before, after] = [diff.oldText ?? "", diff.newText];
  else if (newStr !== undefined) [before, after] = [oldStr ?? "", newStr];
  else if (written !== undefined) [before, after] = ["", written];
  // A tool that merely takes a path and some text (a search, a command) isn't a file change.
  if (!diff && info.kind && info.kind !== "edit") return null;
  if (after === undefined) return info.kind === "edit" ? { path, change: "edited", added: 0, removed: 0 } : null;
  const lines = lineDiff(before ?? "", after);
  const created = !before && (diff ? diff.oldText == null : written !== undefined);
  return {
    path,
    change: created ? "created" : "edited",
    added: lines.filter((l) => l.op === "+").length,
    removed: lines.filter((l) => l.op === "-").length,
  };
}

/** The tool's result as text: ACP content blocks first, then Kiro's raw output. */
function outputText(info: ToolInfo): string | null {
  const texts = (info.content ?? [])
    .filter((c) => c?.type === "content" && c.content?.type === "text" && typeof c.content.text === "string")
    .map((c) => c.content.text as string);
  if (texts.length) return texts.join("\n");
  const raw = info.rawOutput;
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "string") return raw;
  return JSON.stringify(raw, null, 2);
}

/** Expanded view of a tool line in the log: what it was given, what it changed and what came back. */
export function renderToolCall(info: ToolInfo): HTMLElement {
  const box = renderToolDetails(info);
  box.classList.add("tool-expanded");
  const text = outputText(info);
  if (text !== null) {
    box.append(el("div", "td-kind", "Output"));
    const lines = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
    const pre = el("pre", "td-output", lines.slice(0, MAX_OUTPUT_LINES).join("\n"));
    if (lines.length > MAX_OUTPUT_LINES) pre.append(el("span", "td-line skip", `\n  ⋯ ${lines.length - MAX_OUTPUT_LINES} more lines`));
    box.append(pre);
  }
  if (!box.childElementCount) box.append(el("div", "td-kind", "Kiro sent no details for this tool call."));
  return box;
}
