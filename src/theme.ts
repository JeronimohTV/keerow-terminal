export type AnsiColor =
  | "black" | "red" | "green" | "yellow" | "blue" | "magenta" | "cyan" | "white"
  | "brightBlack" | "brightRed" | "brightGreen" | "brightYellow"
  | "brightBlue" | "brightMagenta" | "brightCyan" | "brightWhite";

export type MascotPosition = "top-left" | "top-center" | "top-right" | "hidden";

export interface Theme {
  name: string;
  /** main: body text. secondary: brand, labels, status bar. Not used for the mascot. */
  fonts: Record<"main" | "secondary", { family: string; size: number; style?: "normal" | "italic" }>;
  colors: Record<string, string>;
  /** Shell panes. Font and size come from fonts.main. */
  terminal: {
    cursorStyle: "bar" | "block" | "underline";
    cursorBlink: boolean;
    lineHeight: number;
    scrollback: number;
    ansi: Record<AnsiColor, string>;
  };
  layout: {
    /** The mascot is always Space Mono so the art lines up; dotSize is the width of one character cell in px. */
    mascot: { position: MascotPosition; dotSize: number };
    welcome: { show: boolean; text: string };
    statusBar: { position: "top" | "bottom" | "hidden" };
    padding: number;
  };
}

const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());

/** Push a theme into CSS custom properties on :root. */
export function applyTheme(theme: Theme, root: HTMLElement = document.documentElement) {
  for (const [key, value] of Object.entries(theme.colors)) {
    root.style.setProperty(`--c-${kebab(key)}`, value);
  }
  for (const [role, font] of Object.entries(theme.fonts)) {
    root.style.setProperty(`--font-${role}`, font.family);
    root.style.setProperty(`--font-${role}-size`, `${font.size}px`);
    root.style.setProperty(`--font-${role}-style`, font.style ?? "normal");
  }
  root.style.setProperty("--pad", `${theme.layout.padding}px`);
  root.dataset.mascot = theme.layout.mascot.position;
  root.dataset.statusBar = theme.layout.statusBar.position;
}
