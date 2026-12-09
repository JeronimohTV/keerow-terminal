/** Each block character is one column and two dot rows: [top, bottom]. */
const HALVES: Record<string, [boolean, boolean]> = {
  "█": [true, true],
  "▀": [true, false],
  "▄": [false, true],
};

const DOT = "•";

/** True when the art is drawn in block characters and should be turned into dots. */
export function isBlockArt(art: string): boolean {
  return /[█▀▄]/.test(art);
}

/** Turn block-character art into dot text: every half-block becomes one `•`. */
export function blocksToDots(art: string): string {
  const lines = art.replace(/\n+$/, "").split("\n");
  const width = Math.max(...lines.map((l) => [...l].length));
  const out: string[] = [];
  for (const line of lines) {
    const chars = [...line.padEnd(width)];
    for (const half of [0, 1]) {
      out.push(chars.map((ch) => (HALVES[ch]?.[half] ? DOT : " ")).join("").trimEnd());
    }
  }
  return out.join("\n");
}
