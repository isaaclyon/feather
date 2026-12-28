/**
 * Minimal, XSS-safe Markdown renderer for chat messages.
 * Supports fenced code blocks, inline code, headings, lists, blockquotes,
 * tables, bold/italic, and clickable links.
 */
function escapeHtml(s) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderInline(text) {
  // Stash inline code spans so we don't format inside them
  const codes = [];
  let out = text.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codes.length;
    codes.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  out = escapeHtml(out);

  // Links: [label](https://...)
  out = out.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
  );

  // Local file links: [styles.css](file:///...) -> clean inline code badge
  out = out.replace(/\[([^\]]+)\]\(file:\/\/[^\s)]+\)/g, "<code>$1</code>");

  // Bold & italic (avoid mangling math/globs like `2 * 3 * 4`)
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(?<!\w)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\w)/g, "<em>$1</em>");

  // Restore inline code
  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codes[Number(i)] || "");
  return out;
}

// Split only on real cell boundaries, not escaped pipes or inline code.
function tableCells(line) {
  if (!line?.includes("|")) return null;
  const cells = [""];
  for (const [token] of line.trim().matchAll(/\\.|`[^`]+`|[^\\`|]+|./g)) {
    if (token === "|") cells.push("");
    else cells[cells.length - 1] += token.replace(/\\\|/g, "|");
  }
  if (cells.length === 1) return null;
  if (!cells[0]) cells.shift();
  if (!cells.at(-1)) cells.pop();
  return cells.length ? cells.map(cell => cell.trim()) : null;
}

function parseTable(lines, start) {
  const divider = lines[start + 1];
  if (!divider?.includes("|") || !/^[\s:|\-]+$/.test(divider)) return null;
  const header = tableCells(lines[start]);
  const markers = tableCells(divider);
  if (!header || markers?.length !== header.length || !markers.every(s => /^:?-+:?$/.test(s))) return null;

  const alignment = markers.map(s => s.endsWith(":")
    ? (s.startsWith(":") ? ' class="center"' : ' class="right"') : "");
  const row = (cells, tag) => "<tr>" + header.map((_, i) =>
    `<${tag}${tag === "th" ? ' scope="col"' : ""}${alignment[i]}>${renderInline(cells[i] || "")}</${tag}>`
  ).join("") + "</tr>";

  let next = start + 2;
  const body = [];
  while (next < lines.length) {
    const cells = tableCells(lines[next]);
    if (!cells) break;
    body.push(row(cells, "td"));
    next++;
  }
  return {
    next,
    html: `<div class="table-scroll" tabindex="0" role="region" aria-label="Message table"><table><thead>${row(header, "th")}</thead><tbody>${body.join("")}</tbody></table></div>`,
  };
}

const indentOf = line => line.match(/^\s*/)[0].replace(/\t/g, "    ").length;

function listItem(line) {
  const match = line.match(/^\s*(?:[-*•]|(\d+)\.)\s+(.+)$/);
  if (!match) return null;
  return {
    indent: indentOf(line),
    tag: match[1] === undefined ? "ul" : "ol",
    number: Number(match[1]),
    text: match[2].trimEnd(),
  };
}

export function renderMarkdown(raw) {
  if (!raw) return "";
  const text = String(raw).replace(/\r\n/g, "\n");

  // Split by fenced code blocks
  const segments = text.split(/(```[\s\S]*?```)/g);
  const htmlParts = [];

  for (const seg of segments) {
    if (!seg) continue;
    if (seg.startsWith("```") && seg.endsWith("```") && seg.length >= 6) {
      const inner = seg.slice(3, -3);
      const nl = inner.indexOf("\n");
      const lang = nl === -1 ? "" : inner.slice(0, nl).trim();
      const code = nl === -1 ? inner : inner.slice(nl + 1);
      const langLabel = lang ? `<span class="code-lang">${escapeHtml(lang)}</span>` : "";
      htmlParts.push(
        `<div class="code-block"><div class="code-header">${langLabel}<button type="button" class="copy-btn" data-copy>Copy</button></div><pre><code>${escapeHtml(
          code.replace(/\n$/, "")
        )}</code></pre></div>`
      );
      continue;
    }

    const lines = seg.split("\n");
    let para = [];

    const flushPara = () => {
      if (para.length === 0) return;
      htmlParts.push(`<p>${renderInline(para.join("\n")).replace(/\n/g, "<br>")}</p>`);
      para = [];
    };
    // Open lists, outermost first. Each one's last <li> stays open for children.
    const lists = [];
    const closeList = () => htmlParts.push(`</li></${lists.pop().tag}>`);
    const closeLists = () => {
      while (lists.length) closeList();
    };
    const addItem = ({ indent, tag, number, text }) => {
      while (lists.length > 1 && indent < lists.at(-1).indent) closeList();
      const nested = lists.length > 0 && indent >= lists.at(-1).indent + 2;
      if (lists.length && !nested && lists.at(-1).tag !== tag) closeList();
      if (nested || lists.at(-1)?.tag !== tag || lists.length === 0) {
        // Keep the source number when text or code splits the list
        htmlParts.push(tag === "ol" && number !== 1 ? `<ol start="${number}">` : `<${tag}>`);
        lists.push({ tag, indent });
      } else {
        htmlParts.push("</li>");
        lists.at(-1).indent = indent;
      }
      htmlParts.push(`<li>${renderInline(text)}`);
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const table = parseTable(lines, i);
      if (table) {
        flushPara();
        closeLists();
        htmlParts.push(table.html);
        i = table.next - 1;
        continue;
      }
      const trimmed = line.trim();
      if (!trimmed) {
        flushPara();
        // Blank lines inside a list don't end it
        const next = lines.slice(i + 1).find(l => l.trim()) || "";
        if (!listItem(next) && !(lists.length && indentOf(next) >= lists.at(-1).indent + 2)) closeLists();
        continue;
      }

      const heading = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (heading) {
        flushPara();
        closeLists();
        const level = Math.min(heading[1].length + 2, 6);
        htmlParts.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
        continue;
      }

      const bq = trimmed.match(/^>\s?(.*)$/);
      if (bq) {
        flushPara();
        closeLists();
        htmlParts.push(`<blockquote>${renderInline(bq[1])}</blockquote>`);
        continue;
      }

      const item = listItem(line);
      if (item) {
        flushPara();
        addItem(item);
        continue;
      }

      // Indented text under an item belongs to that item
      const current = lists.at(-1);
      if (current && indentOf(line) >= current.indent + 2) {
        htmlParts.push(`<br>${renderInline(trimmed)}`);
        continue;
      }

      closeLists();
      para.push(line);
    }

    flushPara();
    closeLists();
  }

  return htmlParts.join("");
}
