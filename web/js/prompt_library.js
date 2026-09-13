import { app } from "../../scripts/app.js";

const NODE_TYPE = "PromptLibrary";
const API_PREFIX = "/prompt_library";
const STORAGE_PREFIX = "prompt-library";
const FAVORITES_CHANGED_EVENT = "prompt-library:favorites-changed";
const LIBRARY_CHANGED_EVENT = "prompt-library:library-changed";
const HISTORY_LIMIT = 50;
const RECENT_LIMIT = 12;
const WEIGHT_MIN = 0.1;
const WEIGHT_MAX = 3.0;

let activeDragPayload = null;

const DEFAULT_STATE = {
  path: "",
  separator: "\n",
  input_count: 1,
  lines: [
    { kind: "line", text: "masterpiece", enabled: true, weight: 1.0 },
  ],
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function clampWeight(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1.0;
  return Math.min(WEIGHT_MAX, Math.max(WEIGHT_MIN, Math.round(n * 10) / 10));
}

function normalizeState(value) {
  let state = value;
  if (typeof value === "string") {
    try { state = JSON.parse(value); } catch { state = null; }
  }
  if (!state || typeof state !== "object") state = clone(DEFAULT_STATE);

  const rawLines = Array.isArray(state.lines) ? state.lines : [];
  const lines = [];
  for (const raw of rawLines) {
    if (!raw || typeof raw !== "object") continue;
    if (String(raw.kind ?? "line") === "group") {
      lines.push({
        kind: "group",
        name: String(raw.name ?? "Group").trim() || "Group",
        enabled: raw.enabled !== false,
        collapsed: raw.collapsed === true,
      });
      continue;
    }
    lines.push({
      kind: "line",
      text: String(raw.text ?? ""),
      enabled: raw.enabled !== false,
      weight: clampWeight(raw.weight ?? 1.0),
    });
  }

  return {
    path: typeof state.path === "string" ? state.path : "",
    separator: [", ", ",", " ", "\\n", ""].includes(state.separator) ? state.separator : "\n",
    input_count: Math.min(16, Math.max(1, Number(state.input_count) || 1)),
    lines,
  };
}

function resolveSeparator(value) {
  return value === "\\n" || value === "\n" ? "\n" : (value ?? ", ");
}

function separatorOptionValue(value) {
  return resolveSeparator(value) === "\n" ? "\\n" : resolveSeparator(value);
}

function dirname(path) {
  const i = path.lastIndexOf("/");
  return i >= 0 ? path.slice(0, i) : "";
}

function basename(path) {
  const i = path.lastIndexOf("/");
  return i >= 0 ? path.slice(i + 1) : path;
}

function parentFolderOf(path) {
  return path ? dirname(path) : "";
}

function sameState(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function readStorage(key, fallback) {
  try {
    const value = localStorage.getItem(`${STORAGE_PREFIX}:${key}`);
    return value == null ? fallback : JSON.parse(value);
  } catch {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(`${STORAGE_PREFIX}:${key}`, JSON.stringify(value));
  } catch {}
}

function getRecent() {
  const value = readStorage("recent", []);
  return Array.isArray(value) ? value.filter((x) => typeof x === "string") : [];
}

function setRecent(paths) {
  writeStorage("recent", paths.slice(0, RECENT_LIMIT));
}

function touchRecent(path) {
  if (!path) return;
  setRecent([path, ...getRecent().filter((p) => p !== path)]);
}

function getFavorites() {
  const value = readStorage("favorites", []);
  return Array.isArray(value) ? value.filter((x) => typeof x === "string") : [];
}

function isFavorite(path) {
  return getFavorites().includes(path);
}

function setFavorite(path, enabled) {
  if (!path) return;
  const current = getFavorites();
  const filtered = current.filter((p) => p !== path);
  const next = enabled ? [path, ...filtered] : filtered;
  writeStorage("favorites", next);

  // localStorage does not emit a storage event to other components in the same
  // browser window. Broadcast both the favorite-state change and a full library
  // refresh request so every Prompt Library node rebuilds its template tree and
  // quick lists from the same source of truth.
  try {
    window.dispatchEvent(new CustomEvent(FAVORITES_CHANGED_EVENT, {
      detail: { path, enabled, favorites: next.slice() },
    }));
    window.dispatchEvent(new CustomEvent(LIBRARY_CHANGED_EVENT, {
      detail: { reason: "favorites", path, enabled },
    }));
  } catch {}
}


function getSectionState() {
  return readStorage("sections", {
    library: false,
    recent: true,
    favorites: true,
  });
}

function setSectionState(key, value) {
  const current = getSectionState();
  current[key] = !!value;
  writeStorage("sections", current);
}

function getCollapsedFolders() {
  const value = readStorage("collapsed-folders", {});
  return value && typeof value === "object" ? value : {};
}

function setFolderCollapsed(path, collapsed) {
  const current = getCollapsedFolders();
  if (collapsed) current[path] = true;
  else delete current[path];
  writeStorage("collapsed-folders", current);
}

async function requestJSON(url, options = {}) {
  const response = await app.api.fetchApi(url, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  });
  if (!response.ok) {
    let detail = response.statusText;
    try { detail = (await response.text()) || detail; } catch {}
    throw new Error(detail);
  }
  return response.json();
}


function broadcastLibraryChanged(detail = {}) {
  try {
    window.dispatchEvent(new CustomEvent(LIBRARY_CHANGED_EVENT, { detail }));
  } catch {}
}

async function promptDialog(title, message, defaultValue = "") {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "pl-modal-overlay";
    const panel = document.createElement("div");
    panel.className = "pl-modal";
    const heading = document.createElement("div");
    heading.className = "pl-modal-title";
    heading.textContent = title;
    const label = document.createElement("div");
    label.className = "pl-modal-label";
    label.textContent = message;
    const input = document.createElement("input");
    input.type = "text";
    input.value = defaultValue;
    input.className = "pl-modal-input";
    const actions = document.createElement("div");
    actions.className = "pl-modal-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    const ok = document.createElement("button");
    ok.type = "button";
    ok.textContent = "OK";
    for (const button of [cancel, ok]) button.className = "pl-btn";
    const finish = (value) => { overlay.remove(); resolve(value); };
    cancel.addEventListener("click", () => finish(null));
    ok.addEventListener("click", () => finish(input.value.trim()));
    overlay.addEventListener("click", (e) => { if (e.target === overlay) finish(null); });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); finish(input.value.trim()); }
      if (e.key === "Escape") { e.preventDefault(); finish(null); }
    });
    actions.append(cancel, ok);
    panel.append(heading, label, input, actions);
    overlay.appendChild(panel);
    document.body.appendChild(overlay);
    setTimeout(() => { input.focus(); input.select(); }, 0);
  });
}

async function confirmDialog(title, message, actionLabel = "OK") {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "pl-modal-overlay";
    const panel = document.createElement("div");
    panel.className = "pl-modal";
    const heading = document.createElement("div");
    heading.className = "pl-modal-title";
    heading.textContent = title;
    const body = document.createElement("div");
    body.className = "pl-modal-body";
    body.textContent = message;
    const actions = document.createElement("div");
    actions.className = "pl-modal-actions";
    const cancel = document.createElement("button");
    cancel.type = "button"; cancel.textContent = "Cancel"; cancel.className = "pl-btn";
    const ok = document.createElement("button");
    ok.type = "button"; ok.textContent = actionLabel; ok.className = "pl-btn pl-btn-danger";
    const finish = (value) => { overlay.remove(); resolve(value); };
    cancel.addEventListener("click", () => finish(false));
    ok.addEventListener("click", () => finish(true));
    overlay.addEventListener("click", (e) => { if (e.target === overlay) finish(false); });
    actions.append(cancel, ok);
    panel.append(heading, body, actions);
    overlay.appendChild(panel);
    document.body.appendChild(overlay);
    setTimeout(() => ok.focus(), 0);
  });
}


