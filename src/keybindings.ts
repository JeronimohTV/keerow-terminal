/**
 * App shortcuts. Defaults match Windows Terminal. Keys use KeyboardEvent.code, so a shortcut stays on
 * the same physical key whatever the layout. One exception: Windows reports AltGr as Ctrl+Alt, so on
 * layouts where AltGr+digit types a character (German, Czech, AZERTY, ...), Ctrl+Alt+that digit types
 * it instead of switching tabs (see isAltGrText).
 */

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
/**
 * Linux desktops often keep Ctrl+Alt+digit for themselves (it never reaches the app), so there
 * "go to tab n" is also on Alt+n, as in GNOME Terminal, Konsole and Tilix. It comes first, so the
 * welcome hints show it. Ctrl+Alt+n stays, for desktops that don't take it.
 */
const ON_LINUX = /linux/i.test(navigator.userAgent) && !/android/i.test(navigator.userAgent);

for (let n = 1; n <= 9; n++) {
  if (ON_LINUX) DEFAULT_BINDINGS[`alt+Digit${n}`] = `tab${n}`;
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

/** What a KeyboardEvent.code prints as in a label, where that differs from the code itself. */
const KEY_NAMES: Record<string, string> = { ctrl: "Ctrl", alt: "Alt", shift: "Shift", Equal: "=", Minus: "-", ArrowLeft: "Left", ArrowRight: "Right", ArrowUp: "Up", ArrowDown: "Down" };

/** Human-readable label for a binding, e.g. "Ctrl+Shift+1" or "Alt+Shift+=". */
export function label(binding: string): string {
  return binding
    .split("+")
    .map((p) => KEY_NAMES[p] ?? p.replace(/^Key|^Digit/, ""))
    .join("+");
}

/** The binding for an action, e.g. "ctrl+shift+KeyT" for "newTab". */
export const bindingFor = (action: Action) => Object.entries(DEFAULT_BINDINGS).find(([, a]) => a === action)?.[0];

/** One hint: a single action, the 1–9 range of a numbered action, or the four focus arrows. */
type Hint = { action: Action; text: string } | { numbered: "tab" | "profile"; text: string } | { arrows: true; text: string };

const HINTS: Hint[] = [
  { action: "newTab", text: "New tab" },
  { numbered: "profile", text: "New tab with shell n" },
  { action: "closePane", text: "Close pane" },
  { action: "nextTab", text: "Next tab" },
  { action: "prevTab", text: "Previous tab" },
  { numbered: "tab", text: "Go to tab n" },
  { action: "splitRight", text: "Split right" },
  { action: "splitDown", text: "Split down" },
  { arrows: true, text: "Move between panes" },
];

/**
 * Shortcuts shown under the welcome text, in display order. The keys are read from
 * DEFAULT_BINDINGS, so a changed binding changes its hint, and a hint whose action has no
 * binding is left out.
 */
export const SHORTCUT_HINTS: { keys: string; action: string }[] = HINTS.flatMap((h) => {
  let keys: string | undefined;
  if ("action" in h) {
    const b = bindingFor(h.action);
    keys = b && label(b);
  } else if ("numbered" in h) {
    const b = bindingFor(`${h.numbered}1`);
    keys = b && `${label(b).replace(/1$/, "")}1…9`;
  } else {
    const b = bindingFor("focusLeft");
    keys = b && `${label(b).replace(/Left$/, "")}Arrows`;
  }
  return keys ? [{ keys, action: h.text }] : [];
});
