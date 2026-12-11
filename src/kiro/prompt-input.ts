/**
 * Editor behaviour for the Kiro prompt, on top of the plain textarea (which already gives
 * multi-line input with Shift+Enter, undo, selection and word jumps):
 * - Up on the first line and Down on the last line walk through earlier prompts, kept across sessions.
 * - Brackets and quotes close themselves, wrap a selection, and are typed over or deleted as a pair.
 * - Tab and Shift+Tab indent and outdent the current line or every selected line.
 *
 * Every change goes through execCommand("insertText"), so it lands in the textarea's own undo
 * history (Ctrl+Z undoes it) and fires the usual input event.
 */

import { isAltGrText } from "../keybindings";

const HISTORY_KEY = "keerow.promptHistory";
const MAX_HISTORY = 200;
const INDENT = "  ";
const PAIRS: Record<string, string> = { "(": ")", "[": "]", "{": "}", '"': '"', "'": "'", "`": "`" };
const CLOSERS = new Set([")", "]", "}", '"', "'", "`"]);
const QUOTES = new Set(['"', "'", "`"]);

/** Earlier prompts, oldest first, from this PC's app storage. */
function loadHistory(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter((s) => typeof s === "string").slice(-MAX_HISTORY) : [];
  } catch {
    return [];
  }
}

/** Bumped when the history is cleared, so every pane's editor drops its copy, not just the one that cleared it. */
let historyEpoch = 0;

export class PromptEditor {
  private history = loadHistory();
  private epoch = historyEpoch;
  /** -1 while editing the draft; otherwise how many steps back into the history (0 = newest). */
  private index = -1;
  /** What was in the box before the first Up, restored by Down past the newest entry. */
  private draft = "";

  constructor(
    private input: HTMLTextAreaElement,
    /** Called after a history step replaced the text (the pane closes the slash menu it may have opened). */
    private onRecall: () => void = () => {},
  ) {}