function importDialog(groups = []) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "pl-modal-overlay";
    const panel = document.createElement("div");
    panel.className = "pl-modal pl-import-modal";
    const heading = document.createElement("div");
    heading.className = "pl-modal-title";
    heading.textContent = "Import Prompt";

    const label = document.createElement("div");
    label.className = "pl-modal-label";
    label.textContent = "Paste an existing prompt below.";

    const textarea = document.createElement("textarea");
    textarea.className = "pl-modal-textarea";
    textarea.placeholder = "masterpiece, best quality\nred hair, blue eyes\n// blurry";
    textarea.spellcheck = false;

    const targetLabel = document.createElement("div");
    targetLabel.className = "pl-modal-label pl-import-target-label";
    targetLabel.textContent = "Import into";
    const targetSelect = document.createElement("select");
    targetSelect.className = "pl-import-target";

    const outsideOption = document.createElement("option");
    outsideOption.value = "top-level";
    outsideOption.textContent = "Ungrouped";
    targetSelect.appendChild(outsideOption);

    groups.forEach((group, index) => {
      const option = document.createElement("option");
      option.value = `group:${index}`;
      option.textContent = `Group: ${group.name || `Group ${index + 1}`}`;
      targetSelect.appendChild(option);
    });

    const newGroupOption = document.createElement("option");
    newGroupOption.value = "new-group";
    newGroupOption.textContent = "New Group";
    targetSelect.appendChild(newGroupOption);

    const newGroupLabel = document.createElement("div");
    newGroupLabel.className = "pl-modal-label pl-import-new-group-label";
    newGroupLabel.textContent = "New group name";
    const newGroupInput = document.createElement("input");
    newGroupInput.type = "text";
    newGroupInput.className = "pl-modal-input pl-import-new-group-input";
    newGroupInput.value = "Imported";
    newGroupInput.style.display = "none";

    const sepLabel = document.createElement("div");
    sepLabel.className = "pl-modal-label pl-import-sep-label";
    sepLabel.textContent = "Delimiter";
    const separatorSelect = document.createElement("select");
    separatorSelect.className = "pl-import-separator";
    [
      ["newline", "Newline"],
      ["comma", "Comma"],
      ["comma_newline", "Comma＋Newline"],
      ["space", "Space"],
      ["none", "None"],
    ].forEach(([value, text]) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = text;
      separatorSelect.appendChild(option);
    });
    separatorSelect.value = "newline";

    const note = document.createElement("div");
    note.className = "pl-modal-note";
    note.textContent = "Lines beginning with // are imported as disabled. Only simple explicit weights such as (text:1.2) are normalized.";

    const actions = document.createElement("div");
    actions.className = "pl-modal-actions";
    const cancel = document.createElement("button");
    cancel.type = "button"; cancel.textContent = "Cancel"; cancel.className = "pl-btn";
    const ok = document.createElement("button");
    ok.type = "button"; ok.textContent = "Add"; ok.className = "pl-btn";

    const updateNewGroupVisibility = () => {
      const visible = targetSelect.value === "new-group";
      newGroupLabel.style.display = visible ? "block" : "none";
      newGroupInput.style.display = visible ? "block" : "none";
    };
    targetSelect.addEventListener("change", updateNewGroupVisibility);

    const finish = (value) => { overlay.remove(); resolve(value); };
    cancel.addEventListener("click", () => finish(null));
    ok.addEventListener("click", () => {
      let target = { kind: "top-level" };
      if (targetSelect.value.startsWith("group:")) {
        const index = Number(targetSelect.value.slice("group:".length));
        if (Number.isInteger(index) && index >= 0 && index < groups.length) {
          target = { kind: "group", index };
        }
      } else if (targetSelect.value === "new-group") {
        target = { kind: "new-group", name: newGroupInput.value.trim() || "Imported" };
      }
      finish({
        text: textarea.value,
        separator: separatorSelect.value,
        target,
      });
    });
    overlay.addEventListener("click", (e) => { if (e.target === overlay) finish(null); });
    textarea.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); finish(null); }
    });

    actions.append(cancel, ok);
    panel.append(heading, label, textarea, targetLabel, targetSelect, newGroupLabel, newGroupInput, sepLabel, separatorSelect, note, actions);
    overlay.appendChild(panel);
    document.body.appendChild(overlay);
    updateNewGroupVisibility();
    setTimeout(() => textarea.focus(), 0);
  });
}

function parseImportLine(rawText, disabled = false) {
  let text = String(rawText ?? "").trim();
  if (text.startsWith("//")) {
    disabled = true;
    text = text.slice(2).trim();
  }

  if (!text) {
    return { kind: "line", text: "", enabled: disabled, weight: 1.0 };
  }

  const explicitWeight = /^\(\s*([^()]+?)\s*:\s*(\d+(?:\.\d+)?|\.\d+)\s*\)$/.exec(text);
  if (explicitWeight) {
    const body = explicitWeight[1].trim();
    const weight = clampWeight(Number(explicitWeight[2]));
    if (!body) {
      return { kind: "line", text: "", enabled: disabled, weight: 1.0 };
    }
    return { kind: "line", text: body, enabled: !disabled, weight };
  }

  // Unsupported weight expressions are preserved verbatim. The importer only
  // normalizes the explicit single-level (text:weight) grammar above.

  // Deliberately do not interpret nested/continuous parentheses or other
  // advanced ComfyUI prompt syntax. They remain plain text.
  return { kind: "line", text, enabled: !disabled, weight: 1.0 };
}

function tokenizeImport(text, mode) {
  const source = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!source) return [];

  const physicalLines = source.split("\n");
  const out = [];
  const pushToken = (token, disabled) => {
    const cleaned = String(token ?? "").trim();
    if (!cleaned) return;
    out.push(parseImportLine(cleaned, disabled));
  };

  if (mode === "none") {
    const trimmed = source.trim();
    pushToken(trimmed, trimmed.startsWith("//"));
    return out;
  }

  for (const physicalLine of physicalLines) {
    let line = physicalLine;
    const comment = line.trimStart().startsWith("//");
    if (comment) line = line.trimStart().slice(2).replace(/^\s?/, "");

    if (mode === "newline") {
      pushToken(line, comment);
      continue;
    }
    if (mode === "comma" || mode === "comma_newline") {
      for (const token of line.split(",")) pushToken(token, comment);
      continue;
    }
    if (mode === "space") {
      for (const token of line.split(/\s+/)) pushToken(token, comment);
    }
  }
  return out;
}

