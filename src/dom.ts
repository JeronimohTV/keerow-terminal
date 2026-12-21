/** Small DOM helpers shared by the panes and panels. */

/** A new element with a class name and, optionally, its text (set as text, never as HTML). */
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/**
 * Characters that change what text looks like without being visible: control codes (a carriage
 * return can overwrite what was shown), bidi overrides (U+202E draws text backwards), zero-width
 * characters and invisible tag characters. Tab and newline are normal and not matched.
 */
const HIDDEN = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB\u{E0000}-\u{E007F}]/gu;

/**
 * Adds `text` to `parent` with every hidden character shown as a marker like `‹U+202E›`, so what
 * the reader sees is what is really there. Used wherever the user decides based on the text.
 */
export function appendMarked(parent: HTMLElement, text: string) {
  let last = 0;
  for (const m of text.matchAll(HIDDEN)) {
    if (m.index > last) parent.append(text.slice(last, m.index));
    const code = m[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    const mark = el("span", "hidden-char", `\u2039U+${code}\u203A`);
    mark.title = "A hidden character: it isn't drawn, or changes how the text is drawn";
    parent.append(mark);
    last = m.index + m[0].length;
  }
  if (last < text.length) parent.append(text.slice(last));
}

/** Like `el`, but the text shows its hidden characters (see `appendMarked`). */
export function elMarked<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text: string) {
  const e = el(tag, cls);
  appendMarked(e, text);
  return e;
}
