import { renderMarkdown } from "./markdown.js";
import { createPatcher } from "./patch.js";
import { createSheets } from "./sheets.js";
import { toolsHtml } from "./tools.js";

const $ = id => document.getElementById(id);
const modals = { new: $("new-chat-modal"), controls: $("controls-modal"), settings: $("settings-modal") };
const sheets = createSheets($("app"), Object.values(modals));
const showMessages = createPatcher($("messages-list"));
const input = $("composer-input");
const scroller = $("messages-scroll");

const state = { chats: [], models: [], page: null, active: null, me: null, filter: "all", search: "", connected: false };
const drafts = new Map();
/** Sent, and not yet in the page the server shows. */
const sending = new Map();
const expanded = new Set();
let events;
/** Whether going back in history leads to the list, not out of the app. */
let pushed = false;

const escapeHtml = value => String(value ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const activeChat = () => state.chats.find(chat => chat.id === state.active);
const time = { hour: "numeric", minute: "2-digit" };
const day = ts => new Date(ts).toDateString();
const clock = ts => day(ts) === day(Date.now())
  ? new Date(ts).toLocaleTimeString([], time)
  : new Date(ts).toLocaleString([], { weekday: "short", month: "short", day: "numeric", ...time });
/** One line of a message, without its Markdown marks. */
const plain = text => text.replace(/^\s*(#{1,6}|[-*>]|```\w*)(\s+|$)/gm, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/\*\*|__|`/g, "");
const rowTime = ts => day(ts) === day(Date.now()) ? clock(ts) : new Date(ts).toLocaleDateString([], { month: "short", day: "numeric" });

let toastTimer;
function toast(text) {
  $("toast").textContent = text;
  $("toast").classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").classList.add("hidden"), 3500);
}

async function post(path, body = {}) {
  let res;
  try {
    res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new Error("No connection. Try again when you’re back online.");
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/api/login") showLogin();
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}
const act = (name, body) => post(`/api/chats/${state.active}/${name}`, body).catch(error => toast(error.message));

// --- Connection ---
function setConnected(connected) {
  state.connected = connected;
  $("connection").classList.toggle("online", connected);
  $("connection").classList.toggle("degraded", !connected);
  $("connection-text").textContent = connected ? "Online" : "Connecting…";
}

/** One stream for the list and the open chat. Opening another chat opens another stream. */
function connect() {
  events?.close();
  const source = new EventSource(`/api/events${state.active ? `?chat=${state.active}` : ""}`);
  events = source;
  const on = (name, handle) => source.addEventListener(name, e => { if (events === source) handle(JSON.parse(e.data)); });
  on("models", models => { state.models = models; });
  on("chats", chats => {
    state.chats = chats;
    setConnected(true);
    renderList();
    renderHeader();
    markRead();
  });
  on("page", page => {
    if (page.id !== state.active) return;
    if (page.gone) return closeChat();
    const stick = !state.page || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90;
    state.page = page;
    renderMessages();
    if (stick) toBottom();
    else $("btn-jump-bottom").classList.remove("hidden");
  });
  source.addEventListener("error", () => {
    if (events !== source) return;
    setConnected(false);
    // A refused stream never retries by itself.
    if (source.readyState === EventSource.CLOSED) setTimeout(() => { if (events === source) void start(); }, 3000);
  });
}

// --- List ---
function visibleChats() {
  const query = state.search.trim().toLowerCase();
  return state.chats.filter(chat =>
    (state.filter !== "routine" || chat.kind === "routine") &&
    (state.filter !== "attention" || chat.status === "blocked" || chat.status === "error") &&
    `${chat.title} ${chat.preview?.text ?? ""}`.toLowerCase().includes(query));
}

const CLOCK = '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>';
const CHIPS = { working: "Working", blocked: "Needs you", error: "Error" };

function rowHtml(chat) {
  const stamp = chat.kind === "routine" ? CLOCK : escapeHtml([...chat.title.trim()][0]?.toUpperCase());
  const chip = CHIPS[chat.status] ? `<span class="status-chip ${chat.status}">${CHIPS[chat.status]}</span>` : "";
  const meta = chat.routine ? `<span class="meta-tag">${escapeHtml(nextText(chat.routine))}</span>` : "";
  const draft = drafts.get(chat.id)?.trim();
  const preview = draft ? `<span class="draft-label">Draft: </span>${escapeHtml(draft)}`
    : escapeHtml(chat.preview ? `${chat.preview.role === "user" ? "You: " : ""}${plain(chat.preview.text)}` : chat.routine ? "Has not run yet" : "No messages yet");
  return `<button type="button" class="chat-row ${chat.id === state.active ? "selected" : ""} ${chat.unread ? "row-unread" : ""}" data-chat="${chat.id}" ${chat.id === state.active ? 'aria-current="true"' : ""}>
    <span class="stamp ${chat.kind}" aria-hidden="true">${stamp}</span>
    <div class="row-body">
      <div class="row-top"><div class="row-title">${escapeHtml(chat.title)}</div><div class="row-time">${rowTime(chat.sortTs)}</div></div>
      ${chip || meta ? `<div class="row-meta">${chip}${meta}</div>` : ""}
      <div class="row-preview">${preview}</div>
    </div>
    ${chat.unread ? '<span class="unread-dot"><span class="sr-only">Unread</span></span>' : ""}
  </button>`;
}

let shownList = "";
function renderList() {
  const chats = visibleChats();
  const waiting = state.chats.filter(chat => chat.status === "blocked" || chat.status === "error").length;
  $("count-attention").textContent = waiting || "";
  $("count-attention").classList.toggle("hidden", !waiting);
  navigator.setAppBadge?.(state.chats.filter(chat => chat.unread).length).catch(() => {});
  const empty = state.filter === "routine" ? "No routines yet. Ask for something regular, like a morning brief." : "No chats here.";
  const html = chats.length ? `<div class="flat-list">${chats.map(rowHtml).join("")}</div>` : `<div class="empty-list">${empty}</div>`;
  if (html === shownList) return;
  shownList = html;
  const focused = document.activeElement?.dataset?.chat;
  $("chat-list").innerHTML = html;
  if (focused) $("chat-list").querySelector(`[data-chat="${focused}"]`)?.focus({ preventScroll: true });
}

const nextText = routine => routine.paused ? "Paused" : routine.next ? `Next ${clock(routine.next)}` : "Has run";

// --- Chat ---
function renderHeader() {
  const chat = activeChat();
  if (!chat) return;
  $("chat-title").textContent = chat.title;
  const model = state.models.find(each => each.id === chat.model);
  $("chat-subtitle").textContent = [chat.routine && nextText(chat.routine), model?.name].filter(Boolean).join(" · ");
  $("btn-stop").classList.toggle("hidden", chat.status !== "working");
}

function askHtml(message, open) {
  const buttons = message.ask.options.map(option => `<button type="button" data-answer="${escapeHtml(option)}" ${open ? "" : "disabled"}>${escapeHtml(option)}</button>`);
  return `<div class="msg-row assistant"><div class="bubble assistant ask">${renderMarkdown(message.ask.question)}<div class="ask-options">${buttons.join("")}</div></div></div>`;
}

function approvalHtml(approval) {
  return `<div class="msg-row assistant"><div class="bubble assistant ask"><p><strong>${escapeHtml(approval.title)}</strong></p>
    ${approval.warning ? `<p>${escapeHtml(approval.warning)}</p>` : ""}<pre class="run-log">${escapeHtml(approval.text)}</pre>
    <div class="ask-options"><button type="button" data-approval="${escapeHtml(approval.id)}" data-allow="1">Allow Once</button><button type="button" data-approval="${escapeHtml(approval.id)}">Deny</button></div></div></div>`;
}

function bodyHtml(message, open) {
  if (message.ask) return askHtml(message, open);
  if (message.role === "run") return `<div class="compacted">Ran ${escapeHtml(clock(message.timestamp))}</div>`;
  if (message.role === "note") return message.text ? `<div class="compacted">${escapeHtml(message.text)}</div>` : "";
  if (message.role === "quiet") return `<div class="quiet">Nothing to report${message.text ? `: ${escapeHtml(message.text)}` : ""}</div>`;
  if (message.role === "error") return `<div class="failure" role="alert">The assistant stopped: ${escapeHtml(message.text)}<br><button type="button" class="secondary-btn" data-retry>Try Again</button></div>`;
  const text = message.role === "assistant" ? renderMarkdown(message.text) : `<p>${escapeHtml(message.text).replace(/\n/g, "<br>")}</p>`;
  const label = message.sending ? "Sending…" : message.queued ? "Waiting for the current step" : "";
  return `<div class="msg-row ${message.role}"><div class="bubble ${message.role} ${label ? "pending" : ""}">${text}</div>${label ? `<div class="delivery">${label}</div>` : ""}</div>`;
}

function renderMessages() {
  const { page } = state;
  if (!page) return;
  const waiting = sending.get(state.active) ?? [];
  const messages = [...page.messages, ...waiting.map(each => ({ id: each.requestId, role: "user", text: each.text, sending: true }))];
  const live = page.status === "working";
  const asking = page.approvals ?? [];
  let last = 0;
  const parts = messages.map((message, i) => {
    const gap = message.timestamp && message.timestamp - last > 15 * 60_000 && message.role !== "run";
    if (message.timestamp) last = message.timestamp;
    return (gap ? `<div class="time-sep">${escapeHtml(clock(message.timestamp))}</div>` : "") +
      bodyHtml(message, i === messages.length - 1 && !live) +
      toolsHtml(message, { expanded: expanded.has(message.id), live }, escapeHtml);
  });
  parts.push(...asking.map(approvalHtml));
  showMessages(parts.length ? parts : [`<div class="empty-list">${activeChat()?.routine ? "Its runs will appear here." : "Say hello to start."}</div>`]);
  $("typing-indicator").classList.toggle("hidden", !live || asking.length > 0 || messages.at(-1)?.streaming === true);
}

function toBottom() {
  scroller.scrollTop = scroller.scrollHeight;
  $("btn-jump-bottom").classList.add("hidden");
}

/** Read means: open on a screen that is showing. */
let marking = "";
function markRead() {
  const chat = activeChat();
  if (!chat?.unread || document.hidden) return;
  const mark = `${chat.id}:${chat.lastId}`;
  if (marking === mark) return;
  marking = mark;
  post(`/api/chats/${chat.id}/read`, { entry: chat.lastId }).catch(() => { marking = ""; });
}

function openChat(id, push = true) {
  if (id === state.active) return;
  if (push && !state.active) pushed = true;
  if (push) history[state.active ? "replaceState" : "pushState"]({ chat: id }, "", `/?chat=${id}`);
  state.active = id;
  state.page = null;
  expanded.clear();
  input.value = drafts.get(id) ?? "";
  resizeInput();
  $("messages-list").replaceChildren();
  $("typing-indicator").classList.add("hidden");
  showPane(true);
  renderList();
  renderHeader();
  connect();
  if (matchMedia("(pointer: fine)").matches) input.focus();
}

function closeChat() {
  pushed = false;
  state.active = state.page = null;
  history.replaceState(null, "", "/");
  showPane(false);
  renderList();
  connect();
}

function showPane(open) {
  $("empty-selection").classList.toggle("hidden", open);
  $("active-chat").classList.toggle("hidden", !open);
  $("list-pane").classList.toggle("hidden-mobile", open);
  $("chat-pane").classList.toggle("hidden-mobile", !open);
  document.body.classList.toggle("chat-open", open);
}

// --- Writing ---
function resizeInput() {
  input.style.height = "auto";
  input.style.height = `${Math.min(150, input.scrollHeight + 2)}px`;
  $("btn-send").disabled = !input.value.trim();
}

async function send(text) {
  const chat = state.active;
  const item = { text, requestId: crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}` };
  sending.set(chat, [...(sending.get(chat) ?? []), item]);
  renderMessages();
  toBottom();
  try {
    await post(`/api/chats/${chat}/messages`, item);
  } catch (error) {
    toast(error.message);
    // Back in the box, so nothing typed is lost.
    const kept = [text, state.active === chat ? input.value : drafts.get(chat)].filter(Boolean).join("\n");
    drafts.set(chat, kept);
    if (state.active === chat) { input.value = kept; resizeInput(); }
  }
  // The server shows it by now, or it is a draft again.
  setTimeout(() => {
    sending.set(chat, (sending.get(chat) ?? []).filter(each => each !== item));
    if (state.active === chat) renderMessages();
  }, 200);
}

function submit() {
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  drafts.delete(state.active);
  resizeInput();
  void send(text);
}

// --- Controls ---
function controlsHtml(chat) {
  const model = state.models.find(each => each.id === chat.model);
  const models = state.models.map(each => `<option value="${escapeHtml(each.id)}" ${each.id === chat.model ? "selected" : ""}>${escapeHtml(each.name)}</option>`);
  const levels = (model?.thinking ?? []).map(level => `<button type="button" data-thinking="${level}" class="${level === chat.thinking ? "active" : ""}" aria-pressed="${level === chat.thinking}">${level}</button>`);
  const { routine } = chat;
  const runs = routine?.runs.map(run => `<pre class="run-log">${escapeHtml(`${clock(run.at)}  ${run.status}\n${run.output}`)}</pre>`) ?? [];
  const about = routine ? `<div class="control-group"><div class="sheet-section">
      <div class="section-label">Routine</div>
      <p class="section-help">${escapeHtml(nextText(routine))}${routine.cron ? ` · cron ${escapeHtml(routine.cron)}` : ""}</p>
      ${routine.prompt ? `<p class="section-help">${escapeHtml(routine.prompt)}</p>` : ""}
      ${routine.command ? `<pre class="run-log">${escapeHtml(routine.command)}</pre>` : ""}
      <div class="sheet-btn-row">
        <button type="button" class="secondary-btn full" data-routine="run">Run Now</button>
        ${routine.next ? `<button type="button" class="secondary-btn full" data-routine="${routine.paused ? "resume" : "pause"}">${routine.paused ? "Resume" : "Pause"}</button>` : ""}
      </div>
      ${runs.length ? `<div class="section-label">Last runs</div>${runs.join("")}` : ""}
    </div></div>` : "";
  return `${about}
    <form id="rename-form" class="sheet-section"><label class="field">Name<input name="title" type="text" maxlength="80" autocomplete="off" value="${escapeHtml(chat.title)}" /></label><button class="secondary-btn full" type="submit">Rename</button></form>
    <label class="field">Model<select id="model-select" class="controls-select">${models.join("")}</select></label>
    ${levels.length > 1 ? `<div class="sheet-section"><div class="section-label">Thinking</div><div class="segmented" role="group" aria-label="Thinking">${levels.join("")}</div></div>` : ""}
    <div class="sheet-btn-row">
      <button type="button" class="secondary-btn full" data-compact>Compact</button>
      <button type="button" class="secondary-btn danger full" data-archive>${routine ? "Remove Routine" : "Remove Chat"}</button>
    </div>`;
}

function openControls() {
  const chat = activeChat();
  if (!chat) return;
  $("controls-body").innerHTML = controlsHtml(chat);
  sheets.open(modals.controls);
}

$("controls-body").addEventListener("click", async e => {
  const button = e.target.closest("button");
  if (!button) return;
  const { thinking, routine } = button.dataset;
  if (thinking) {
    await act("configure", { thinking });
    sheets.close();
  } else if (routine) {
    await act("routine", { action: routine });
    sheets.close();
  } else if ("compact" in button.dataset) {
    if (await act("compact")) toast("Compacting…");
    sheets.close();
  } else if ("archive" in button.dataset) {
    // A second tap confirms.
    if (!button.dataset.sure) {
      button.dataset.sure = "1";
      button.textContent = "Tap Again to Remove";
      return;
    }
    if (await act("archive")) closeChat();
    sheets.close();
  }
});
$("controls-body").addEventListener("change", e => {
  if (e.target.id !== "model-select") return;
  void act("configure", { model: e.target.value });
  sheets.close();
});
$("controls-body").addEventListener("submit", e => {
  e.preventDefault();
  const title = new FormData(e.target).get("title").trim();
  if (title) void act("rename", { title });
  sheets.close();
});

// --- Events ---
$("chat-list").addEventListener("click", e => {
  const id = e.target.closest("[data-chat]")?.dataset.chat;
  if (id) openChat(id);
});
document.querySelector(".filter-pills").addEventListener("click", e => {
  const pill = e.target.closest("[data-filter]");
  if (!pill) return;
  state.filter = pill.dataset.filter;
  for (const each of document.querySelectorAll("[data-filter]")) {
    each.classList.toggle("active", each === pill);
    each.setAttribute("aria-pressed", String(each === pill));
  }
  renderList();
});
$("search-input").addEventListener("input", e => { state.search = e.target.value; renderList(); });
$("messages-list").addEventListener("click", async e => {
  const approval = e.target.closest("[data-approval]");
  const answer = e.target.closest("[data-answer]");
  const tools = e.target.closest("[data-tools]")?.dataset.tools;
  const copy = e.target.closest("[data-copy]");
  if (approval) {
    const buttons = [...approval.parentElement.children];
    for (const button of buttons) button.disabled = true;
    const done = await act("decide", { approval: approval.dataset.approval, allow: approval.dataset.allow === "1" });
    if (!done) for (const button of buttons) button.disabled = false;
  } else if (answer) {
    for (const button of answer.parentElement.children) button.disabled = true;
    void send(answer.dataset.answer);
  } else if (tools) {
    if (!expanded.delete(tools)) expanded.add(tools);
    renderMessages();
  } else if (copy) {
    await navigator.clipboard?.writeText(copy.closest(".code-block").querySelector("code").textContent).then(() => toast("Copied"), () => toast("Couldn’t copy"));
  } else if (e.target.closest("[data-retry]")) void act("retry");
});
scroller.addEventListener("scroll", () => {
  if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90) $("btn-jump-bottom").classList.add("hidden");
});
$("btn-jump-bottom").addEventListener("click", toBottom);
$("btn-back").addEventListener("click", () => pushed ? history.back() : closeChat());
$("btn-stop").addEventListener("click", () => void act("stop"));
$("btn-controls").addEventListener("click", openControls);
$("btn-new-chat").addEventListener("click", () => { sheets.open(modals.new); $("new-chat-name").focus(); });
$("new-chat-form").addEventListener("submit", async e => {
  e.preventDefault();
  const title = $("new-chat-name").value.trim();
  try {
    const { id } = await post("/api/chats", title ? { title } : {});
    $("new-chat-name").value = "";
    sheets.close();
    openChat(id);
  } catch (error) {
    toast(error.message);
  }
});
$("composer").addEventListener("submit", e => { e.preventDefault(); submit(); });
input.addEventListener("input", () => { drafts.set(state.active, input.value); resizeInput(); });
input.addEventListener("keydown", e => {
  // On a phone, Return is a new line and the button sends.
  if (e.key !== "Enter" || e.shiftKey || e.isComposing || !matchMedia("(pointer: fine)").matches) return;
  e.preventDefault();
  submit();
});
document.addEventListener("keydown", e => {
  if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "k") return;
  e.preventDefault();
  $("search-input").focus();
});
document.addEventListener("visibilitychange", () => {
  // No stream means nobody is looking, so the server sends notifications. A phone can also wake with a dead one.
  if (document.hidden) return events?.close();
  if ($("login-modal").classList.contains("hidden")) connect();
});
window.addEventListener("popstate", () => {
  const id = history.state?.chat;
  if (id) openChat(id, false);
  else if (state.active) closeChat();
});

// Above the soft keyboard on phones.
window.visualViewport?.addEventListener("resize", () => {
  const { height, scale } = window.visualViewport;
  const open = window.innerHeight - height * scale > 100;
  $("app").classList.toggle("keyboard-open", open);
  document.documentElement.style.setProperty("--app-height", `${Math.round(height * scale)}px`);
  document.documentElement.style.setProperty("--composer-safe-bottom", open ? "0px" : "env(safe-area-inset-bottom, 0px)");
  if (open) window.scrollTo(0, 0);
});

// --- Settings: the model's sign-in, connections and notifications ---
const worker = navigator.serviceWorker?.register("/sw.js").catch(() => undefined);
const pushDevice = async () => (await worker)?.pushManager?.getSubscription();

async function showMe(me) {
  state.me = me;
  $("signin-banner").classList.toggle("hidden", me.signedIn);
  $("signin").classList.toggle("hidden", me.signedIn);
  $("signin-state").classList.toggle("hidden", !me.signedIn);
  $("connections").textContent = me.connections.length ? me.connections.map(name => name[0].toUpperCase() + name.slice(1)).join(", ") : "None";
  $("problems").textContent = me.problems.join(" ");
  const possible = Boolean((await worker)?.pushManager);
  const on = possible && Boolean(await pushDevice());
  $("push-text").textContent = on ? "On for this device." : possible ? "Get an alert when a chat has news or needs you."
    : "On an iPhone, add this page to the Home Screen first (Share, then Add to Home Screen) and open it from there.";
  $("btn-push").textContent = on ? "Turn Off" : "Turn On";
  $("btn-push").disabled = !possible;
  $("btn-push-test").classList.toggle("hidden", !on);
}

async function refreshMe() {
  const res = await fetch("/api/me").catch(() => undefined);
  if (res?.ok) await showMe(await res.json());
}

async function openSettings() {
  sheets.open(modals.settings);
  await refreshMe();
}

$("btn-settings").addEventListener("click", openSettings);
$("signin-banner").addEventListener("click", openSettings);
$("btn-signin").addEventListener("click", async () => {
  try {
    const step = await post("/api/model-login/start");
    if (step.url && !step.url.startsWith("https://")) throw new Error("The sign-in link is not valid.");
    $("signin-link").href = step.url ?? "";
    $("signin-link").classList.toggle("hidden", !step.url);
    $("signin-text").textContent = step.text;
    $("signin-form").classList.remove("hidden");
  } catch (error) {
    toast(error.message);
  }
});
$("signin-form").addEventListener("submit", async e => {
  e.preventDefault();
  try {
    await post("/api/model-login/finish", { code: $("signin-code").value });
    toast("Signed in");
    $("signin-form").classList.add("hidden");
    await refreshMe();
  } catch (error) {
    $("signin-text").textContent = `${error.message} Tap Sign In to start over.`;
  }
  $("signin-code").value = "";
});
$("btn-push").addEventListener("click", async () => {
  try {
    const device = await pushDevice();
    if (device) {
      await post("/api/push/remove", { endpoint: device.endpoint });
      await device.unsubscribe();
    } else {
      if (await Notification.requestPermission() !== "granted") throw new Error("Notifications are blocked in the settings of this device.");
      const key = Uint8Array.from(atob(state.me.pushKey.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
      const { pushManager } = await navigator.serviceWorker.ready;
      const subscription = await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      await post("/api/push/add", { subscription });
    }
  } catch (error) {
    toast(error.message);
  }
  await refreshMe();
});
$("btn-push-test").addEventListener("click", () => post("/api/push/test").then(() => toast("Sent"), error => toast(error.message)));
navigator.serviceWorker?.addEventListener("message", e => { if (e.data?.chat) openChat(e.data.chat); });

// --- Start ---
function showLogin() {
  events?.close();
  $("app").inert = true;
  $("login-modal").classList.remove("hidden");
  $("login-key").focus();
}
$("login-form").addEventListener("submit", async e => {
  e.preventDefault();
  try {
    await post("/api/login", { key: $("login-key").value });
    $("login-modal").classList.add("hidden");
    $("app").inert = false;
    connect();
  } catch (error) {
    $("login-hint").textContent = error.message;
  }
});

async function start() {
  // The link from the log carries the key after the #, which browsers never send to a server.
  const key = new URLSearchParams(location.hash.slice(1)).get("key");
  if (key) {
    history.replaceState(history.state, "", location.pathname + location.search);
    await post("/api/login", { key }).catch(error => toast(error.message));
  }
  const res = await fetch("/api/me").catch(() => undefined);
  if (res?.status === 401) return showLogin();
  if (res?.status === 403) {
    $("connection-text").textContent = "No access";
    return toast((await res.json()).error);
  }
  if (res?.ok) await showMe(await res.json());
  connect();
}

const wanted = new URLSearchParams(location.search).get("chat");
if (wanted && /^\d+$/.test(wanted)) {
  state.active = wanted;
  history.replaceState({ chat: wanted }, "", `/?chat=${wanted}${location.hash}`);
  showPane(true);
}
void start();
