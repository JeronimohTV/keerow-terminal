/** App shortcuts. Defaults match Windows Terminal. Keys use KeyboardEvent.code, so they work on any keyboard layout. */

export type Action =
  | "newTab"
  | "closePane"
  | "nextTab"
  | "prevTab"
  | "splitRight"
  | "splitDown"
  | "focusLeft"
  | "focusRight"
  | "focusUp"
  | "focusDown"
  | `tab${number}`
  | `profile${number}`;

export const DEFAULT_BINDINGS: Record<string, Action> = {
  "ctrl+shift+KeyT": "newTab",
  "ctrl+shift+KeyW": "closePane",
  "ctrl+Tab": "nextTab",
  "ctrl+shift+Tab": "prevTab",
  "alt+shift+Equal": "splitRight",
  "alt+shift+Minus": "splitDown",
  "alt+ArrowLeft": "focusLeft",
  "alt+ArrowRight": "focusRight",
  "alt+ArrowUp": "focusUp",
  "alt+ArrowDown": "focusDown",
};
for (let n = 1; n <= 9; n++) {
  DEFAULT_BINDINGS[`ctrl+alt+Digit${n}`] = `tab${n}`; // switch to tab n
  DEFAULT_BINDINGS[`ctrl+shift+Digit${n}`] = `profile${n}`; // new tab with profile n
}

export function chord(e: KeyboardEvent): string {
  return [e.ctrlKey && "ctrl", e.altKey && "alt", e.shiftKey && "shift", e.code].filter(Boolean).join("+");
}

/**
 * AltGr typing a character. Windows reports AltGr as Ctrl+Alt, so on German, Polish or Czech
 * layouts AltGr+7 (`{`) would otherwise look like the Ctrl+Alt+7 shortcut. Besides the AltGraph
 * modifier flag, a Ctrl+Alt key whose character isn't the key's own letter or digit is typing.
 */
export function isAltGrText(e: KeyboardEvent): boolean {
  if (e.getModifierState?.("AltGraph")) return true;
  if (!e.ctrlKey || !e.altKey || [...e.key].length !== 1) return false;
  const own = /^(?:Key|Digit)(.)$/.exec(e.code)?.[1];
  return own === undefined || e.key.toLowerCase() !== own.toLowerCase();
}

/** Human-readable label for a binding, e.g. "Ctrl+Shift+1". */
export function label(binding: string): string {
  return binding
    .split("+")
    .map((p) => p.replace(/^Key|^Digit/, "").replace(/^ctrl$/, "Ctrl").replace(/^alt$/, "Alt").replace(/^shift$/, "Shift"))
    .join("+");
}

/** Shortcuts shown under the welcome text, in display order. */
export const SHORTCUT_HINTS: { keys: string; action: string }[] = [
  { keys: "Ctrl+Shift+T", action: "New tab" },
  { keys: "Ctrl+Shift+1…9", action: "New tab with shell n" },
  { keys: "Ctrl+Shift+W", action: "Close pane" },
  { keys: "Ctrl+Tab", action: "Next tab" },
  { keys: "Ctrl+Alt+1…9", action: "Go to tab n" },
  { keys: "Alt+Shift+=", action: "Split right" },
  { keys: "Alt+Shift+-", action: "Split down" },
  { keys: "Alt+Arrows", action: "Move between panes" },
];