  /** Store a sent prompt. Repeating the previous prompt doesn't add a second copy. */
  remember(text: string) {
    this.syncCleared();
    const entry = text.trimEnd();
    this.index = -1;
    this.draft = "";
    // Another Kiro pane may have saved prompts since this one loaded; start from what's stored so they aren't overwritten.
    const stored = loadHistory();
    if (stored.length) this.history = stored;
    if (!entry.trim() || this.history[this.history.length - 1] === entry) return;
    this.history.push(entry);
    if (this.history.length > MAX_HISTORY) this.history.splice(0, this.history.length - MAX_HISTORY);
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(this.history));
    } catch {
      // Storage full or unavailable: history still works for this session.
    }
  }

  /** Forget every stored prompt. */
  clearHistory() {
    historyEpoch++;
    this.syncCleared();
    localStorage.removeItem(HISTORY_KEY);
  }

  private syncCleared() {
    if (this.epoch === historyEpoch) return;
    this.epoch = historyEpoch;
    this.history = [];
    this.index = -1;
    this.draft = "";
  }

  /** Handle a keydown on the input. True when it acted, so the caller prevents the default. */
  handleKey(e: KeyboardEvent): boolean {
    if (e.isComposing) return false; // an IME is building a character
    const plain = !e.ctrlKey && !e.altKey && !e.metaKey;
    if (plain && !e.shiftKey && e.key === "ArrowUp" && this.caretOnFirstLine()) return this.step(1);
    if (plain && !e.shiftKey && e.key === "ArrowDown" && this.index >= 0 && this.caretOnLastLine()) return this.step(-1);
    if (plain && e.key === "Tab") return this.indent(e.shiftKey);
    if (plain && !e.shiftKey && e.key === "Backspace") return this.deletePair();
    if ([...e.key].length === 1 && (plain || isAltGrText(e))) return this.typeChar(e.key);
    return false;
  }

  // ── History ──

  /** True when the caret sits on the top row as drawn, so Up has nowhere to go in the text. */
  private caretOnFirstLine() {
    const { selectionStart: s, selectionEnd: end, value } = this.input;
    if (s !== end) return false;
    const before = value.slice(0, s);
    return !before.includes("\n") && this.visualRows(before) === 1;
  }

  /** True when the caret sits on the bottom row as drawn, so Down has nowhere to go in the text. */
  private caretOnLastLine() {
    const { selectionStart: s, selectionEnd: end, value } = this.input;
    if (s !== end) return false;
    return !value.slice(end).includes("\n") && this.visualRows(value.slice(0, s)) === this.visualRows(value);
  }

  /** How many rows `text` takes in the box once long lines wrap, measured in a hidden copy of it. */
  private visualRows(text: string): number {
    const cs = getComputedStyle(this.input);
    const probe = document.createElement("div");
    probe.style.cssText = "position:absolute;visibility:hidden;left:-9999px;top:0;white-space:pre-wrap;overflow-wrap:break-word;";
    for (const p of ["fontFamily", "fontSize", "fontWeight", "letterSpacing", "lineHeight", "tabSize", "wordBreak", "boxSizing", "paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"] as const) {
      probe.style[p] = cs[p];
    }
    probe.style.width = `${this.input.clientWidth + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth)}px`;
    document.body.append(probe);
    probe.textContent = "x";
    const row = probe.offsetHeight || 1;
    probe.textContent = `${text}\u200b`; // the extra character makes a trailing newline count as a row
    const rows = Math.max(1, Math.round(probe.offsetHeight / row));
    probe.remove();
    return rows;
  }

  /** One step back (1) or forward (-1). Going past the oldest entry stays put. */
  private step(dir: 1 | -1): boolean {
    this.syncCleared();
    if (!this.history.length) return false;
    const next = this.index + dir;
    if (next >= this.history.length) return true;
    if (this.index === -1) this.draft = this.input.value;
    this.index = next;
    this.replaceAll(next === -1 ? this.draft : this.history[this.history.length - 1 - next]);
    this.onRecall();
    return true;
  }

  private replaceAll(text: string) {
    this.input.focus();
    this.input.select();
    if (text) document.execCommand("insertText", false, text);
    else document.execCommand("delete");
    this.input.setSelectionRange(text.length, text.length);
  }

  // ── Brackets and quotes ──

  private typeChar(ch: string): boolean {
    const { selectionStart: s, selectionEnd: end, value } = this.input;
    const next = value[s] ?? "";
    // Typing the closer that's already next to the caret steps over it instead of doubling it.
    if (s === end && CLOSERS.has(ch) && next === ch) {
      this.input.setSelectionRange(s + 1, s + 1);
      return true;
    }
    const close = PAIRS[ch];
    if (!close) return false;
    if (s !== end) {
      // Wrap the selection, and keep it selected inside the pair.
      document.execCommand("insertText", false, ch + value.slice(s, end) + close);
      this.input.setSelectionRange(s + 1, end + 1);
      return true;
    }
    const prev = value[s - 1] ?? "";
    // A quote straight after a letter or digit is an apostrophe or a closing quote (don't, "word"), not an opener.
    if (QUOTES.has(ch) && /[\p{L}\p{N}_]/u.test(prev)) return false;
    // Same for a quote straight after the same quote: ``` and """ stay three, not four.
    if (QUOTES.has(ch) && prev === ch) return false;
    // Only pair up before a space, the end, or another closer, so typing in front of a word stays plain.
    if (next && !/\s/.test(next) && !CLOSERS.has(next)) return false;
    document.execCommand("insertText", false, ch + close);
    this.input.setSelectionRange(s + 1, s + 1);
    return true;
  }

  /** Backspace between an empty pair, like ( | ), deletes both halves. */
  private deletePair(): boolean {
    const { selectionStart: s, selectionEnd: end, value } = this.input;
    if (s !== end || s === 0 || PAIRS[value[s - 1]] !== value[s]) return false;
    this.input.setSelectionRange(s - 1, s + 1);
    document.execCommand("delete");
    return true;
  }

  // ── Indent ──

  private indent(outdent: boolean): boolean {
    const { selectionStart: s, selectionEnd: end, value } = this.input;
    if (!outdent && s === end) {
      document.execCommand("insertText", false, INDENT);
      return true;
    }
    // Whole lines from the one holding the selection start to the one holding its end.
    // (At s = 0, lastIndexOf would find a newline at 0 itself and skip the first line.)
    const from = s === 0 ? 0 : value.lastIndexOf("\n", s - 1) + 1;
    const lineEnd = value.indexOf("\n", end > s && value[end - 1] === "\n" ? end - 1 : end);
    const to = lineEnd === -1 ? value.length : lineEnd;
    const lines = value.slice(from, to).split("\n");
    let firstShift = 0;
    let total = 0;
    const changed = lines.map((line, i) => {
      if (!outdent) {
        if (i === 0) firstShift = INDENT.length;
        total += INDENT.length;
        return INDENT + line;
      }
      const cut = line.match(/^ {1,2}|^\t/)?.[0].length ?? 0;
      if (i === 0) firstShift = -cut;
      total -= cut;
      return line.slice(cut);
    });
    if (total === 0) return true; // nothing to outdent; still keep Tab in the box
    this.input.setSelectionRange(from, to);
    document.execCommand("insertText", false, changed.join("\n"));
    // Keep the same text selected (or the caret on the same character) after the shift. A
    // selection that started at a line start keeps starting there, so it takes in the new indent.
    const newStart = s !== end && s === from ? from : Math.max(from, s + firstShift);
    this.input.setSelectionRange(newStart, s === end ? newStart : end + total);
    return true;
  }
}
