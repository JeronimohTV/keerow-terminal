import type { KiroState } from "./state";

/**
 * Heads-up display for a Kiro session, matching Kiro CLI's own status line:
 *   Default · auto · approve for me · 42%
 *
 * Self-contained: it only needs a KiroState to read from and a callback for clicks.
 * The Kiro pane decides where to mount it (theme `layout.hud.position`), so moving it
 * elsewhere later (status bar, sidebar, top of pane) means mounting it in a different slot.
 */

export type HudItem = "folder" | "mode" | "model" | "effort" | "policy" | "autopilot" | "context";
/** Kiro CLI's order. "autopilot" is available but off by default, like Kiro's line. "folder" is
 *  available too; the default layout shows the folder in the info panel instead. */
export const DEFAULT_HUD_ITEMS: HudItem[] = ["mode", "model", "effort", "policy", "context"];

/** Which slash command each item opens when clicked. */
const ITEM_COMMAND: Record<HudItem, string> = {
  folder: "/cd",
  mode: "/agent",
  model: "/model",
  effort: "/effort",
  policy: "/permissions",
  autopilot: "/autopilot",
  context: "/context",
};

const ITEM_NAME: Record<HudItem, string> = {
  folder: "Working folder",
  mode: "Agent",
  model: "Model",
  effort: "Effort",
  policy: "Approval policy",
  autopilot: "Autopilot",
  context: "Context used",
};

/** Last two parts of a path, e.g. "Code\keerow-terminal"; the full path is in the tooltip. */
function shortPath(p: string) {
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts.length <= 2 ? p : `…\\${parts.slice(-2).join("\\")}`;
}

export class KiroHud {
  readonly el = document.createElement("div");
  private unsubscribe: () => void;

  constructor(
    private state: KiroState,
    private items: HudItem[],
    private onCommand: (command: string) => void,
  ) {
    this.el.className = "kiro-hud";
    this.unsubscribe = this.state.subscribe(() => this.render());
  }

  /** Text for each item; null hides it (e.g. effort on a model without effort levels). */
  private value(item: HudItem): { text: string | null; warn?: boolean } {
    const s = this.state;
    switch (item) {
      case "folder":
        return { text: s.cwd ? shortPath(s.cwd) : null };
      case "mode":
        return { text: s.label("mode") };
      case "model":
        return { text: s.model };
      case "effort":
        return { text: s.effort?.toLowerCase() ?? null };
      case "policy":
        return { text: s.approvalPolicy, warn: s.approvalPolicy !== "ask for approval" };
      case "autopilot":
        return { text: s.label("autopilot")?.toLowerCase() ?? null, warn: s.get("autopilot")?.currentValue === "on" };
      case "context":
        return { text: s.contextPct === null ? null : `${s.contextPct.toFixed(s.contextPct < 10 ? 1 : 0)}%` };
    }
  }

  private render() {
    const parts: HTMLElement[] = [];
    for (const item of this.items) {
      const { text, warn } = this.value(item);
      if (text === null) continue;
      if (parts.length) parts.push(Object.assign(document.createElement("span"), { className: "hud-sep", textContent: "·" }));
      const b = document.createElement("button");
      b.className = `hud-item hud-${item}${warn ? " warn" : ""}`;
      b.textContent = text;
      b.title = `${ITEM_NAME[item]}: ${item === "folder" ? this.state.cwd : text}. Click to change.`;
      b.addEventListener("click", () => this.onCommand(ITEM_COMMAND[item]));
      parts.push(b);
    }
    this.el.replaceChildren(...parts);
    this.el.hidden = parts.length === 0;
  }

  dispose() {
    this.unsubscribe();
    this.el.remove();
  }
}
