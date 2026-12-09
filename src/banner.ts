import { blocksToDots, isBlockArt } from "./mascot";
import { SHORTCUT_HINTS } from "./keybindings";
import type { Theme } from "./theme";
import ghost from "./themes/keerow-ghost.txt?raw";
import { el } from "./dom";

// Minimal markdown: **bold**, ==callout== (theme "callout" colour) and line breaks. Escapes everything else.
function renderWelcome(text: string) {
  const esc = text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return esc
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/==(.+?)==/g, '<span class="callout">$1</span>')
    .replace(/\n/g, "<br>");
}

/**
 * The keerow ghost, welcome text and shortcut hints. Build it once and reuse the element;
 * `dispose` stops the observer that keeps the shortcut separators tidy.
 */
export function buildBanner(theme: Theme): { el: HTMLElement; dispose: () => void } {
  const banner = el("section", "banner");

  const mascot = el("div", "mascot");
  mascot.setAttribute("aria-hidden", "true");
  const isDots = isBlockArt(ghost);
  mascot.textContent = isDots ? blocksToDots(ghost) : ghost.replace(/\n+$/, "");
  mascot.classList.toggle("dots", isDots);
  // Space Mono cells are 0.612em wide, so this font size makes each cell `dotSize` px wide.
  mascot.style.setProperty("--dot-size", `${theme.layout.mascot.dotSize}px`);
  banner.append(mascot);

  if (theme.layout.welcome.show) {
    const welcome = el("p", "welcome");
    welcome.innerHTML = renderWelcome(theme.layout.welcome.text);
    banner.append(welcome);
  }

  // Shortcut hints on one line, split by "|", wrapping with the window.
  const shortcuts = el("p", "shortcuts");
  shortcuts.append(
    ...SHORTCUT_HINTS.map(({ keys, action }) => {
      const item = el("span", "sc");
      item.append(el("span", "sep", "|"), el("kbd", "", keys), ` ${action}`);
      return item;
    }),
  );
  // Hide the "|" on the first item of each wrapped line so no line starts with one.
  const observer = new ResizeObserver(() => {
    let top = -1;
    for (const item of shortcuts.children as HTMLCollectionOf<HTMLElement>) {
      item.classList.toggle("line-start", item.offsetTop !== top);
      top = item.offsetTop;
    }
  });
  observer.observe(shortcuts);
  banner.append(shortcuts);
  return { el: banner, dispose: () => observer.disconnect() };
}

/** Kiro CLI's own welcome lines, minus its ghost art, so it's clear you're in Kiro CLI. */
export function buildKiroHeader(engine: "v2" | "v3"): HTMLElement {
  const header = el("section", "kiro-header");
  header.append(el("div", "kh-title", `Welcome to Kiro CLI ${engine.toUpperCase()}`));
  const learn = el("div", "kh-line");
  const docs = `https://kiro.dev/docs/cli/${engine}/`;
  const link = el("a", "md-link", docs);
  link.href = docs;
  learn.append("Learn more: ", link);
  header.append(learn);
  if (engine === "v3") {
    const v2 = el("div", "kh-line");
    v2.append(el("kbd", "", "kiro-cli --v2"), "   Launch the previous experience instead");
    header.append(v2);
  }
  return header;
}
