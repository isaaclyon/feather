/**
 * Show `parts` (HTML strings) in `root`, only touching the ones that changed.
 * Rebuilding everything would clear selected text and close opened notes.
 */
export function createPatcher(root, parse = parseHtml) {
  let shown = [];
  return parts => {
    // Something else replaced the contents
    if (shown.some(part => part.nodes.some(node => node.parentNode !== root)) ||
      root.childNodes.length !== shown.reduce((n, part) => n + part.nodes.length, 0)) shown = [];
    if (!shown.length) root.replaceChildren();

    // Match unchanged parts in order. Both ends can change at once: a long chat
    // drops its oldest message as a new one arrives.
    const next = [];
    let from = 0;
    for (const html of parts) {
      const at = shown.findIndex((part, i) => i >= from && part.html === html);
      if (at >= 0) from = at + 1;
      next.push(at >= 0 ? shown[at] : { html, nodes: parse(html) });
    }
    const kept = new Set(next);
    for (const part of shown) if (!kept.has(part)) for (const node of part.nodes) root.removeChild(node);
    let before = null;
    for (const part of next.slice().reverse()) {
      for (const node of part.nodes.slice().reverse()) {
        if (node.parentNode !== root) root.insertBefore(node, before);
        before = node;
      }
    }
    shown = next;
  };
}

function parseHtml(html) {
  const template = document.createElement("template");
  template.innerHTML = html;
  return [...template.content.children];
}