function addStyleOnce() {
  if (document.getElementById("prompt-library-style")) return;
  const style = document.createElement("style");
  style.id = "prompt-library-style";
  style.textContent = `
    .pl-root { pointer-events:auto; display:flex; flex-direction:column; width:100%; height:100%; min-height:0; overflow:hidden; font-family:sans-serif; color:#ddd; font-size:12px; box-sizing:border-box; }
    .pl-root { position:relative; }
    .pl-root::before { content:""; position:absolute; left:0; right:0; top:0; height:2px; background:transparent; pointer-events:none; z-index:3; }
    .pl-root.pl-root-modified::before { background:#e3a84b; }
    .pl-title-dirty-marker { display:none; flex:0 0 auto; margin-left:3px; color:#f0b35a; font-size:12px; line-height:1; font-weight:800; }
    .pl-title-dirty-marker.visible { display:inline-block; }

.pl-rows-scroll {
    flex: 1 1 auto;
    min-height: 0;
    height: 0;
    overflow-y: auto;
    overflow-x: hidden;
}
.pl-root .pl-ungrouped-fixed {
    flex: 0 0 auto;
}


    .pl-toolbar { display:flex; gap:4px; align-items:center; margin-bottom:6px; flex-wrap:wrap; }
    .pl-toolbar select { flex:1 1 180px; min-width:120px; }
    .pl-btn { pointer-events:auto; border:1px solid #555; background:#262626; color:#eee; border-radius:4px; padding:3px 7px; cursor:pointer; }
    .pl-btn:hover { background:#333; }
    .pl-btn:disabled { opacity:.35; cursor:default; }
    .pl-btn-danger { background:#542626; border-color:#6b3434; color:#fff; }
    .pl-btn-danger:hover { background:#713333; }
    .pl-sep { width:72px; }
    .pl-statusbar { display:flex; align-items:center; gap:7px; min-height:18px; margin-bottom:4px; padding:2px 5px; border-left:3px solid transparent; border-radius:3px; transition:background-color .12s ease, border-color .12s ease; }
    .pl-statusbar.modified-state { background:rgba(160,120,60,.16); border-left-color:#d1a866; }
    .pl-template-name { min-width:0; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:11px; color:#bfc7cb; }
    .pl-dirty { font-size:10px; white-space:nowrap; }
    .pl-dirty.saved { color:#7fa48d; }
    .pl-dirty.modified { color:#ffd08a; font-weight:700; }
    .pl-history { display:flex; gap:4px; margin-bottom:5px; }
    .pl-history .pl-btn { min-width:36px; }
    .pl-row-toolbar { display:flex; gap:4px; align-items:center; flex-wrap:wrap; margin-bottom:5px; }
    .pl-row { display:grid; grid-template-columns:20px 22px minmax(0,1fr) 26px 42px 26px 30px; column-gap:3px; align-items:center; margin:2px 0; }
    .pl-row .pl-btn-danger { margin-left:7px; font-size:18px; line-height:1; padding:1px 4px; }
    .pl-drag-handle { display:flex; align-items:center; justify-content:center; height:24px; color:#888; cursor:grab; user-select:none; font-size:13px; opacity:.85; }
    .pl-drag-handle:hover { color:#bbb; opacity:1; }
    .pl-drag-handle:active { cursor:grabbing; }
    .pl-row.pl-dragging { opacity:.48; }
    .pl-row.pl-drag-target { outline:0; background:rgba(120,150,180,.08); border-radius:3px; box-shadow:inset 0 -2px 0 #8fc4ff; }
    .pl-row.pl-drag-target > .pl-drag-handle { color:#d8ecff; }
    .pl-row.disabled input[type=text] { opacity:.45; text-decoration:line-through; }
    .pl-row input[type=text] { width:100%; box-sizing:border-box; background:#24343e; color:#f4f7f8; border:1px solid #5f8193; border-radius:3px; padding:3px 5px; }
    .pl-weight { text-align:center; color:#aaa; font-variant-numeric:tabular-nums; font-weight:500; }
    .pl-weight.weight-low { color:#ff7777; font-weight:700; }
    .pl-weight.weight-high { color:#7fe08a; font-weight:700; }
    .pl-check { display:flex; justify-content:center; }
    .pl-status { color:#8ea0a8; font-size:10px; min-height:14px; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
    .pl-library { flex:0 0 auto; border-top:1px solid #444; padding-top:5px; margin-top:6px; }
    .pl-filebar { display:flex; gap:4px; align-items:center; margin-bottom:4px; flex-wrap:wrap; }
    .pl-searchbar { display:flex; gap:4px; align-items:center; margin:5px 0 4px; }
    .pl-search { width:100%; box-sizing:border-box; background:#24343e; color:#f4f7f8; border:1px solid #5f8193; border-radius:4px; padding:5px 7px; }
    .pl-search-count { color:#8ea0a8; font-size:10px; white-space:nowrap; }
    .pl-tree { max-height:165px; overflow:auto; background:rgba(0,0,0,.15); border:1px solid #3a3a3a; border-radius:4px; padding:3px; }
    .pl-entry { display:flex; align-items:center; gap:3px; padding:2px 3px; border-radius:3px; cursor:pointer; min-width:0; }
    .pl-entry:hover { background:rgba(255,255,255,.07); }
    .pl-entry.active { background:rgba(100,160,220,.18); }
    .pl-entry.editing { background:rgba(100,160,220,.28); border-left:3px solid #8fc4ff; padding-left:0 !important; }
    .pl-entry.editing .pl-name { color:#fff; font-weight:700; }
    .pl-disclosure { width:17px; height:18px; padding:0; border:0; background:transparent; color:#aaa; cursor:pointer; }
    .pl-icon { width:16px; text-align:center; flex:0 0 16px; }
    .pl-name { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .pl-pathhint { color:#8ea0a8; font-size:9px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .pl-favorite { border:0; background:transparent; color:#777; padding:1px 2px; cursor:pointer; font-size:13px; line-height:1; }
    .pl-favorite.active { color:#dfc15e; }
    .pl-subtree { margin-left:0; }
    .pl-section { border-top:1px solid #444; margin-top:6px; padding-top:4px; }
    .pl-section-header { width:100%; display:flex; align-items:center; gap:5px; border:0; background:transparent; color:#ddd; padding:3px 2px; cursor:pointer; text-align:left; }
    .pl-section-header:hover { background:rgba(255,255,255,.05); }
    .pl-section-chevron { width:13px; color:#9da8ad; }
    .pl-section-title { font-weight:600; }
    .pl-section-body { margin-top:3px; }
    .pl-quick-list { display:flex; flex-direction:column; gap:1px; max-height:120px; overflow:auto; }
    .pl-quick-item { display:flex; align-items:center; gap:4px; padding:3px 4px; border-radius:3px; cursor:pointer; }
    .pl-quick-item:hover { background:rgba(255,255,255,.07); }
    .pl-quick-icon { width:16px; flex:0 0 16px; }
    .pl-quick-text { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .pl-group { margin:4px 0 2px; border:1px solid #3d3d3d; border-radius:4px; background:rgba(255,255,255,.018); }
    .pl-group-header { display:grid; grid-template-columns:20px 18px 22px minmax(0,1fr) 28px; gap:3px; align-items:center; padding:3px 4px; background:rgba(70,110,145,.38); border-bottom:1px solid rgba(145,180,205,.32); }
    .pl-group-header .pl-btn-danger { font-size:16px; line-height:1; padding:1px 4px; }
    .pl-group-drag-handle { display:flex; align-items:center; justify-content:center; height:24px; color:#888; cursor:grab; user-select:none; font-size:13px; opacity:.85; }
    .pl-group-drag-handle:hover { color:#bbb; opacity:1; }
    .pl-group-drag-handle:active { cursor:grabbing; }
    .pl-group.pl-dragging { opacity:.48; }
    .pl-group.pl-drag-target { outline:1px dashed #8fc4ff; background:rgba(120,150,180,.10); border-radius:4px; }
    .pl-group-header.pl-drag-target { background:rgba(100,160,220,.25); }
    .pl-group-toggle { border:0; background:transparent; color:#aaa; cursor:pointer; padding:0; }
    .pl-group-name { width:100%; box-sizing:border-box; background:#24343e; color:#f4f7f8; border:1px solid #5f8193; border-radius:3px; padding:3px 5px; font-weight:600; }
    .pl-group-contents { padding:2px 3px 4px 18px; }
    .pl-group-disabled .pl-group-contents { opacity:.45; }
    .pl-modal-overlay { position:fixed; inset:0; z-index:100000; display:flex; align-items:center; justify-content:center; background:rgba(0,0,0,.55); }
    .pl-modal { width:min(460px,90vw); padding:16px; border:1px solid #555; border-radius:8px; background:#202020; color:#eee; box-shadow:0 12px 40px rgba(0,0,0,.5); font-family:sans-serif; }
    .pl-modal-title { font-weight:600; font-size:14px; margin-bottom:8px; }
    .pl-modal-label,.pl-modal-body { font-size:12px; color:#c8c8c8; margin-bottom:8px; white-space:pre-wrap; line-height:1.45; }
    .pl-modal-input { width:100%; box-sizing:border-box; padding:8px; border:1px solid #555; border-radius:4px; background:#111; color:#eee; }
    .pl-modal-textarea { width:100%; min-height:180px; box-sizing:border-box; resize:vertical; padding:8px; border:1px solid #555; border-radius:4px; background:#111; color:#eee; font-family:monospace; line-height:1.4; }
    .pl-import-sep-label { margin-top:10px; margin-bottom:4px; }
    .pl-import-separator { width:100%; box-sizing:border-box; padding:5px 6px; border:1px solid #555; border-radius:4px; background:#111; color:#eee; }
    .pl-import-target { width:100%; box-sizing:border-box; padding:5px 6px; border:1px solid #555; border-radius:4px; background:#111; color:#eee; margin-bottom:4px; }
    .pl-import-new-group-input { width:100%; box-sizing:border-box; margin-bottom:4px; }
    .pl-modal-note { margin-top:7px; font-size:10px; color:#8ea0a8; line-height:1.45; }
    .pl-modal-actions { display:flex; justify-content:flex-end; gap:6px; margin-top:12px; }
  `;
  document.head.appendChild(style);
}

function makeButton(text, title, onClick, danger = false) {
  const b = document.createElement("button");
  b.className = "pl-btn" + (danger ? " pl-btn-danger" : "");
  b.type = "button";
  b.textContent = text;
  b.title = title;
  const run = (e) => { e.preventDefault(); e.stopPropagation(); onClick(e); };
  b.addEventListener("pointerdown", (e) => e.stopPropagation());
  b.addEventListener("click", run);
  return b;
}

function flattenTree(node, out = []) {
  if (node.type === "file") out.push(node);
  for (const child of node.children || []) flattenTree(child, out);
  return out;
}

function buildFilteredTree(results) {
  const rootNode = { name: "", type: "folder", path: "", children: [] };
  const folders = new Map([["", rootNode]]);
  for (const result of results) {
    const parts = result.path.split("/");
    let parent = rootNode;
    let currentPath = "";
    parts.forEach((part, index) => {
      const isFile = index === parts.length - 1;
      const nextPath = currentPath ? `${currentPath}/${part}` : part;
      if (isFile) {
        parent.children.push({ name: part, type: "file", path: result.path, children: [] });
      } else {
        let folder = folders.get(nextPath);
        if (!folder) {
          folder = { name: part, type: "folder", path: nextPath, children: [] };
          folders.set(nextPath, folder);
          parent.children.push(folder);
        }
        parent = folder;
      }
      currentPath = nextPath;
    });
  }
  const sortTree = (node) => {
    node.children.sort((a, b) => {
      if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const child of node.children) sortTree(child);
  };
  sortTree(rootNode);
  return rootNode;
}

const initializedNodes = new WeakSet();

app.registerExtension({
  name: "openai.promptLibrary",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== NODE_TYPE) return;
    addStyleOnce();

    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function() {
      originalCreated?.apply(this, arguments);
      setupNode(this);
    };

    const originalConnectionsChange = nodeType.prototype.onConnectionsChange;
    nodeType.prototype.onConnectionsChange = function() {
      originalConnectionsChange?.apply(this, arguments);
      if (initializedNodes.has(this)) requestAnimationFrame(() => syncNodeDynamicInputs(this));
    };

    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function() {
      originalConfigure?.apply(this, arguments);
      if (initializedNodes.has(this)) requestAnimationFrame(() => syncNodeDynamicInputs(this));
    };
  },
});

function syncNodeDynamicInputs(node) {
  node.__promptLibrarySyncInputs?.();
}

