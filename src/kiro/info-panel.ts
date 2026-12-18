import { invoke } from "@tauri-apps/api/core";
import type { KiroState } from "./state";
import { el } from "../dom";
import { pathKey } from "./project-hint";

/**
 * Left-hand info panel: a clock with today's weather, the folder Kiro works in with its
 * subfolders and a browse button, then the MCP servers and skills Kiro has loaded.
 *
 * Like the HUD and the activity panel it only reads KiroState and reports clicks, so the
 * theme (`layout.info`) decides where it sits.
 */

export type InfoPosition = "left" | "right" | "hidden";

/** The saved-sessions list is built but switched off until its design is settled. */
export const SHOW_SESSION_LIST = false;

export interface InfoPanelEvents {
  /** A subfolder (or "..") was clicked: show it. */
  onFolder: (path: string) => void;
  /** The browse button: pick a folder to show. */
  onBrowse: () => void;
  /** A folder was Ctrl+clicked: open it in File Explorer. */
  onOpenFolder: (path: string) => void;
  /** A file was clicked: open it in its default app. */
  onFile: (path: string) => void;
  /** A changed file was clicked: show the tool call that changed it. */
  onChangedFile: (toolCallId: string) => void;
  /** A saved conversation was clicked: resume it. */
  onSession: (sessionId: string) => void;
  /** The delete button of a saved conversation was confirmed: delete it. */
  onDeleteSession: (sessionId: string) => void;
}

// ── Weather ───────────────────────────

/**
 * Location from the public IP (geojs.io), weather from Open-Meteo. Neither needs a key or an account.
 * Shared by every pane and refreshed every 30 minutes, so splits don't multiply the requests.
 */
interface Weather {
  place: string;
  temp: number;
  feels: number;
  high: number;
  low: number;
  code: number;
  isDay: boolean;
  rainChance: number | null;
}

const WEATHER_TTL = 30 * 60 * 1000;
const WEATHER_TIMEOUT = 10_000;
let weatherCache: { at: number; value: Promise<Weather> } | null = null;

