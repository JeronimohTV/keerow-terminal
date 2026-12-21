/**
 * Small markdown renderer for agent replies: paragraphs, headings, nested lists, tables,
 * ``` and ~~~ code fences, quotes, rules, and inline code, emphasis and links.
 *
 * Everything is HTML-escaped first, so agent output can never inject markup into the app.
 * Web links are clickable and open in the browser through the backend, which only accepts http(s).
 * Unclosed code fences are treated as code to the end, so streaming replies render cleanly.
 */

const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function inline(text: string): string {
  // Code spans and links become placeholders before emphasis runs, so `_` and `*` inside
  // them (common in URLs) aren't turned into <em>, and a link's label can't hold another link.
  const held: string[] = [];
  const hold = (html: string) => `\u0000${held.push(html) - 1}\u0000`;
  let s = escape(text.replace(/\u0000/g, "")).replace(/`([^`]+)`/g, (_, c) => hold(`<code>${c}</code>`));
  // [label](href). The href may contain one level of balanced parentheses, e.g. Wikipedia links.
  s = s.replace(/\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g, (_, label, href) => {
    // What the reader sees as the label, with code spans put back and tags and emphasis marks stripped.
    const shown = label.replace(/\u0000(\d+)\u0000/g, (_m: string, i: string) => held[Number(i)]).replace(/<[^>]*>|[*_]/g, "");
    return hold(link(href, label, shown));
  });
  s = s.replace(/(^|[\s(]|&#39;|&quot;)(https?:\/\/(?:(?!&lt;|&gt;|&quot;)[^\s<\u0000])+)/g, (_, pre, url) => {
    const [body, tail] = trimUrl(url);
    return `${pre}${hold(link(body, body))}${tail}`;
  });
  s = s
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w*])\*(?!\s)(.+?)\*(?!\w)/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_(?!\s)(.+?)_(?!\w)/g, "$1<em>$2</em>");
  // Placeholders can nest (a code span inside a link label), so restore until none are left.
  // The text has no NULs of its own (stripped above), so every placeholder is ours; the pass count is only a backstop.
  for (let pass = 0; pass <= held.length && /\u0000\d+\u0000/.test(s); pass++)
    s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => held[Number(i)]);
  return s;
}

/**
 * Split sentence punctuation off the end of a bare URL. A closing `)` stays when the URL
 * has a matching `(` (https://en.wikipedia.org/wiki/Foo_(bar)), so only an unmatched one is cut.
 */
function trimUrl(url: string): [string, string] {
  let end = url.length;
  for (;;) {
    const body = url.slice(0, end);
    if (/(?:[.,;:!?]|&#39;)$/.test(body)) end -= body.endsWith("&#39;") ? 5 : 1;
    else if (body.endsWith(")") && (body.match(/\(/g)?.length ?? 0) < (body.match(/\)/g)?.length ?? 0)) end -= 1;
    else break;
  }
  return [url.slice(0, end), url.slice(end)];
}

/** The host of a URL or bare domain (without `www.`), or null when `s` is neither. */
function hostOf(s: string): string | null {
  const plain = s.replace(/&amp;/g, "&").trim();
  if (!/^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?([/?#]\S*)?$/i.test(plain)) return null;
  try {
    return new URL(/^https?:/i.test(plain) ? plain : `https://${plain}`).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

/**
 * Web links become clickable; anything else (file paths, other schemes) stays plain styled text.
 * `shown` is the label as plain text. When it looks like a web address for a different host than
 * the real link, the label is replaced by the real address, so a link can't pose as another site.
 */
function link(href: string, label: string, shown = label): string {
  if (!/^https?:\/\/\S/i.test(href)) return `<span class="md-link" title="${href}">${label}</span>`;
  const labelHost = hostOf(shown);
  if (labelHost && labelHost !== hostOf(href)) label = href;
  return `<a class="md-link" href="${href}" title="${href}">${label}</a>`;
}

// ── Code fences ──

/** A fence opener: ``` or ~~~ (or longer), then an optional language. */
function fenceOpen(line: string): { marker: string; lang: string } | null {
  const m = line.match(/^\s*(`{3,}|~{3,})\s*([\w+-]*)/);
  return m ? { marker: m[1], lang: m[2] } : null;
}

/** Whether `line` closes a fence opened with `marker`: the same character, at least as many, alone on the line. */
function fenceCloses(line: string, marker: string): boolean {
  const m = line.match(/^\s*(`{3,}|~{3,})\s*$/);
  return !!m && m[1][0] === marker[0] && m[1].length >= marker.length;
}

/**
 * Where the finished part of a streaming reply ends: just after the last blank line that's
 * outside a code fence, searching from `from` (itself such a boundary, or 0). Rendering the text
 * before and after a boundary separately gives the same HTML as rendering it whole, because a
 * blank line outside a fence closes every open block in `renderMarkdown`. Returns `from` when
 * there's no new boundary. The last line is ignored while it has no newline yet.
 */
export function settledBoundary(text: string, from = 0): number {
  let boundary = from;
  let fence: string | null = null;
  let pos = from;
  for (;;) {
    const nl = text.indexOf("\n", pos);
    if (nl < 0) return boundary;
    const line = text.slice(pos, nl).replace(/\r$/, "");
    pos = nl + 1;
    if (fence) {
      if (fenceCloses(line, fence)) fence = null;
    } else {
      const open = fenceOpen(line);
      if (open) fence = open.marker;
      else if (!line.trim()) boundary = pos;
    }
  }
}

// ── Tables ──

type Align = "left" | "center" | "right" | "";

/** The cells of a table row: outer pipes are optional, and `\|` is a literal pipe. */
function tableCells(line: string): string[] {
  const s = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

/** Column alignments from a separator row like `| :--- | :---: | ---: |`, or null if it isn't one. */
function tableAlign(line: string): Align[] | null {
  if (!line.includes("-") || !line.includes("|") || !/^[\s|:-]+$/.test(line)) return null;
  const cells = tableCells(line);
  if (!cells.length || !cells.every((c) => /^:?-+:?$/.test(c))) return null;
  return cells.map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : ""));
}

