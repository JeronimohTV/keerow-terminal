import type { ToolInfo } from "./tool-details";

/**
 * Spotting that Kiro is working in a folder other than the pane's own, so the pane can offer to
 * switch to it. Pure helpers only; the pane keeps the counts and shows the card.
 */

/** Tool kinds that change files. Anything else that names a path (read, search, ...) counts as a read. */
const WRITE_KINDS = new Set(["edit", "delete", "move"]);

/** Reads needed in one project before it's offered. A single write is enough on its own. */
export const READS_NEEDED = 2;

/** A Windows path: a drive letter or a `\\server` share. Those compare without regard to case. */
const WINDOWS_PATH = /^(?:[a-z]:[\\/]|[\\/][\\/])/i;
/** A Linux or macOS path: one leading slash (two would be a network share). */
const POSIX_PATH = /^\/(?!\/)/;
const ABSOLUTE = (p: string) => WINDOWS_PATH.test(p) || POSIX_PATH.test(p);

/** Kiro's own config and scratch space: it reads these all the time, and they aren't places to work. */
const IGNORED_SEGMENTS = ["appdata", "node_modules", ".git", ".cache", ".config", ".local"];
/** System folders on Linux: tools read these all the time, and none is a project. */
const SYSTEM_FOLDER = /^\/(?:usr|bin|sbin|lib|lib32|lib64|etc|proc|sys|dev|run|boot|snap)(\/|$)/;
/** The user-level `.kiro` folder (steering, settings). A project's own `.kiro` folder is fine: it marks the project. */
const USER_KIRO = /^(?:[a-z]:\/users\/[^/]+|\/home\/[^/]+|\/users\/[^/]+|\/root)\/\.kiro(\/|$)/i;

export function isWrite(info: ToolInfo): boolean {
  return WRITE_KINDS.has(info.kind ?? "");
}

/** Forward slashes, no trailing slash. Lower-cased only for Windows paths: Linux file names are case-sensitive. */
export const pathKey = (p: string) => (WINDOWS_PATH.test(p) ? p.replace(/\\/g, "/").toLowerCase() : p).replace(/\/+$/, "");

export function isInside(path: string, folder: string): boolean {
  const p = pathKey(path);
  const f = pathKey(folder);
  return p === f || p.startsWith(f + "/");
}

/**
 * Absolute paths written inside a shell command, quoted or not (`Get-ChildItem "D:\My Dir"`, `cat D:/x/a.md`,
 * `cat /home/me/a.md`).
 * A path with a wildcard stops at the folder before it. Unquoted paths end at the first space.
 */
export function commandPaths(command: string): string[] {
  const out = new Set<string>();
  const add = (raw: string) => {
    let p = raw.replace(/[),;.]+$/, "");
    const wild = p.search(/[*?]/);
    if (wild !== -1) p = p.slice(0, Math.max(p.lastIndexOf("\\", wild), p.lastIndexOf("/", wild)));
    if (/^[a-z]:[\\/]./i.test(p) || /^\/[^/]/.test(p)) out.add(p);
  };
  for (const m of command.matchAll(/(["'])([a-z]:[\\/][^"'\r\n]*?)\1/gi)) add(m[2]!);
  for (const m of command.matchAll(/(?<![\w"'])[a-z]:[\\/][^\s"'|;&<>]*/gi)) add(m[0]);
  // Linux paths: not the second slash of a URL (`http://x`), not part of a longer word or a relative path.
  for (const m of command.matchAll(/(["'])(\/[^"'\r\n]*?)\1/g)) add(m[2]!);
  for (const m of command.matchAll(/(?<![\w"'.:~$\/\\-])\/[^\s"'|;&<>]*/g)) add(m[0]);
  return [...out];
}

/** Every path a tool call names, as written by Kiro. */
export function toolPaths(info: ToolInfo): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => typeof v === "string" && v && out.add(v);
  for (const l of info.locations ?? []) add(l?.path);
  const input = (info.rawInput ?? {}) as Record<string, unknown>;
  for (const k of ["path", "file_path", "filePath"]) add(input[k]);
  if (Array.isArray(input.paths)) input.paths.forEach(add);
  // A shell call names its folder in `cwd` and its files in the command text.
  add(input.cwd);
  if (typeof input.command === "string") commandPaths(input.command).forEach(add);
  for (const c of info.content ?? []) if (c?.type === "diff") add(c.path);
  return [...out];
}

/**
 * Paths a tool call touched that are absolute, outside `cwd`, and worth a suggestion.
 * Relative paths are resolved by Kiro against `cwd`, so they are always inside it.
 */
export function outsidePaths(info: ToolInfo, cwd: string): string[] {
  return toolPaths(info).filter((p) => {
    if (!ABSOLUTE(p) || p.startsWith("\\\\") || p.startsWith("//")) return false; // network shares aren't followed
    if (cwd && isInside(p, cwd)) return false;
    const s = pathKey(p);
    return !USER_KIRO.test(s) && !SYSTEM_FOLDER.test(s) && !s.split("/").some((seg) => IGNORED_SEGMENTS.includes(seg.toLowerCase()));
  });
}