function setupNode(node) {
  // Do not store initialization state on the LiteGraph node itself.
  // ComfyUI may clone/copy custom node properties during duplication, which
  // can make a newly duplicated node look initialized and skip its own UI.
  if (initializedNodes.has(node)) return;
  initializedNodes.add(node);

  node.size = [600, 560];

  const existing = node.widgets?.find((w) => w.name === "prompt_state");
  if (existing) {
    const idx = node.widgets.indexOf(existing);
    if (idx >= 0) node.widgets.splice(idx, 1);
  }

  let state = clone(DEFAULT_STATE);
  let savedSnapshot = JSON.stringify(state);
  let selectedEntry = { path: "", type: "root" };
  let treeCache = { name: "", type: "folder", path: "", children: [] };
  let searchTimer = null;
  let libraryCollapsed = false;
  let activeGroupItem = null;
  let selectedItemIndex = null;

  let history = [];
  let historyIndex = -1;
  let historyReplay = false;
  let pendingTextHistory = null;
  let textHistoryTimer = null;

  const root = document.createElement("div");
  root.className = "pl-root";

  const statusBar = document.createElement("div");
  statusBar.className = "pl-statusbar";
  const titleMarker = document.createElement("span");
  titleMarker.className = "pl-title-dirty-marker";
  titleMarker.textContent = "";
  titleMarker.title = "Unsaved";
  const templateName = document.createElement("div");
  templateName.className = "pl-template-name";
  templateName.textContent = "Template: (none selected)";
  const dirty = document.createElement("div");
  dirty.className = "pl-dirty saved";
  statusBar.append(templateName, dirty, titleMarker);
  root.appendChild(statusBar);

  const hint = document.createElement("div");
  hint.className = "pl-status";
  hint.textContent = "Connect to the last TEXT input to automatically add another input.";
  root.appendChild(hint);

  const fileToolbar = document.createElement("div");
  fileToolbar.className = "pl-toolbar";
  const fileSelect = document.createElement("select");
  fileSelect.className = "pl-drop";
  fileSelect.addEventListener("pointerdown", (e) => e.stopPropagation());
  fileSelect.addEventListener("change", async () => {
    if (fileSelect.value) await loadTemplate(fileSelect.value);
  });
  fileToolbar.appendChild(fileSelect);
  root.appendChild(fileToolbar);

  const historyToolbar = document.createElement("div");
  historyToolbar.className = "pl-history";
  const undoButton = makeButton("↶", "Undo", () => undo());
  const redoButton = makeButton("↷", "Redo", () => redo());
  historyToolbar.append(undoButton, redoButton);
  root.appendChild(historyToolbar);

  const rowToolbar = document.createElement("div");
  rowToolbar.className = "pl-row-toolbar";
  const getInsertAboveSelection = () => {
    return Number.isInteger(selectedItemIndex) && selectedItemIndex >= 0 && selectedItemIndex <= state.lines.length
      ? selectedItemIndex
      : state.lines.length;
  };

  const addLine = makeButton("＋ Line", "Add a prompt line", () => {
    const before = beginEdit();
    const insertAt = getInsertAboveSelection();
    state.lines.splice(insertAt, 0, { kind: "line", text: "", enabled: true, weight: 1.0 });
    selectedItemIndex = insertAt;
    finishEdit(before); markChanged(); renderRows();
  });
  const addGroup = makeButton("＋ Group", "Add a new prompt group", () => {
    const before = beginEdit();
    const insertAt = getInsertAboveSelection();
    state.lines.splice(insertAt, 0, { kind: "group", name: "New Group", enabled: true, collapsed: false });
    selectedItemIndex = insertAt;
    finishEdit(before); markChanged(); renderRows();
  });
  const separator = document.createElement("select");
  separator.className = "pl-sep";
  [[", ", "Comma"], [",", "Comma (tight)"], [" ", "Space"], ["\\n", "Newline"], ["", "None"]].forEach(([value, label]) => {
    const o = document.createElement("option"); o.value = value; o.textContent = label; separator.appendChild(o);
  });
  separator.value = separatorOptionValue(state.separator);
  separator.addEventListener("change", () => {
    const before = beginEdit(); state.separator = separator.value; finishEdit(before); markChanged();
  });
  
    historyToolbar.style.display = "inline-flex";
    historyToolbar.style.alignItems = "center";
    historyToolbar.style.alignSelf = "center";
    historyToolbar.style.gap = "4px";
    historyToolbar.style.transform = "translateY(1px)";rowToolbar.append(historyToolbar, (() => { const s = document.createElement("span"); s.style.width = "10px"; s.style.flex = "0 0 10px"; return s; })(), addLine, addGroup, separator);
  root.appendChild(rowToolbar);

  const rows = document.createElement("div");
    rows.className = "pl-rows-scroll";
    rows.style.flex = "1 1 auto";
    rows.style.height = "0px";
    rows.style.minHeight = "0";
    rows.style.overflowY = "auto";
    rows.style.overflowX = "hidden";
  root.appendChild(rows);

  const library = document.createElement("div");
  library.className = "pl-library";
  const libraryHeader = document.createElement("button");
  libraryHeader.type = "button";
  libraryHeader.className = "pl-section-header";
  const libraryChevron = document.createElement("span");
  libraryChevron.className = "pl-section-chevron";
  const libraryTitle = document.createElement("span");
  libraryTitle.className = "pl-section-title";
  libraryTitle.textContent = "Template Library";
  libraryHeader.append(libraryChevron, libraryTitle);
  library.appendChild(libraryHeader);
  const libraryBody = document.createElement("div");
  libraryBody.className = "pl-section-body";
  library.appendChild(libraryBody);
  root.appendChild(library);

  const filebar = document.createElement("div");
  filebar.className = "pl-filebar";
  const newFile = makeButton("＋ Create Template", "Create a new template", async () => {
    const name = await promptDialog("Create Template", "Template name (.json is added automatically)", "new_prompt");
    if (!name) return;
    const parent = selectedEntry.type === "folder" ? selectedEntry.path : parentFolderOf(state.path);
    try {
      const result = await requestJSON(`${API_PREFIX}/create`, {
        method: "POST",
        body: JSON.stringify({ parent, name, template: { separator: state.separator, lines: state.lines } }),
      });
      state.path = result.path;
      selectedEntry = { path: result.path, type: "file" };
      savedSnapshot = JSON.stringify(state);
      resetHistory();
      markChanged();
      touchRecent(result.path);
      await refreshTree(result.path);
      refreshQuickLists();
      broadcastLibraryChanged({ reason: "library-mutated" });
      setStatus(`Created: ${result.path}`);
    } catch (err) { window.alert(`Could not create: ${err.message}`); }
  });
  const newFolder = makeButton("📁＋", "New Folder", async () => {
    const name = await promptDialog("Create Folder", "Folder name", "new_folder");
    if (!name) return;
    const parent = selectedEntry.type === "folder" ? selectedEntry.path : parentFolderOf(state.path);
    try {
      const result = await requestJSON(`${API_PREFIX}/folder`, {
        method: "POST", body: JSON.stringify({ parent, name }),
      });
      selectedEntry = { path: result.path, type: "folder" };
      await refreshTree(state.path);
      setStatus(`Folder created: ${result.path}`);
    } catch (err) { window.alert(`Could not create folder: ${err.message}`); }
  });
  const rename = makeButton("Rename", "Rename the selected template/folder", async () => {
    if (!selectedEntry.path) return;
    const name = await promptDialog("Rename", "New name", basename(selectedEntry.path));
    if (!name) return;
    try {
      const result = await requestJSON(`${API_PREFIX}/rename`, {
        method: "POST", body: JSON.stringify({ path: selectedEntry.path, new_name: name }),
      });
      if (selectedEntry.type === "file" && state.path === selectedEntry.path) {
        state.path = result.path;
        selectedEntry.path = result.path;
        savedSnapshot = JSON.stringify(state);
        resetHistory();
      } else {
        selectedEntry.path = result.path;
      }
      await refreshTree(state.path);
      refreshQuickLists();
      broadcastLibraryChanged({ reason: "library-mutated" });
      markChanged();
    } catch (err) { window.alert(`Could not rename: ${err.message}`); }
  });
  const duplicate = makeButton("Duplicate", "Duplicate the selected template", async () => {
    if (selectedEntry.type !== "file" || !selectedEntry.path) {
      window.alert("Select a template to duplicate."); return;
    }
    try {
      const current = await requestJSON(`${API_PREFIX}/template?path=${encodeURIComponent(selectedEntry.path)}`);
      const defaultName = basename(selectedEntry.path).replace(/\.json$/i, "") + "_copy";
      const name = await promptDialog("Duplicate Template", "Name for the duplicate", defaultName);
      if (!name) return;
      const result = await requestJSON(`${API_PREFIX}/create`, {
        method: "POST",
        body: JSON.stringify({ parent: dirname(selectedEntry.path), name, template: current.template }),
      });
      state.path = result.path;
      selectedEntry = { path: result.path, type: "file" };
      savedSnapshot = JSON.stringify(state);
      resetHistory();
      markChanged();
      touchRecent(result.path);
      await refreshTree(result.path);
      refreshQuickLists();
      broadcastLibraryChanged({ reason: "library-mutated" });
      setStatus(`Duplicated: ${result.path}`);
    } catch (err) { window.alert(`Could not duplicate: ${err.message}`); }
  });
  const importButton = makeButton("Import", "Import an existing multi-line prompt", async () => {
    const groups = state.lines
      .map((item, index) => item?.kind === "group" ? { index, name: item.name } : null)
      .filter(Boolean);
    const result = await importDialog(groups);
    if (!result || !String(result.text ?? "").trim()) return;

    const importedLines = tokenizeImport(result.text, result.separator);
    if (!importedLines.length) return;

    const before = beginEdit();
    const target = result.target || { kind: "top-level" };

    if (target.kind === "new-group") {
      state.lines.push({ kind: "group", name: target.name || "Imported", enabled: true, collapsed: false });
      state.lines.push(...importedLines);
    } else if (target.kind === "group") {
      const groupIndex = Number(target.index);
      const targetGroupEntry = Number.isInteger(groupIndex) ? groups[groupIndex] : null;
      const actualGroupIndex = targetGroupEntry ? state.lines.indexOf(state.lines[targetGroupEntry.index]) : -1;
      if (actualGroupIndex >= 0 && state.lines[actualGroupIndex]?.kind === "group") {
        let insertIndex = state.lines.length;
        for (let i = actualGroupIndex + 1; i < state.lines.length; i++) {
          if (state.lines[i]?.kind === "group") { insertIndex = i; break; }
        }
        state.lines.splice(insertIndex, 0, ...importedLines);
      } else {
        const firstGroupIndex = state.lines.findIndex((item) => item?.kind === "group");
        const insertIndex = firstGroupIndex >= 0 ? firstGroupIndex : state.lines.length;
        state.lines.splice(insertIndex, 0, ...importedLines);
      }
    } else {
      // Top-level lines live before the first group in the current document model.
      const firstGroupIndex = state.lines.findIndex((item) => item?.kind === "group");
      const insertIndex = firstGroupIndex >= 0 ? firstGroupIndex : state.lines.length;
      state.lines.splice(insertIndex, 0, ...importedLines);
    }

    finishEdit(before);
    markChanged();
    renderRows();
    setStatus(`${importedLines.length} lines imported`);
  });

  const remove = makeButton("Delete", "Delete the selected empty folder/template", async () => {
    if (!selectedEntry.path) return;
    const ok = await confirmDialog("Delete", `${selectedEntry.path}

Delete this item?
Folders can only be deleted when empty.`, "Delete");
    if (!ok) return;
    try {
      await requestJSON(`${API_PREFIX}/delete`, { method: "POST", body: JSON.stringify({ path: selectedEntry.path }) });
      if (selectedEntry.type === "file" && state.path === selectedEntry.path) {
        const before = beginEdit();
        state = { ...clone(state), path: "", lines: [] };
        // Keep the deleted template's snapshot as the last-saved reference so the
        // now-empty editor is intentionally shown as "unsaved". The edit remains
        // part of the local undo history, allowing the user to restore the prior
        // in-editor content even though the file itself has been deleted.
        finishEdit(before);
        markChanged();
        renderRows();
      }
      selectedEntry = { path: "", type: "root" };
      if (state.path && getFavorites().includes(state.path)) setFavorite(state.path, false);
      await refreshTree(state.path);
      refreshQuickLists();
      broadcastLibraryChanged({ reason: "library-mutated" });
    } catch (err) { window.alert(`Could not delete: ${err.message}`); }
  }, true);
  const refreshButton = makeButton("↻ Refresh", "Refresh the template library (unsaved edits are preserved)", async () => {
    await refreshTree(state.path, { preserveStatus: false });
    setStatus("Library refreshed (unsaved edits were preserved)");
  });

  filebar.append(refreshButton, newFile, newFolder, rename, duplicate, importButton, remove);
  libraryBody.appendChild(filebar);

  const searchbar = document.createElement("div");
  searchbar.className = "pl-searchbar";
  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.className = "pl-search";
  searchInput.placeholder = "Search templates (name/path/content)";
  const searchCount = document.createElement("span");
  searchCount.className = "pl-search-count";
  searchbar.append(searchInput, searchCount);
  libraryBody.appendChild(searchbar);

  const tree = document.createElement("div");
  tree.className = "pl-tree";
  libraryBody.appendChild(tree);

  const recentSection = makeQuickSection("Recent Templates", "recent");
  const favoriteSection = makeQuickSection("Favorites", "favorites");
  libraryBody.append(favoriteSection.section, recentSection.section);

  const status = document.createElement("div");
  status.className = "pl-status";
  libraryBody.appendChild(status);

  function makeQuickSection(title, key) {
    const section = document.createElement("div");
    section.className = "pl-section";
    const header = document.createElement("button");
    header.type = "button";
    header.className = "pl-section-header";
    const chevron = document.createElement("span");
    chevron.className = "pl-section-chevron";
    const text = document.createElement("span");
    text.className = "pl-section-title";
    text.textContent = title;
    header.append(chevron, text);
    const body = document.createElement("div");
    body.className = "pl-section-body";
    section.append(header, body);
    header.addEventListener("click", () => {
      const sections = getSectionState();
      sections[key] = !sections[key];
      setSectionState(key, sections[key]);
      updateQuickSectionVisibility();
    });
    return { section, header, body, chevron, key };
  }

  const widget = node.addDOMWidget("prompt_state", "PROMPT_LIBRARY", root, {
    serialize: true,
    hideOnZoom: false,
    getValue() { return JSON.stringify(state); },
    setValue(v) {
      state = normalizeState(v);
      savedSnapshot = JSON.stringify(state);
      resetHistory();
      separator.value = separatorOptionValue(state.separator);
      renderRows();
      updateStatusBar();
      requestAnimationFrame(() => syncDynamicInputs());
      fileSelect.value = state.path;
    },
    getHeight() { return 32; },
  });
  widget.serializeValue = () => JSON.stringify(state);

  function updateHistoryButtons() {
    undoButton.disabled = historyIndex <= 0;
    redoButton.disabled = historyIndex < 0 || historyIndex >= history.length - 1;
  }

  function resetHistory() {
    history = [clone(state)];
    historyIndex = 0;
    pendingTextHistory = null;
    if (textHistoryTimer) { clearTimeout(textHistoryTimer); textHistoryTimer = null; }
    updateHistoryButtons();
  }

  function recordHistory(beforeState) {
    if (historyReplay || !beforeState || sameState(beforeState, state)) return;
    history = history.slice(0, historyIndex + 1);
    history.push(clone(state));
    if (history.length > HISTORY_LIMIT) history.shift();
    historyIndex = history.length - 1;
    updateHistoryButtons();
  }

  function beginEdit() { return historyReplay ? null : clone(state); }
  function finishEdit(beforeState) { if (beforeState) recordHistory(beforeState); }

  function beginTextEdit() {
    if (historyReplay || pendingTextHistory) return;
    pendingTextHistory = clone(state);
    if (textHistoryTimer) clearTimeout(textHistoryTimer);
    textHistoryTimer = setTimeout(() => finalizePendingTextEdit(), 650);
  }

  function finalizePendingTextEdit() {
    if (pendingTextHistory) {
      recordHistory(pendingTextHistory);
      pendingTextHistory = null;
    }
    if (textHistoryTimer) { clearTimeout(textHistoryTimer); textHistoryTimer = null; }
  }

  function undo() {
    finalizePendingTextEdit();
    if (historyIndex <= 0) return;
    historyIndex -= 1;
    historyReplay = true;
    state = clone(history[historyIndex]);
    separator.value = separatorOptionValue(state.separator);
    renderRows();
    fileSelect.value = state.path;
    historyReplay = false;
    markChanged();
    updateHistoryButtons();
  }

  function redo() {
    finalizePendingTextEdit();
    if (historyIndex >= history.length - 1) return;
    historyIndex += 1;
    historyReplay = true;
    state = clone(history[historyIndex]);
    separator.value = separatorOptionValue(state.separator);
    renderRows();
    fileSelect.value = state.path;
    historyReplay = false;
    markChanged();
    updateHistoryButtons();
  }

  function updateStatusBar() {
    templateName.textContent = state.path ? `Template: ${state.path}` : "Template: (none selected)";
    const isSaved = JSON.stringify(state) === savedSnapshot;
    dirty.textContent = isSaved ? "✓ Saved" : "● Unsaved";
    dirty.className = `pl-dirty ${isSaved ? "saved" : "modified"}`;
    const isModified = !isSaved;
    statusBar.classList.toggle("modified-state", isModified);
    root.classList.toggle("pl-root-modified", isModified);
    titleMarker.classList.toggle("visible", isModified);
  }

  function setStatus(message) { status.textContent = message; }

  function markChanged() {
    updateStatusBar();
    if (node.graph) node.graph.setDirtyCanvas(true, true);
    if (node.onPropertyChanged) node.onPropertyChanged("prompt_state", JSON.stringify(state));
  }

  function dynamicInputs() {
    return (node.inputs || [])
      .map((slot, index) => ({ slot, index }))
      .filter(({ slot }) => /^text_in(?:_\d+)?$/.test(slot?.name || ""))
      .sort((a, b) => inputIndex(a.slot.name) - inputIndex(b.slot.name));
  }

  function inputIndex(name) {
    if (name === "text_in") return 1;
    const match = /^text_in_(\d+)$/.exec(name || "");
    return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
  }

  function isConnectedSlot(slot) {
    return !!slot?.link || (Array.isArray(slot?.links) && slot.links.length > 0);
  }

  function syncDynamicInputs() {
    if (!Array.isArray(node.inputs)) return;
    let slots = dynamicInputs();
    if (!slots.length) {
      node.addInput("text_in", "STRING");
      slots = dynamicInputs();
    }
    let last = slots[slots.length - 1]?.slot;
    if (last && isConnectedSlot(last)) {
      node.addInput(`text_in_${inputIndex(last.name) + 1}`, "STRING");
    }
    slots = dynamicInputs();
    while (slots.length > 1) {
      const tail = slots[slots.length - 1];
      const prev = slots[slots.length - 2];
      if (isConnectedSlot(tail.slot) || isConnectedSlot(prev.slot)) break;
      node.removeInput(tail.index);
      slots = dynamicInputs();
    }
    slots = dynamicInputs();
    slots.forEach(({ slot }, position) => {
      const wanted = position === 0 ? "text_in" : `text_in_${position + 1}`;
      if (slot.name !== wanted && !isConnectedSlot(slot)) slot.name = wanted;
    });
  }

  node.__promptLibrarySyncInputs = syncDynamicInputs;

  function updateQuickSectionVisibility() {
    const sections = getSectionState();
    const map = [favoriteSection, recentSection];
    for (const item of map) {
      const open = !sections[item.key];
      item.body.style.display = open ? "block" : "none";
      item.chevron.textContent = open ? "▼" : "▶";
    }
    libraryBody.style.display = libraryCollapsed ? "none" : "block";
    libraryChevron.textContent = libraryCollapsed ? "▶" : "▼";
  }

  libraryHeader.addEventListener("click", () => {
    libraryCollapsed = !libraryCollapsed;
    updateQuickSectionVisibility();
  });

  function renderRows() {
    root.querySelectorAll(".pl-ungrouped-fixed").forEach((el) => el.remove());
    rows.innerHTML = "";
    rows.classList.remove("pl-line-drag-active");

    const clearDragTargets = () => {
      rows.querySelectorAll(".pl-drag-target, .pl-drag-over").forEach((el) => {
        el.classList.remove("pl-drag-target", "pl-drag-over");
      });
    };

    const getPayload = (e) => {
      if (activeDragPayload) return activeDragPayload;
      try {
        const raw = e?.dataTransfer?.getData("text/plain");
        return raw ? JSON.parse(raw) : null;
      } catch {
        return null;
      }
    };

    const validLinePayload = (payload) => {
      const i = Number(payload?.index);
      return payload?.kind === "line" && Number.isInteger(i) && i >= 0 && i < state.lines.length && state.lines[i]?.kind === "line";
    };

    const validGroupPayload = (payload) => {
      const i = Number(payload?.index);
      return payload?.kind === "group" && Number.isInteger(i) && i >= 0 && i < state.lines.length && state.lines[i]?.kind === "group";
    };

    const moveLineToGroupHeader = (fromIndex, groupItem) => {
      if (!Number.isInteger(fromIndex) || fromIndex < 0 || fromIndex >= state.lines.length || state.lines[fromIndex]?.kind !== "line") return false;
      const groupIndex = state.lines.indexOf(groupItem);
      if (groupIndex < 0) return false;
      if (fromIndex === groupIndex + 1) return false;
      const before = beginEdit();
      const [moved] = state.lines.splice(fromIndex, 1);
      const refreshedGroupIndex = state.lines.indexOf(groupItem);
      state.lines.splice(refreshedGroupIndex + 1, 0, moved);
      selectedItemIndex = refreshedGroupIndex + 1;
      finishEdit(before);
      markChanged();
      renderRows();
      return true;
    };

    const moveLineToGroup = (fromIndex, groupItem) => {
      if (!Number.isInteger(fromIndex) || fromIndex < 0 || fromIndex >= state.lines.length || state.lines[fromIndex]?.kind !== "line") return false;
      const currentGroupIndex = state.lines.indexOf(groupItem);
      if (currentGroupIndex < 0) return false;
      const before = beginEdit();
      const [moved] = state.lines.splice(fromIndex, 1);
      const refreshedGroupIndex = state.lines.indexOf(groupItem);
      let insertIndex = state.lines.findIndex((entry, i) => i > refreshedGroupIndex && entry.kind === "group");
      if (insertIndex === -1) insertIndex = state.lines.length;
      state.lines.splice(insertIndex, 0, moved);
      finishEdit(before);
      markChanged();
      renderRows();
      return true;
    };

    const moveLineToTopLevel = (fromIndex) => {
      if (!Number.isInteger(fromIndex) || fromIndex < 0 || fromIndex >= state.lines.length || state.lines[fromIndex]?.kind !== "line") return false;
      const before = beginEdit();
      const [moved] = state.lines.splice(fromIndex, 1);
      const firstGroupIndex = state.lines.findIndex((entry) => entry.kind === "group");
      state.lines.splice(firstGroupIndex === -1 ? state.lines.length : firstGroupIndex, 0, moved);
      finishEdit(before);
      markChanged();
      renderRows();
      return true;
    };

    const moveLineToRow = (fromIndex, targetIndex) => {
      if (!Number.isInteger(fromIndex) || !Number.isInteger(targetIndex)) return false;
      if (fromIndex < 0 || fromIndex >= state.lines.length || state.lines[fromIndex]?.kind !== "line") return false;
      if (targetIndex < 0 || targetIndex >= state.lines.length || state.lines[targetIndex]?.kind !== "line") return false;
      if (fromIndex === targetIndex) return false;
      const before = beginEdit();
      const [moved] = state.lines.splice(fromIndex, 1);
      // The visual indicator is the target row's bottom edge, so drop means
      // "insert immediately after this row" rather than before it.
      const adjustedTargetIndex = fromIndex < targetIndex ? targetIndex - 1 : targetIndex;
      state.lines.splice(adjustedTargetIndex + 1, 0, moved);
      finishEdit(before);
      markChanged();
      renderRows();
      return true;
    };

    const moveGroup = (fromIndex, targetIndex) => {
      if (!Number.isInteger(fromIndex) || !Number.isInteger(targetIndex)) return false;
      if (fromIndex < 0 || fromIndex >= state.lines.length || state.lines[fromIndex]?.kind !== "group") return false;
      if (targetIndex < 0 || targetIndex >= state.lines.length || state.lines[targetIndex]?.kind !== "group") return false;
      if (fromIndex === targetIndex) return false;

      const nextGroupIndex = (groupIndex) => {
        const next = state.lines.findIndex((entry, i) => i > groupIndex && entry.kind === "group");
        return next === -1 ? state.lines.length : next;
      };

      const before = beginEdit();
      const sourceEnd = nextGroupIndex(fromIndex);
      const targetEnd = nextGroupIndex(targetIndex);
      const sourceBlock = state.lines.slice(fromIndex, sourceEnd);
      const targetBlock = state.lines.slice(targetIndex, targetEnd);

      if (fromIndex < targetIndex) {
        const prefix = state.lines.slice(0, fromIndex);
        const middle = state.lines.slice(sourceEnd, targetIndex);
        const suffix = state.lines.slice(targetEnd);
        state.lines = [...prefix, ...targetBlock, ...middle, ...sourceBlock, ...suffix];
      } else {
        const prefix = state.lines.slice(0, targetIndex);
        const middle = state.lines.slice(targetEnd, fromIndex);
        const suffix = state.lines.slice(sourceEnd);
        state.lines = [...prefix, ...sourceBlock, ...middle, ...targetBlock, ...suffix];
      }

      finishEdit(before);
      markChanged();
      renderRows();
      return true;
    };

    const appendLineRow = (lineIndex, line, parentEl, groupDisabled = false, groupItem = null) => {
      const row = document.createElement("div");
      row.className = "pl-row" + ((!line.enabled || groupDisabled) ? " disabled" : "");
      row.dataset.lineIndex = String(lineIndex);

      const dragHandle = document.createElement("div");
      dragHandle.className = "pl-drag-handle";
      dragHandle.textContent = "⋮⋮";
      dragHandle.title = "Drag to reorder or move between groups";
      dragHandle.draggable = true;
      dragHandle.addEventListener("pointerdown", (e) => e.stopPropagation());
      dragHandle.addEventListener("dragstart", (e) => {
        e.stopPropagation();
        row.classList.add("pl-dragging");
        activeDragPayload = { kind: "line", index: lineIndex };
        rows.classList.add("pl-line-drag-active");
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", JSON.stringify(activeDragPayload));
      });
      dragHandle.addEventListener("dragend", () => {
        row.classList.remove("pl-dragging");
        activeDragPayload = null;
        rows.classList.remove("pl-line-drag-active");
        clearDragTargets();
      });

      const checkWrap = document.createElement("label");
      checkWrap.className = "pl-check";
      const check = document.createElement("input");
      check.type = "checkbox"; check.checked = line.enabled; check.title = "Enabled / commented out";
      check.addEventListener("change", () => { const before = beginEdit(); line.enabled = check.checked; finishEdit(before); markChanged(); });
      checkWrap.appendChild(check);

      const input = document.createElement("input");
      input.type = "text"; input.value = line.text; input.placeholder = "prompt phrase"; input.spellcheck = false;
      input.addEventListener("focus", () => { activeGroupItem = groupItem; selectedItemIndex = lineIndex; });
      input.addEventListener("input", () => { beginTextEdit(); line.text = input.value; markChanged(); });
      input.addEventListener("blur", finalizePendingTextEdit);

      const minus = makeButton("－", "Decrease weight by 0.1", () => { const before = beginEdit(); line.weight = clampWeight(line.weight - 0.1); updateWeightAppearance(); finishEdit(before); markChanged(); });
      const weight = document.createElement("div");
      weight.className = "pl-weight";
      const updateWeightAppearance = () => {
        weight.textContent = line.weight.toFixed(1);
        weight.classList.toggle("weight-low", line.weight <= 0.9);
        weight.classList.toggle("weight-high", line.weight >= 1.1);
      };
      updateWeightAppearance();
      const plus = makeButton("＋", "Increase weight by 0.1", () => { const before = beginEdit(); line.weight = clampWeight(line.weight + 0.1); updateWeightAppearance(); finishEdit(before); markChanged(); });
      const del = makeButton("×", "Delete this line", () => { const before = beginEdit(); state.lines.splice(lineIndex, 1); finishEdit(before); markChanged(); renderRows(); }, true);
      row.append(dragHandle, checkWrap, input, minus, weight, plus, del);
      parentEl.appendChild(row);
    };

    const topLevelDropZone = document.createElement("div");
    topLevelDropZone.className = "pl-drop-zone pl-ungrouped-drop-zone pl-ungrouped-fixed";
    topLevelDropZone.textContent = "Drop here to ungroup";
    root.insertBefore(topLevelDropZone, rows);

    let activeGroup = null;
    let groupContainer = rows;

    state.lines.forEach((item, index) => {
      if (item.kind === "group") {
        activeGroup = item;
        const group = document.createElement("div");
        group.className = "pl-group" + (item.enabled ? "" : " pl-group-disabled");
        group.dataset.groupIndex = String(index);

        const header = document.createElement("div");
        header.className = "pl-group-header";

        const groupDrag = document.createElement("div");
        groupDrag.className = "pl-group-drag-handle";
        groupDrag.textContent = "⋮⋮";
        groupDrag.title = "Drag to reorder groups";
        groupDrag.draggable = true;
        groupDrag.addEventListener("pointerdown", (e) => e.stopPropagation());
        groupDrag.addEventListener("dragstart", (e) => {
          e.stopPropagation();
          group.classList.add("pl-dragging");
          activeDragPayload = { kind: "group", index };
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", JSON.stringify(activeDragPayload));
        });
        groupDrag.addEventListener("dragend", () => {
          group.classList.remove("pl-dragging");
          activeDragPayload = null;
          rows.classList.remove("pl-line-drag-active");
          clearDragTargets();
        });

        const toggle = document.createElement("button");
        toggle.type = "button"; toggle.className = "pl-group-toggle"; toggle.textContent = item.collapsed ? "▶" : "▼"; toggle.title = "Collapse group";
        toggle.addEventListener("click", () => { const before = beginEdit(); item.collapsed = !item.collapsed; finishEdit(before); markChanged(); renderRows(); });

        const checkWrap = document.createElement("label"); checkWrap.className = "pl-check";
        const check = document.createElement("input"); check.type = "checkbox"; check.checked = item.enabled; check.title = "Enable / disable group";
        check.addEventListener("change", () => { const before = beginEdit(); item.enabled = check.checked; finishEdit(before); markChanged(); renderRows(); });
        checkWrap.appendChild(check);

        const name = document.createElement("input"); name.type = "text"; name.className = "pl-group-name"; name.value = item.name; name.title = "Group name";
        name.addEventListener("focus", () => { activeGroupItem = item; selectedItemIndex = index; });
        name.addEventListener("input", () => { beginTextEdit(); item.name = name.value; markChanged(); });
        name.addEventListener("blur", finalizePendingTextEdit);

        const del = makeButton("×", "Delete group (keep its lines)", () => { const before = beginEdit(); state.lines.splice(index, 1); finishEdit(before); markChanged(); renderRows(); }, true);
        header.append(groupDrag, toggle, checkWrap, name, del);

        const contents = document.createElement("div");
        contents.className = "pl-group-contents";
        contents.dataset.groupIndex = String(index);
        group.append(header, contents);
        rows.appendChild(group);

        groupContainer = contents;
        if (!item.collapsed) groupContainer.style.display = "block"; else groupContainer.style.display = "none";
        return;
      }

      const groupDisabled = !!activeGroup && !activeGroup.enabled;
      const parentEl = activeGroup ? groupContainer : rows;
      appendLineRow(index, item, parentEl, groupDisabled, activeGroup);
    });

    function refreshLineDragTargets(e) {
      const payload = getPayload(e);
      if (!validLinePayload(payload)) return false;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "move";
      clearDragTargets();

      const target = e.target instanceof Element ? e.target.closest(".pl-row, .pl-group-header, .pl-group-contents, .pl-ungrouped-drop-zone") : null;
      if (!target || !rows.contains(target)) return true;
      target.classList.add("pl-drag-target");
      return true;
    }

    rows.addEventListener("dragover", refreshLineDragTargets);
    rows.addEventListener("dragenter", refreshLineDragTargets);
    rows.addEventListener("dragleave", (e) => {
      if (!rows.contains(e.relatedTarget)) clearDragTargets();
    });
    rows.addEventListener("drop", (e) => {
      const payload = getPayload(e);
      if (!validLinePayload(payload)) return;
      e.preventDefault();
      e.stopPropagation();
      const target = e.target instanceof Element ? e.target.closest(".pl-row, .pl-group-header, .pl-group-contents, .pl-ungrouped-drop-zone") : null;
      clearDragTargets();
      const fromIndex = Number(payload.index);
      activeDragPayload = null;
      rows.classList.remove("pl-line-drag-active");
      if (!target || !rows.contains(target)) return;

      if (target.classList.contains("pl-ungrouped-drop-zone")) {
        moveLineToTopLevel(fromIndex);
        return;
      }

      const groupEl = target.closest(".pl-group");
      if (target.classList.contains("pl-group-header") || target.classList.contains("pl-group-contents")) {
        const groupIndex = Number(groupEl?.dataset.groupIndex);
        if (Number.isInteger(groupIndex) && state.lines[groupIndex]?.kind === "group") moveLineToGroupHeader(fromIndex, state.lines[groupIndex]);
        return;
      }

      if (target.classList.contains("pl-row")) {
        moveLineToRow(fromIndex, Number(target.dataset.lineIndex));
      }
    });

    rows.querySelectorAll(".pl-group").forEach((group) => {
      group.addEventListener("dragover", (e) => {
        const payload = getPayload(e);
        if (!validGroupPayload(payload)) return;
        const targetIndex = Number(group.dataset.groupIndex);
        if (payload.index === targetIndex) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "move";
        clearDragTargets();
        group.classList.add("pl-drag-target");
      });
      group.addEventListener("drop", (e) => {
        const payload = getPayload(e);
        if (!validGroupPayload(payload)) return;
        const targetIndex = Number(group.dataset.groupIndex);
        if (payload.index === targetIndex) return;
        e.preventDefault();
        e.stopPropagation();
        clearDragTargets();
        activeDragPayload = null;
        moveGroup(Number(payload.index), targetIndex);
      });
    });

    rows.querySelectorAll(".pl-group-header").forEach((header) => {
      header.addEventListener("dragover", (e) => {
        const payload = getPayload(e);
        if (!validLinePayload(payload)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "move";
        clearDragTargets();
        header.classList.add("pl-drag-target");
      });
      header.addEventListener("drop", (e) => {
        const payload = getPayload(e);
        if (!validLinePayload(payload)) return;
        e.preventDefault();
        e.stopPropagation();
        const group = header.closest(".pl-group");
        const groupIndex = Number(group?.dataset.groupIndex);
        clearDragTargets();
        activeDragPayload = null;
        if (Number.isInteger(groupIndex) && state.lines[groupIndex]?.kind === "group") moveLineToGroupHeader(Number(payload.index), state.lines[groupIndex]);
      });
    });
  }

  function folderIsCollapsed(path) { return !!getCollapsedFolders()[path]; }

  function renderTreeNode(nodeInfo, parentEl, depth = 0) {
    if (nodeInfo.path === "" && nodeInfo.type === "folder") {
      for (const child of nodeInfo.children || []) renderTreeNode(child, parentEl, depth);
      return;
    }
    const wrapper = document.createElement("div");
    const entry = document.createElement("div");
    entry.className = "pl-entry" + (selectedEntry.path === nodeInfo.path ? " active" : "") + (nodeInfo.type === "file" && state.path === nodeInfo.path ? " editing" : "");
    entry.style.paddingLeft = `${3 + depth * 12}px`;

    if (nodeInfo.type === "folder") {
      const disclosure = document.createElement("button");
      disclosure.type = "button"; disclosure.className = "pl-disclosure"; disclosure.textContent = folderIsCollapsed(nodeInfo.path) ? "▶" : "▼";
      disclosure.title = "Collapse / expand folder";
      disclosure.addEventListener("click", (e) => {
        e.preventDefault(); e.stopPropagation();
        setFolderCollapsed(nodeInfo.path, !folderIsCollapsed(nodeInfo.path));
        rerenderVisibleTree();
      });
      entry.appendChild(disclosure);
    } else {
      const spacer = document.createElement("span"); spacer.style.width = "17px"; entry.appendChild(spacer);
    }

    const icon = document.createElement("span"); icon.className = "pl-icon"; icon.textContent = nodeInfo.type === "folder" ? "📁" : "📄";
    const name = document.createElement("span"); name.className = "pl-name"; name.textContent = nodeInfo.name;
    entry.append(icon, name);

    if (nodeInfo.type === "file") {
      const star = document.createElement("button");
      star.type = "button"; star.className = "pl-favorite" + (isFavorite(nodeInfo.path) ? " active" : ""); star.textContent = isFavorite(nodeInfo.path) ? "★" : "☆"; star.title = "Toggle favorite";
      star.addEventListener("click", (e) => {
        e.preventDefault(); e.stopPropagation();
        setFavorite(nodeInfo.path, !isFavorite(nodeInfo.path));
        star.classList.toggle("active", isFavorite(nodeInfo.path));
        star.textContent = isFavorite(nodeInfo.path) ? "★" : "☆";
        refreshQuickLists();
      });
      entry.appendChild(star);
    }

    entry.addEventListener("click", () => {
      selectedEntry = { path: nodeInfo.path, type: nodeInfo.type };
      tree.querySelectorAll(".pl-entry").forEach((el) => el.classList.remove("active"));
      entry.classList.add("active");
      fileSelect.value = nodeInfo.type === "file" ? nodeInfo.path : "";
      setStatus(nodeInfo.type === "folder" ? `Folder: ${nodeInfo.path}` : `Template: ${nodeInfo.path} (double-click to load)`);
    });
    entry.addEventListener("dblclick", async (e) => {
      e.preventDefault();
      if (nodeInfo.type === "file") await loadTemplate(nodeInfo.path);
    });

    wrapper.appendChild(entry);
    if (nodeInfo.type === "folder" && !folderIsCollapsed(nodeInfo.path)) {
      const sub = document.createElement("div"); sub.className = "pl-subtree";
      for (const child of nodeInfo.children || []) renderTreeNode(child, sub, depth + 1);
      wrapper.appendChild(sub);
    }
    parentEl.appendChild(wrapper);
  }

  function rerenderVisibleTree() {
    tree.innerHTML = "";
    if (searchInput.value.trim()) searchTemplates(searchInput.value);
    else renderTreeNode(treeCache, tree, 0);
  }

  async function searchTemplates(query) {
    const q = query.trim();
    tree.innerHTML = "";
    if (!q) {
      tree.classList.remove("pl-searching");
      searchCount.textContent = "";
      renderTreeNode(treeCache, tree, 0);
      return;
    }
    try {
      const data = await requestJSON(`${API_PREFIX}/search?q=${encodeURIComponent(q)}`, { method: "GET", headers: {} });
      tree.classList.add("pl-searching");
      const results = data.results || [];
      renderTreeNode(buildFilteredTree(results), tree, 0);
      searchCount.textContent = `${results.length} results`;
    } catch (err) {
      searchCount.textContent = "Search error";
      setStatus(`Search failed: ${err.message}`);
    }
  }

  let libraryRefreshTimer = null;

  const handleFavoritesChanged = () => {
    // Favorite state is global. Re-read the complete library for every node so
    // tree stars and quick lists cannot diverge between node instances.
    scheduleLibraryRefresh();
  };
  const handleLibraryChanged = () => {
    scheduleLibraryRefresh();
  };
  window.addEventListener(FAVORITES_CHANGED_EVENT, handleFavoritesChanged);
  window.addEventListener(LIBRARY_CHANGED_EVENT, handleLibraryChanged);

  function scheduleLibraryRefresh() {
    if (libraryRefreshTimer) clearTimeout(libraryRefreshTimer);
    libraryRefreshTimer = setTimeout(() => {
      libraryRefreshTimer = null;
      refreshTree(state.path, { preserveStatus: true });
    }, 0);
  }

  function refreshQuickLists() {
    // Do not derive the global favorite set from this node's potentially stale
    // tree cache. Doing so can overwrite favorites created by another node.
    // The filesystem is authoritative only for pruning in refreshTree().
    const recent = getRecent();
    const favorites = getFavorites();
    renderQuickList(favoriteSection.body, favorites, "No favorites");
    renderQuickList(recentSection.body, recent, "No recent templates");
    updateQuickSectionVisibility();
  }

  function renderQuickList(container, paths, emptyText) {
    container.innerHTML = "";
    const list = document.createElement("div"); list.className = "pl-quick-list";
    if (!paths.length) {
      const empty = document.createElement("div"); empty.className = "pl-status"; empty.textContent = emptyText; list.appendChild(empty);
    }
    for (const path of paths) {
      const item = document.createElement("div"); item.className = "pl-quick-item"; item.title = path;
      const icon = document.createElement("span"); icon.className = "pl-quick-icon"; icon.textContent = "📄";
      const text = document.createElement("span"); text.className = "pl-quick-text"; text.textContent = path;
      const star = document.createElement("button"); star.type = "button"; star.className = "pl-favorite" + (isFavorite(path) ? " active" : ""); star.textContent = isFavorite(path) ? "★" : "☆";
      star.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); setFavorite(path, !isFavorite(path)); refreshQuickLists(); });
      item.append(icon, text, star);
      item.addEventListener("click", () => loadTemplate(path));
      list.appendChild(item);
    }
    container.appendChild(list);
  }

  async function refreshTree(selectPath = state.path, options = {}) {
    try {
      const data = await requestJSON(`${API_PREFIX}/tree`, { method: "GET", headers: {} });
      treeCache = data;
      tree.innerHTML = "";
      if (searchInput.value.trim()) await searchTemplates(searchInput.value);
      else renderTreeNode(data, tree, 0);

      const files = flattenTree(data).sort((a, b) => a.path.localeCompare(b.path));
      const available = new Set(files.map((entry) => entry.path));
      const storedFavorites = getFavorites();
      const validFavorites = storedFavorites.filter((path) => available.has(path));
      if (validFavorites.length !== storedFavorites.length) {
        writeStorage("favorites", validFavorites);
      }
      const storedRecent = getRecent();
      const validRecent = storedRecent.filter((path) => available.has(path));
      if (validRecent.length !== storedRecent.length) {
        setRecent(validRecent);
      }
      fileSelect.innerHTML = "";
      const empty = document.createElement("option"); empty.value = ""; empty.textContent = "(Select a template)"; fileSelect.appendChild(empty);
      for (const file of files) {
        const o = document.createElement("option"); o.value = file.path; o.textContent = file.path; fileSelect.appendChild(o);
      }
      fileSelect.value = files.some((f) => f.path === selectPath) ? selectPath : "";
      if (!options.preserveStatus) setStatus(`Library: ${files.length} templates`);
      refreshQuickLists();
    } catch (err) {
      setStatus(`Could not read library: ${err.message}`);
    }
  }

  async function loadTemplate(path) {
    if (!path) return;
    try {
      const result = await requestJSON(`${API_PREFIX}/template?path=${encodeURIComponent(path)}`, { method: "GET", headers: {} });
      state.path = result.path;
      selectedEntry = { path: result.path, type: "file" };
      state.separator = result.template.separator;
      state.lines = result.template.lines;
      separator.value = separatorOptionValue(state.separator);
      savedSnapshot = JSON.stringify(state);
      resetHistory();
      renderRows();
      fileSelect.value = state.path;
      rerenderVisibleTree();
      touchRecent(state.path);
      markChanged();
      refreshQuickLists();
      setStatus(`Loaded: ${state.path}`);
    } catch (err) { window.alert(`Could not load: ${err.message}`); }
  }

  const overwrite = makeButton("Overwrite", "Overwrite the selected template", async () => {
    if (!state.path) { window.alert("Select a template to overwrite."); return; }
    try {
      await requestJSON(`${API_PREFIX}/template`, {
        method: "POST",
        body: JSON.stringify({ path: state.path, template: { separator: state.separator, lines: state.lines } }),
      });
      savedSnapshot = JSON.stringify(state);
      resetHistory();
      markChanged();
      touchRecent(state.path);
      setStatus(`Overwritten: ${state.path}`);
      await refreshTree(state.path);
      broadcastLibraryChanged({ reason: "library-mutated" });
    } catch (err) { window.alert(`Could not overwrite: ${err.message}`); }
  });
  filebar.insertBefore(overwrite, duplicate);

  searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => searchTemplates(searchInput.value), 180);
  });
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { searchInput.value = ""; searchTemplates(""); }
  });

  resetHistory();
  separator.value = separatorOptionValue(state.separator);
  renderRows();
  updateStatusBar();
  updateQuickSectionVisibility();
  refreshQuickLists();
  syncNodeDynamicInputs(node);
  refreshTree(state.path);
}

