/** Small DOM helpers shared by the panes and panels. */

/** A new element with a class name and, optionally, its text (set as text, never as HTML). */
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
