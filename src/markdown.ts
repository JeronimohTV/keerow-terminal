/**
 * Small markdown renderer for agent replies.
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
  let s = escape(text).replace(/`([^`]+)`/g, (_, c) => hold(`<code>${c}</code>`));
  // [label](href). The href may contain one level of balanced parentheses, e.g. Wikipedia links.
  s = s.replace(/\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g, (_, label, href) => hold(link(href, label)));
  s = s.replace(/(^|[\s(]|&#39;|&quot;)(https?:\/\/(?:(?!&lt;|&gt;|&quot;)[^\s<])+)/g, (_, pre, url) => {
    const [body, tail] = trimUrl(url);
    return `${pre}${hold(link(body, body))}${tail}`;
  });
  s = s
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w*])\*(?!\s)(.+?)\*(?!\w)/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_(?!\s)(.+?)_(?!\w)/g, "$1<em>$2</em>");
  // Placeholders can nest (a code span inside a link label), so restore until none are left.
  while (/\u0000\d+\u0000/.test(s)) s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => held[Number(i)]);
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
/** Web links become clickable; anything else (file paths, other schemes) stays plain styled text. */
function link(href: string, label: string): string {
  if (!/^https?:\/\/\S/i.test(href)) return `<span class="md-link" title="${href}">${label}</span>`;
  return `<a class="md-link" href="${href}" title="${href}">${label}</a>`;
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
  let inFence = false;
  let pos = from;
  for (;;) {
    const nl = text.indexOf("\n", pos);
    if (nl < 0) return boundary;
    const line = text.slice(pos, nl).replace(/\r$/, "");
    pos = nl + 1;
    if (inFence) {
      if (/^\s*```\s*$/.test(line)) inFence = false;
    } else if (/^\s*```/.test(line)) {
      inFence = true;
    } else if (!line.trim()) {
      boundary = pos;
    }
  }
}

export function renderMarkdown(src: string): string {
  const out: string[] = [];
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  let para: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;

  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list) {
      const tag = list.ordered ? "ol" : "ul";
      out.push(`<${tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${tag}>`);
    }
    list = null;
  };
  const flush = () => {
    flushPara();
    flushList();
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*```\s*([\w+-]*)/);
    if (fence) {
      flush();
      const code: string[] = [];
      while (++i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i]);
      const lang = fence[1] ? ` data-lang="${escape(fence[1])}"` : "";
      out.push(`<pre class="md-code"${lang}><code>${escape(code.join("\n"))}</code></pre>`);
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (heading) {
      flush();
      out.push(`<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`);
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      out.push("<hr>");
    } else if (bullet || numbered) {
      flushPara();
      const ordered = !bullet;
      if (!list || list.ordered !== ordered) {
        flushList();
        list = { ordered, items: [] };
      }
      list.items.push((bullet ?? numbered)![1]);
    } else if (/^\s*>\s?/.test(line)) {
      flush();
      out.push(`<blockquote>${inline(line.replace(/^\s*>\s?/, ""))}</blockquote>`);
    } else if (!line.trim()) {
      flush();
    } else {
      flushList();
      para.push(line);
    }
  }
  flush();
  return out.join("");
}
