// One muted line per action, worded like Pi's compact view on the desktop.
const VERBS = {
  read: ["Reading", "Read"], edit: ["Editing", "Edited"], write: ["Writing", "Wrote"],
  bash: ["Running", "Ran"], codemode: ["Running codemode", "Ran codemode"],
  grep: ["Searching", "Searched"], find: ["Finding", "Searched for"], ls: ["Listing", "Listed"],
  apply_patch: ["Applying patch", "Applied patch"],
};
const SHOWN = 3;

function rowFor(tool, count) {
  if (tool.status === "error") {
    return { kind: "error", label: `× ${tool.name} failed`, detail: tool.error || tool.target || "" };
  }
  const running = tool.status === "running";
  const verb = VERBS[tool.name]?.[running ? 0 : 1] ?? `${running ? "Running" : "Ran"} ${tool.name}`;
  if (count > 1) {
    return tool.name === "read" ? { kind: "", label: verb, detail: `${count} files` }
      : { kind: "", label: tool.name === "bash" ? "Ran bash" : verb, detail: `(${count}x)` };
  }
  // "Ran" alone reads badly without its command
  return { kind: running ? "running" : "", label: tool.name === "bash" && !tool.target ? `${verb} bash` : verb, detail: tool.target || "" };
}

/**
 * Rows for the actions after one message. Collapsed: adjacent successes of the
 * same tool share a row and only the last few rows show. `live` is false once
 * the agent stops, so an interrupted action doesn't look like it's running.
 */
export function toolRows(tools, { expanded = false, live = false, hidden = 0 } = {}) {
  const calls = tools.map(t => (t.status === "running" && !live ? { ...t, status: "ok" } : t));
  const rows = [];
  for (let i = 0; i < calls.length;) {
    const tool = calls[i++];
    let count = 1;
    if (!expanded && tool.status === "ok") {
      while (calls[i]?.name === tool.name && calls[i].status === "ok") { i++; count++; }
    }
    rows.push({ ...rowFor(tool, count), count });
  }
  const shown = expanded ? rows : rows.slice(-SHOWN);
  const earlier = hidden + rows.slice(0, rows.length - shown.length).reduce((sum, row) => sum + row.count, 0);
  return { rows: shown, earlier };
}

export function toolsHtml(message, options, escapeHtml) {
  if (!message.tools?.length) return "";
  const { rows, earlier } = toolRows(message.tools, { ...options, hidden: message.toolsHidden || 0 });
  return `<button type="button" class="tool-run ${options.expanded ? "expanded" : ""}" data-tools="${escapeHtml(message.id)}" aria-expanded="${!!options.expanded}">
    ${earlier ? `<span class="tool-row">${earlier} earlier action${earlier === 1 ? "" : "s"}</span>` : ""}
    ${rows.map(row => `<span class="tool-row ${row.kind}"><b>${escapeHtml(row.label)}</b> ${escapeHtml(row.detail)}</span>`).join("")}
  </button>`;
}