function getWeather(): Promise<Weather> {
  if (weatherCache && Date.now() - weatherCache.at < WEATHER_TTL) return weatherCache.value;
  const value = (async () => {
    const geo = await (await fetch("https://get.geojs.io/v1/ip/geo.json", { signal: AbortSignal.timeout(WEATHER_TIMEOUT) })).json();
    const lat = Number(geo.latitude);
    const lon = Number(geo.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error("Couldn't work out your location");
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      "&current=temperature_2m,apparent_temperature,weather_code,is_day" +
      "&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=1";
    const w = await (await fetch(url, { signal: AbortSignal.timeout(WEATHER_TIMEOUT) })).json();
    if (!w?.current) throw new Error(w?.reason ?? "No weather data");
    return {
      place: [geo.city, geo.country].filter(Boolean).join(", "),
      temp: w.current.temperature_2m,
      feels: w.current.apparent_temperature,
      high: w.daily?.temperature_2m_max?.[0],
      low: w.daily?.temperature_2m_min?.[0],
      code: w.current.weather_code,
      isDay: w.current.is_day === 1,
      rainChance: w.daily?.precipitation_probability_max?.[0] ?? null,
    };
  })();
  weatherCache = { at: Date.now(), value };
  value.catch(() => (weatherCache = null)); // try again next time instead of caching the failure
  return value;
}

/** WMO weather codes → a text symbol (U+FE0E asks for the plain glyph, not a colour emoji) and a label. */
function describe(code: number, isDay: boolean): [string, string] {
  const t = (s: string) => `${s}\uFE0E`;
  if (code === 0) return [isDay ? t("☀") : t("☾"), "Clear"];
  if (code <= 2) return [isDay ? t("☀") : t("☾"), code === 1 ? "Mostly clear" : "Partly cloudy"];
  if (code === 3) return [t("☁"), "Overcast"];
  if (code === 45 || code === 48) return ["≋", "Fog"];
  if (code >= 51 && code <= 57) return [t("☂"), "Drizzle"];
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return [t("☂"), code >= 80 ? "Showers" : "Rain"];
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return [t("❄"), "Snow"];
  if (code >= 95) return [t("⚡"), "Thunderstorms"];
  return [t("☁"), "Cloudy"];
}

const deg = (n: number) => `${Math.round(n)}°`;

/** When a session was last used: the time today, otherwise the date. */
function sessionWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

// ── Panel ─────────────────────────────

export class InfoPanel {
  readonly el = el("aside", "kiro-info");
  private time = el("div", "info-time");
  private date = el("div", "info-date");
  private weather = el("div", "info-weather");
  private path = el("div", "info-path");
  private list = el("div", "info-dirs");
  /** Saved conversations in the working folder. */
  private sessionsHead = el("div", "info-label", "Sessions");
  private sessionsList = el("div", "info-sessions-list");
  private sessionsKey = "";
  /** Files Kiro changed this session. */
  private changedHead = el("div", "info-label", "Changed files");
  private changedList = el("div", "info-changed-list");
  private changedKey = "";
  /** MCP servers and skills. */
  private loaded = el("section", "info-loaded");
  private loadedKey = "";
  private timer: number | undefined;
  private weatherTimer: number | undefined;
  private unsubscribe: () => void;
  private shownCwd = "";

  constructor(
    readonly position: InfoPosition,
    state: KiroState,
    private events: InfoPanelEvents,
    showWeather = true,
  ) {
    this.el.dataset.position = position;
    showWeather = showWeather && position !== "hidden"; // nobody sees it, so don't look up the IP or the forecast

    const clock = el("section", "info-clock");
    clock.append(this.time, this.date);
    const sections: HTMLElement[] = [clock];
    if (showWeather) {
      // Its own section so the divider between the clock and the weather spans the panel.
      const weather = el("section", "info-weather-box");
      weather.append(this.weather);
      sections.push(weather);
    }

    const folder = el("section", "info-folder");
    const head = el("div", "info-folder-head");
    const browse = el("button", "info-browse", "Browse…");
    browse.title = "Show another folder here. Kiro keeps working where it is; use /cd to move it.";
    browse.addEventListener("click", () => this.events.onBrowse());
    head.append(el("span", "info-label", "Folder"), browse);
    folder.append(head, this.path, this.list);

    const sessions = el("section", "info-sessions");
    sessions.append(this.sessionsHead, this.sessionsList);

    const changed = el("section", "info-changed");
    changed.append(this.changedHead, this.changedList);

    if (SHOW_SESSION_LIST) this.el.append(...sections, folder, sessions, changed, this.loaded);
    else this.el.append(...sections, folder, changed, this.loaded);

    this.tick();
    if (showWeather) {
      this.loadWeather();
      this.weatherTimer = window.setInterval(() => this.loadWeather(), WEATHER_TTL);
    }
    this.unsubscribe = state.subscribe(() => {
      if (state.panelFolder !== this.shownCwd) this.loadFolder(state.panelFolder);
      this.renderSessions(state);
      this.renderChanged(state);
      this.renderLoaded(state);
    });
  }

  /** Saved conversations, newest first; the one this pane is in is marked. A click resumes another. */
  private renderSessions(state: KiroState) {
    const key = JSON.stringify([state.sessions, state.currentSessionId]);
    if (key === this.sessionsKey) return;
    this.sessionsKey = key;
    this.sessionsHead.textContent = state.sessions.length ? `Sessions (${state.sessions.length})` : "Sessions";
    if (!state.sessions.length) return this.sessionsList.replaceChildren(el("div", "info-muted", "No saved sessions here"));
    this.sessionsList.replaceChildren(
      ...state.sessions.map((s) => {
        const current = s.id === state.currentSessionId;
        const row = el("div", "info-session");
        if (current) row.classList.add("current");
        row.append(el("span", "info-session-name", s.title || "Untitled"), el("span", "info-session-when", sessionWhen(s.updatedAt)));
        row.title = current ? `${s.title || "Untitled"}\nThis conversation` : `${s.title || "Untitled"}\nClick to resume it.`;
        row.addEventListener("click", () => !current && this.events.onSession(s.id));
        if (!current) {
          // Two clicks: the first asks, the second deletes. It goes back to a cross after a few seconds.
          const del = el("button", "info-session-del", "✕");
          del.title = "Delete this session";
          let timer: number | undefined;
          del.addEventListener("click", (e) => {
            e.stopPropagation();
            if (del.classList.contains("confirm")) {
              window.clearTimeout(timer);
              return this.events.onDeleteSession(s.id);
            }
            del.classList.add("confirm");
            del.textContent = "Delete";
            timer = window.setTimeout(() => {
              del.classList.remove("confirm");
              del.textContent = "✕";
            }, 3000);
          });
          row.append(del);
        }
        return row;
      }),
    );
  }

  /** Newest first. Paths inside the working folder are shown relative to it. */
  private renderChanged(state: KiroState) {
    const files = [...state.changedFiles.values()].reverse();
    const key = JSON.stringify([state.cwd, files]);
    if (key === this.changedKey) return;
    this.changedKey = key;
    this.changedHead.textContent = files.length ? `Changed files (${files.length})` : "Changed files";
    if (!files.length) return this.changedList.replaceChildren(el("div", "info-muted", "No changes yet"));
    // Compare with one kind of slash: Kiro can report C:/x/a.txt for a working folder of C:\x.
    const norm = pathKey; // lower-cased only for Windows paths
    const base = norm(state.cwd);
    this.changedList.replaceChildren(
      ...files.map((f) => {
        const inside = base && norm(f.path).startsWith(base) && f.path[base.length] !== undefined && /[\\/]/.test(f.path[base.length]);
        const shown = inside ? f.path.slice(base.length + 1) : f.path;
        const name = shown.split(/[\\/]/).pop() ?? shown;
        const dir = shown.slice(0, shown.length - name.length).replace(/[\\/]$/, "");
        const row = el("button", "info-file");
        row.dataset.change = f.change;
        row.append(el("span", "info-file-name", name));
        if (dir) row.append(el("span", "info-file-dir", dir));
        const counts = el("span", "info-file-counts");
        if (f.change === "deleted" || f.change === "moved") counts.textContent = f.change;
        else counts.append(el("span", "add", `+${f.added}`), el("span", "del", `−${f.removed}`));
        row.append(counts);
        row.title = `${f.path}\n${f.change[0].toUpperCase()}${f.change.slice(1)} this session. Click to see the change.`;
        row.addEventListener("click", () => this.events.onChangedFile(f.toolCallId));
        return row;
      }),
    );
  }

  /**
   * MCP servers (with a status dot and tool count) and skills, each shown only when there are any.
   * The whole section hides when both are empty.
   */
  private renderLoaded(state: KiroState) {
    const key = JSON.stringify([state.mcpServers, state.skills.map((s) => s.name)]);
    if (key === this.loadedKey) return;
    this.loadedKey = key;
    const parts: HTMLElement[] = [];
    if (state.mcpServers.length) {
      parts.push(el("div", "info-label", "MCP servers"));
      for (const s of state.mcpServers) {
        const row = el("div", "info-item");
        row.dataset.status = s.status;
        row.append(el("span", "info-dot", "•"), el("span", "info-item-name", s.name));
        if (s.toolCount) row.append(el("span", "info-item-meta", `${s.toolCount} tools`));
        row.title = `${s.name}: ${s.status}${s.toolCount ? `, ${s.toolCount} tools` : ""}`;
        parts.push(row);
      }
    }
    if (state.skills.length) {
      parts.push(el("div", "info-label", "Skills"));
      for (const s of state.skills) {
        const row = el("div", "info-item skill");
        row.append(el("span", "info-dot", "•"), el("span", "info-item-name", s.name));
        row.title = s.description || s.name;
        parts.push(row);
      }
    }
    this.loaded.replaceChildren(...parts);
    this.loaded.hidden = !parts.length;
  }

  /** Redraw the clock, then again at the start of the next minute. */
  private tick() {
    const now = new Date();
    this.time.textContent = now.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    this.date.textContent = now.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    this.timer = window.setTimeout(() => this.tick(), 60_000 - (now.getSeconds() * 1000 + now.getMilliseconds()) + 50);
  }

  private async loadWeather() {
    if (!this.weather.childElementCount) this.weather.replaceChildren(el("div", "info-muted", "Getting the weather…"));
    try {
      const w = await getWeather();
      const [symbol, label] = describe(w.code, w.isDay);
      const now = el("div", "info-weather-now");
      now.append(el("span", "info-weather-icon", symbol), el("span", "info-weather-temp", deg(w.temp)), el("span", "info-weather-label", label));
      const range = [Number.isFinite(w.high) ? `H ${deg(w.high)}` : null, Number.isFinite(w.low) ? `L ${deg(w.low)}` : null, w.rainChance !== null ? `Rain ${w.rainChance}%` : null]
        .filter(Boolean)
        .join(" · ");
      this.weather.replaceChildren(now, el("div", "info-muted", range), el("div", "info-muted", w.place));
      this.weather.title = `Feels like ${deg(w.feels)}. Location from your IP address; weather from Open-Meteo.`;
    } catch (e) {
      this.weather.replaceChildren(el("div", "info-muted", "Weather unavailable"));
      this.weather.title = String(e instanceof Error ? e.message : e);
    }
  }

  private async loadFolder(cwd: string) {
    this.shownCwd = cwd;
    this.path.textContent = cwd;
    this.path.title = cwd;
    if (!cwd) return this.list.replaceChildren();
    let names: string[];
    let files: string[];
    try {
      ({ dirs: names, files } = await invoke<{ dirs: string[]; files: string[] }>("list_folder", { path: cwd }));
    } catch (e) {
      if (this.shownCwd === cwd) this.list.replaceChildren(el("div", "info-muted", String(e)));
      return;
    }
    if (this.shownCwd !== cwd) return; // moved on while this was loading
    const sep = cwd.includes("/") && !cwd.includes("\\") ? "/" : "\\";
    const join = (name: string) => (cwd.endsWith(sep) ? cwd + name : cwd + sep + name);
    const rows: HTMLElement[] = [];
    if (!isRootPath(cwd)) rows.push(this.dirRow("..", `${cwd}${sep}..`, "Up one folder"));
    for (const n of names) rows.push(this.dirRow(n, join(n), join(n)));
    for (const n of files) rows.push(this.fileRow(n, join(n)));
    if (!names.length && !files.length) rows.push(el("div", "info-muted", "Empty folder"));
    this.list.replaceChildren(...rows);
    this.list.scrollTop = 0;
  }

  private dirRow(label: string, path: string, title: string) {
    const b = el("button", "info-dir", label);
    b.title = `${title}. Click to show it, Ctrl+click to open it in File Explorer.`;
    b.addEventListener("click", (e) => (e.ctrlKey ? this.events.onOpenFolder(path) : this.events.onFolder(path)));
    return b;
  }

  private fileRow(name: string, path: string) {
    const b = el("button", "info-file-entry", name);
    b.title = `${path}. Click to open it.`;
    b.addEventListener("click", () => this.events.onFile(path));
    return b;
  }

  dispose() {
    window.clearTimeout(this.timer);
    window.clearInterval(this.weatherTimer);
    this.unsubscribe();
    this.el.remove();
  }
}

/**
 * Whether a folder has no parent to go up to: a drive (C:\), `/`, a network share
 * (\\server\share), or their long-path forms (\\?\C:\, \\?\UNC\server\share). Either slash.
 */
export function isRootPath(path: string): boolean {
  const p = path.replace(/[\\/]+$/, "");
  return (
    p === "" ||
    /^[a-z]:$/i.test(p) ||
    /^[\\/]{2}[?.][\\/][a-z]:$/i.test(p) ||
    /^[\\/]{2}[?.][\\/]unc[\\/][^\\/]+[\\/][^\\/]+$/i.test(p) ||
    /^[\\/]{2}[^\\/?.][^\\/]*[\\/][^\\/]+$/.test(p)
  );
}