function renderTable(header: string[], align: Align[], rows: string[][]): string {
  const cell = (tag: "th" | "td", text: string, i: number) => {
    const a = align[i] ? ` class="al-${align[i]}"` : "";
    return `<${tag}${a}>${inline(text)}</${tag}>`;
  };
  const head = `<tr>${header.map((h, i) => cell("th", h, i)).join("")}</tr>`;
  // Every row gets the header's number of columns: short rows are padded, extra cells dropped.
  const body = rows.map((r) => `<tr>${header.map((_, i) => cell("td", r[i] ?? "", i)).join("")}</tr>`).join("");
  return `<div class="md-table-wrap"><table class="md-table"><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
}

// ── Lists ──

interface ListItem {
  lines: string[];
  children: ListNode[];
}
interface ListNode {
  ordered: boolean;
  indent: number;
  items: ListItem[];
  /** The number the first item of an ordered list was written with, so a list split by a blank line or a code block keeps counting. */
  start?: number;
}

const indentOf = (s: string) => s.replace(/\t/g, "    ").length;

function renderList(list: ListNode): string {
  const tag = list.ordered ? "ol" : "ul";
  const items = list.items.map((it) => `<li>${it.lines.map(inline).join("<br>")}${it.children.map(renderList).join("")}</li>`);
  const start = list.ordered && list.start !== undefined && list.start !== 1 ? ` start="${list.start}"` : "";
  return `<${tag}${start}>${items.join("")}</${tag}>`;
}

export function renderMarkdown(src: string): string {
  const out: string[] = [];
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  let para: string[] = [];
  /** Open lists, outermost first. A deeper indent nests a list in the last item above it. */
  let stack: ListNode[] = [];

  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`);
    para = [];
  };
  const flushList = () => {
    if (stack.length) out.push(renderList(stack[0]));
    stack = [];
  };
  const flush = () => {
    flushPara();
    flushList();
  };
  const addItem = (indent: number, ordered: boolean, text: string, num?: number) => {
    const fresh = (): ListNode => ({ ordered, indent, items: [], start: ordered ? num : undefined });
    while (stack.length > 1 && indent < stack[stack.length - 1].indent) stack.pop();
    let top = stack[stack.length - 1];
    if (top && indent > top.indent && top.items.length) {
      // Deeper than the current list: a new list inside its last item.
      const child = fresh();
      top.items[top.items.length - 1].children.push(child);
      stack.push(child);
      top = child;
    } else if (!top || top.ordered !== ordered) {
      if (stack.length <= 1) {
        // A new top-level list (or the kind changed at the top level).
        flushList();
        top = fresh();
        stack = [top];
      } else {
        // The kind changed inside a nested list: a sibling list in the same parent item.
        stack.pop();
        const parent = stack[stack.length - 1];
        top = fresh();
        parent.items[parent.items.length - 1].children.push(top);
        stack.push(top);
      }
    }
    top.items.push({ lines: [text], children: [] });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = fenceOpen(line);
    if (fence) {
      flush();
      const code: string[] = [];
      while (++i < lines.length && !fenceCloses(lines[i], fence.marker)) code.push(lines[i]);
      const lang = fence.lang ? ` data-lang="${escape(fence.lang)}"` : "";
      out.push(`<pre class="md-code"${lang}><code>${escape(code.join("\n"))}</code></pre>`);
      continue;
    }
    // A table: a row with pipes, then a separator row. It runs until a blank line or a line without a pipe.
    const align = line.includes("|") && i + 1 < lines.length ? tableAlign(lines[i + 1]) : null;
    if (align) {
      flush();
      const header = tableCells(line);
      const rows: string[][] = [];
      i += 1; // the separator
      while (i + 1 < lines.length && lines[i + 1].includes("|") && lines[i + 1].trim() && !fenceOpen(lines[i + 1])) rows.push(tableCells(lines[++i]));
      out.push(renderTable(header, align, rows));
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    const item = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (heading) {
      flush();
      out.push(`<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`);
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      out.push("<hr>");
    } else if (item) {
      flushPara();
      addItem(indentOf(item[1]), /\d/.test(item[2]), item[3], /\d/.test(item[2]) ? parseInt(item[2], 10) : undefined);
    } else if (/^\s*>\s?/.test(line)) {
      flush();
      out.push(`<blockquote>${inline(line.replace(/^\s*>\s?/, ""))}</blockquote>`);
    } else if (!line.trim()) {
      flush();
    } else if (stack.length && /^\s+\S/.test(line)) {
      // An indented line under a list item continues that item.
      const top = stack[stack.length - 1];
      top.items[top.items.length - 1].lines.push(line.trim());
    } else {
      flushList();
      para.push(line);
    }
  }
  flush();
  return out.join("");
}
