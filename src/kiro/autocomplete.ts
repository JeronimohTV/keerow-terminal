/** Slash command menu shown above the Kiro input while the first word starts with "/". */

export interface MenuEntry {
  name: string;
  args?: string;
  description: string;
  /** "kiro" for commands Kiro advertises (agents, steering, prompts). */
  source: "builtin" | "kiro";
  available: boolean;
}

export class SlashMenu {
  readonly el = document.createElement("div");
  private matches: MenuEntry[] = [];
  private index = 0;
  /** The command-name text the matches were built for. */
  private query = "";
  /** The user moved the highlight with the arrow keys since the last change to the query. */
  private navigated = false;

  constructor(
    private entries: () => MenuEntry[],
    private onPick: (entry: MenuEntry) => void,
  ) {
    this.el.className = "slash-menu";
    this.el.hidden = true;
  }

  get open() {
    return !this.el.hidden;
  }

  /** Re-filter for the current input. Shows only while typing the command name itself. */
  update(input: string) {
    const m = input.match(/^\/(\S*)$/);
    if (!m) return this.close();
    const q = m[1].toLowerCase();
    const all = this.entries();
    const starts = all.filter((e) => e.name.toLowerCase().startsWith(q));
    const contains = all.filter((e) => !starts.includes(e) && e.name.toLowerCase().includes(q));
    this.matches = [...starts, ...contains];
    if (!this.matches.length) return this.close();
    // A new query starts from the top match, so Enter can't pick a row the user never chose.
    if (q !== this.query) {
      this.query = q;
      this.index = 0;
      this.navigated = false;
    }
    this.index = Math.min(this.index, this.matches.length - 1);
    this.render();
    this.el.hidden = false;
  }

  close() {
    this.el.hidden = true;
    this.index = 0;
    this.query = "";
    this.navigated = false;
  }

  /** Arrow keys, Tab and Enter while open. Returns true if the key was handled. */
  handleKey(e: KeyboardEvent): boolean {
    if (!this.open) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const step = e.key === "ArrowDown" ? 1 : -1;
      this.index = (this.index + step + this.matches.length) % this.matches.length;
      this.navigated = true;
      this.render();
      return true;
    }
    // Enter on a command typed out in full runs it (the pane submits it), unless the user arrowed
    // to another row. Tab always fills in the highlighted command.
    if (e.key === "Enter" && !e.shiftKey && !this.navigated && this.matches.some((m) => m.name.toLowerCase() === this.query)) {
      this.close();
      return false;
    }
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
      this.onPick(this.matches[this.index]);
      return true;
    }
    if (e.key === "Escape") {
      this.close();
      return true;
    }
    return false;
  }

  private render() {
    this.el.replaceChildren(
      ...this.matches.map((entry, i) => {
        const row = document.createElement("div");
        row.className = `slash-item${i === this.index ? " selected" : ""}${entry.available ? "" : " unavailable"}`;
        const name = document.createElement("span");
        name.className = "slash-name";
        name.textContent = `/${entry.name}`;
        const args = document.createElement("span");
        args.className = "slash-args";
        args.textContent = entry.args ?? "";
        const desc = document.createElement("span");
        desc.className = "slash-desc";
        desc.textContent = entry.available ? entry.description : `${entry.description} · not available yet`;
        const tag = document.createElement("span");
        tag.className = "slash-tag";
        tag.textContent = entry.source === "kiro" ? "kiro" : "";
        row.append(name, args, desc, tag);
        row.addEventListener("mousedown", (ev) => {
          ev.preventDefault(); // keep focus in the input
          this.onPick(entry);
        });
        return row;
      }),
    );
    (this.el.children[this.index] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" });
  }
}
