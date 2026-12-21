import { lineDiff, splitLines, trimContext } from "./diff";
import { appendMarked, el, elMarked } from "../dom";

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

const MAX_PREVIEW_LINES = 40;

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
/** The first of `keys` whose value in `input` is a string, with its key. */
const pickStr = (input: Record<string, unknown>, keys: string[]): [string, string] | undefined => {
  for (const k of keys) if (typeof input[k] === "string") return [k, input[k] as string];
  return undefined;
};

function diffBlock(oldText: string, newText: string): HTMLElement {
  const pre = el("pre", "td-diff");
  const lines = oldText ? trimContext(lineDiff(oldText, newText)) : splitLines(newText).map((text) => ({ op: "+" as const, text }));
  const shown = lines.slice(0, MAX_PREVIEW_LINES * 3);
  for (const l of shown) {
    const row = el("span", `td-line ${l.op === "+" ? "add" : l.op === "-" ? "del" : l.op === "…" ? "skip" : "ctx"}`);
    appendMarked(row, l.op === "…" ? `  ⋯ ${l.text}` : `${l.op} ${l.text}`);
    pre.append(row);
  }
  if (lines.length > shown.length) pre.append(el("span", "td-line skip", `  ⋯ ${lines.length - shown.length} more lines`));
  return pre;
}

/** Everything useful to know before approving: kind, command, paths and the change itself. */
export function renderToolDetails(info: ToolInfo): HTMLElement {
  const box = el("div", "tool-details");
  const input = info.rawInput ?? {};
  /** Input keys the card draws itself; only these are left out of "Other inputs". */
  const shown = new Set<string>();

  if (info.kind) box.append(el("div", "td-kind", KIND_LABEL[info.kind] ?? info.kind));

  const command = str(input.command);
  if (command) {
    shown.add("command");
    const cwd = str(input.cwd);
    if (cwd) {
      shown.add("cwd");
      box.append(elMarked("div", "td-path", `in ${cwd}`));
    }
    box.append(elMarked("pre", "td-command", command));
  }

  const paths = new Set<string>();
  for (const loc of info.locations ?? []) paths.add(loc.line ? `${loc.path}:${loc.line}` : loc.path);
  for (const key of ["path", "file_path", "filePath"]) {
    if (str(input[key])) {
      paths.add(str(input[key])!);
      shown.add(key);
    }
  }
  for (const p of paths) box.append(elMarked("div", "td-path", p));

  // The change: Kiro's own diff if it sent one, otherwise from the tool's input.
  const diff = info.content?.find((c) => c?.type === "diff");
  const oldPick = pickStr(input, ["oldStr", "old_str", "oldText"]);
  const newPick = pickStr(input, ["newStr", "new_str", "newText"]);
  const writtenPick = pickStr(input, ["text", "content"]);
  if (diff && typeof diff.newText === "string") {
    box.append(diffBlock(diff.oldText ?? "", diff.newText));
    // Kiro's diff stands for the change, so the input's own copy of it isn't repeated.
    for (const p of [oldPick, newPick, writtenPick]) if (p) shown.add(p[0]);
  } else if (newPick) {
    box.append(diffBlock(oldPick?.[1] ?? "", newPick[1]));
    shown.add(newPick[0]);
    if (oldPick) shown.add(oldPick[0]);
  } else if (writtenPick) {
    box.append(diffBlock("", writtenPick[1]));
    shown.add(writtenPick[0]);
  }

  // Anything else the tool was given, so nothing is hidden.
  const rest = Object.entries(input).filter(([k]) => !shown.has(k));
  if (rest.length) {
    const more = document.createElement("details");
    more.className = "td-more";
    more.append(el("summary", "", `Other inputs (${rest.length})`));
    const pre = elMarked("pre", "td-json", JSON.stringify(Object.fromEntries(rest), null, 2));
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
 * Kiro sometimes sends a path as a `file:///C:/My%20Dir/a.ts` URI. Turn it into a plain path
 * (`C:/My Dir/a.ts`, or `//host/share/a.ts` for a UNC one); anything else is returned as it came.
 */
export function uriToPath(p: string): string {
  if (!/^file:\/\//i.test(p)) return p;
  let rest = p.replace(/^file:\/\//i, "");
  try {
    rest = decodeURIComponent(rest);
  } catch {
    // A stray "%" that isn't a code: keep the text as sent.
  }
  if (/^\/[a-z]:/i.test(rest)) return rest.slice(1); // file:///C:/x → C:/x (also file:///d%3A/x)
  return rest.startsWith("/") ? rest : `//${rest}`; // file://host/share → //host/share
}

/**
 * The file a finished tool call changed, if it changed one: from Kiro's diff when it sent one,
 * otherwise from the tool's input. Line counts come from the same diff the cards show.
 */
export function fileChange(info: ToolInfo): FileChange | null {
  const input = info.rawInput ?? {};
  const diff = info.content?.find((c) => c?.type === "diff");
  const raw = str(diff?.path) ?? info.locations?.[0]?.path ?? str(input.path) ?? str(input.file_path) ?? str(input.filePath);
  if (!raw) return null;
  const path = uriToPath(raw);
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
