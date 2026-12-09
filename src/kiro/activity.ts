/**
 * Side panel with Kiro's reasoning and tool calls, one collapsible entry each, and the
 * last turn's credits and time pinned at the bottom.
 *
 * The theme picks where it sits (`layout.activity.position`). When it's hidden the same
 * entries go inline into the conversation log instead, so nothing is lost.
 */

export type ActivityPosition = "right" | "left" | "hidden";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** A collapsed-by-default entry: "Name >" that opens to show its body. */
export function activityEntry(cls: string, title: string): { entry: HTMLDetailsElement; head: HTMLElement; body: HTMLElement } {
  const entry = document.createElement("details");
  entry.className = `act ${cls}`;
  const head = el("summary", "act-head");
  head.append(el("span", "act-title", title), el("span", "act-chevron", ">"));
  const body = el("div", "act-body");
  entry.append(head, body);
  return { entry, head, body };
}

export class ActivityPanel {
  readonly el: HTMLElement;
  private list: HTMLElement;
  /** Bottom of the panel: the session's credits, a divider, then the plan's usage. */
  private session: HTMLElement;
  private usage: HTMLElement;
  private empty: HTMLElement;
  private sessionCredits = 0;

  constructor(
    readonly position: ActivityPosition,
    /** Where entries go when the panel is hidden. */
    private inlineHost: HTMLElement,
  ) {
    this.el = el("aside", "kiro-side");
    this.el.dataset.position = position;
    this.list = el("div", "side-list");
    this.empty = el("div", "side-empty", "Reasoning and tool calls show here.");
    this.session = el("div", "side-session");
    this.usage = el("div", "side-usage", "Loading usage…");
    this.el.append(this.list, this.session, this.usage);
    this.reset();
  }

  /** Plan usage from Kiro, e.g. "1,881.65 / 5,000 credits". Null when Kiro couldn't say. */
  setUsage(usage: { used: number; limit: number } | null, reason?: string) {
    if (!usage) {
      this.usage.textContent = "Usage unavailable";
      this.usage.title = reason ?? "kiro-cli didn't return plan usage (signed out, or an older version).";
      return;
    }
    const fmt = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 2 });
    this.usage.textContent = `${fmt(usage.used)} / ${fmt(usage.limit)} credits`;
    this.usage.title = `Plan usage: ${((usage.used / usage.limit) * 100).toFixed(1)}% used`;
  }

  get shown() {
    return this.position !== "hidden";
  }

  private get host() {
    return this.shown ? this.list : this.inlineHost;
  }

  add(entry: HTMLElement) {
    this.empty.remove();
    this.host.append(entry);
    this.follow();
  }

  /**
   * End of a turn: this turn's credits and time go under its entries, then a divider.
   * The bottom of the panel keeps the session's running total.
   */
  turnDone(credits: number | null, seconds: number | null) {
    if (credits !== null) this.sessionCredits += credits;
    const turn = [credits !== null ? `${credits.toFixed(2)} credits` : null, seconds !== null ? `${seconds.toFixed(1)}s` : null]
      .filter(Boolean)
      .join(" · ");
    const session = `Session ${this.sessionCredits.toFixed(2)} credits`;
    if (this.shown) {
      this.empty.remove();
      if (turn) this.list.append(el("div", "side-turn-meta", turn));
      this.list.append(el("hr", "side-divider"));
      this.session.textContent = session;
      this.follow();
    } else {
      this.inlineHost.append(el("div", "turn-meta", `▸ ${[turn, session].filter(Boolean).join(" · ")}`));
    }
  }

  /** New or resumed conversation: clear entries and the session total. Plan usage stays. */
  reset() {
    this.sessionCredits = 0;
    this.list.replaceChildren(this.empty);
    this.session.textContent = "Session 0.00 credits";
  }

  /** Drop the oldest entries beyond `max`, so a long session doesn't keep every element alive. */
  prune(max: number) {
    while (this.list.childElementCount > max) this.list.firstElementChild!.remove();
  }

  /** Follow new entries only when already at (or near) the bottom. */
  follow(force = false) {
    const box = this.host;
    if (force || box.scrollHeight - box.scrollTop - box.clientHeight < 80) box.scrollTop = box.scrollHeight;
  }
}
