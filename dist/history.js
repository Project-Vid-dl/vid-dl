import { invoke } from "./vendor/core.js";
import { escHtml } from "./utils.js";
import { formatFileSizeLabel, parseFileSizeToBytes } from "./units.js";
import { writeText } from "./vendor/plugin-clipboard-manager/dist-js/index.js";
import { open, confirm } from "./vendor/plugin-dialog/dist-js/index.js";
import { showToast } from "./error-handling.js";
import {
  _historyCache,
  setHistoryCache
} from "./state.js";
import {
  emptyHistory,
  historyEl
} from "./root.js";

const MAX_HISTORY_ITEMS = 100;
const TERMINAL_HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const HISTORY_SESSION_STARTED_AT = Date.now();
let historyLoadPromise = null;
let historyWritePromise = Promise.resolve();
let historyListLoaded = false;
const sessionDuplicateHistory = [];
const historySearch = document.getElementById("historySearch");
const historySearchInput = document.getElementById("historySearchInput");
const historySearchToggle = document.getElementById("toggleHistorySearch");
const defaultEmptyHistoryMarkup = emptyHistory.innerHTML;

function applyHistorySearch() {
  const query = historySearchInput?.value.trim().toLocaleLowerCase() || "";
  let visibleCount = 0;
  for (const item of historyEl.querySelectorAll(".history-item")) {
    const searchableText = [
      item.dataset.title,
      item.dataset.url,
      item.dataset.fileName,
      item.dataset.filePath,
      item.dataset.platform,
      item.dataset.format,
      item.dataset.quality,
      item.dataset.status
    ].join(" ").toLocaleLowerCase();
    item.hidden = !!query && !searchableText.includes(query);
    if (!item.hidden) visibleCount++;
  }

  const hasItems = historyEl.children.length > 0;
  if (hasItems) emptyHistory.textContent = "No matching downloads.";
  else emptyHistory.innerHTML = defaultEmptyHistoryMarkup;
  emptyHistory.style.display = visibleCount > 0 ? "none" : "";
}

export function openHistorySearch() {
  if (!historySearch || !historySearchToggle) return;
  historySearch.hidden = false;
  historySearchToggle.setAttribute("aria-expanded", "true");
  historySearchInput?.focus();
  historySearchInput?.select();
}

function closeHistorySearch() {
  if (!historySearch || !historySearchToggle) return;
  historySearch.hidden = true;
  historySearchToggle.setAttribute("aria-expanded", "false");
  if (historySearchInput) historySearchInput.value = "";
  applyHistorySearch();
  historySearchToggle.focus();
}

historySearchToggle?.addEventListener("click", () => {
  if (historySearch?.hidden) openHistorySearch();
  else closeHistorySearch();
});
document.getElementById("closeHistorySearch")?.addEventListener("click", closeHistorySearch);
historySearchInput?.addEventListener("input", applyHistorySearch);
historySearchInput?.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    event.preventDefault();
    closeHistorySearch();
  }
});

// SVG icons for the context menu (Windows 11 style)
const ctxIcons = {
  open:        '<svg viewBox="0 0 24 24"><path d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"/></svg>',
  reveal:      '<svg viewBox="0 0 24 24"><path d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"/><path d="M9 14l3-3 3 3"/></svg>',
  rename:      '<svg viewBox="0 0 24 24"><path d="M17 3a2.83 2.83 0 114 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>',
  delete:      '<svg viewBox="0 0 24 24"><path d="M3 6h18M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2m3 0v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6h14zM10 11v6M14 11v6"/></svg>',
  remove:      '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M15 9l-6 6M9 9l6 6"/></svg>',
  download:    '<svg viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg>',
  'copy-url':  '<svg viewBox="0 0 24 24"><path d="M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71"/></svg>',
  'open-url':  '<svg viewBox="0 0 24 24"><path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6M15 3h6v6M10 14L21 3"/></svg>',
  'mark-deleted': '<svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><path d="M9 15l6-6M15 15l-6-6"/></svg>',
  link:        '<svg viewBox="0 0 24 24"><path d="M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71"/></svg>',
};
let isSelectMode = false;
let historyContextMenuRequest = 0;

function getHistoryContextMenu() {
  return document.getElementById("historyContextMenu");
}

function getToggleSelectModeBtn() {
  return document.getElementById("toggleSelectMode");
}

function getDeleteSelectedHistoryBtn() {
  return document.getElementById("deleteSelectedHistory");
}

async function getHistoryCache() {
  if (_historyCache) return _historyCache;
  if (!historyLoadPromise) {
    historyLoadPromise = invoke("load_history")
      .then(async items => {
        const history = Array.isArray(items) ? items : [];
        const retained = history.filter(item => !isExpiredTerminalHistoryItem(item));
        setHistoryCache(retained);
        if (retained.length !== history.length) await persistHistoryCache();
        return retained;
      })
      .catch(err => {
        console.error("Failed to load persistent history:", err);
        throw err;
      })
      .finally(() => {
        historyLoadPromise = null;
      });
  }
  return historyLoadPromise;
}

function readLegacyHistory() {
  const legacyRaw = localStorage.getItem("downloadHistory");
  if (!legacyRaw) return null;

  try {
    const legacyHistory = JSON.parse(legacyRaw);
    return Array.isArray(legacyHistory) && legacyHistory.length > 0
      ? legacyHistory
      : null;
  } catch (error) {
    console.error("Failed to migrate legacy localStorage history:", error);
    return null;
  }
}

async function persistHistoryCache() {
  const items = (_historyCache || []).map(item => ({ ...item }));
  const write = historyWritePromise
    .catch(() => {})
    .then(() => invoke("save_history", { items }));
  historyWritePromise = write;
  try {
    await write;
  } catch (err) {
    console.error("Failed to save persistent history:", err);
    showToast("History could not be saved. Check the application logs.", "error");
  }
}

function historyItemKey(item) {
  return [item.timestamp || 0, item.title || "", item.platform || "", item.file_name || "", item.file_path || ""].join("||");
}

function createItemKey(item) {
  return historyItemKey(item);
}

function getItemLabel(item) {
  return item.file_name || item.file_path?.split(/[\\/]/).pop() || "";
}

function isAria2TorrentHistoryItem(item) {
  if (item.platform !== "HTTP/Torrent · aria2c") return false;
  return /^magnet:/i.test(item.url || "") ||
    /\.(torrent|magnet)$/i.test(String(item.url || "").split(/[\\/]/).pop() || "");
}

function parentPath(path) {
  const separator = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  if (separator < 0) return "";
  if (separator === 0 && path.startsWith("/")) return "/";
  if (separator === 2 && /^[A-Za-z]:[\\/]/.test(path)) return path.slice(0, 3);
  return path.slice(0, separator);
}

async function resolveTorrentHistoryFolder(item, path) {
  if (!isAria2TorrentHistoryItem(item)) return path;
  try {
    if (await invoke("path_is_directory", { path })) return path;
    const parent = parentPath(path);
    if (parent && await invoke("path_is_directory", { path: parent })) return parent;
  } catch (error) {
    console.warn("Could not resolve the torrent download folder:", error);
  }
  return path;
}

function getItemMeta(item) {
  const parts = [];
  if (item.platform) parts.push(item.platform);
  if (item.quality) parts.push(item.quality);
  if (item.format) parts.push(item.format);
  return parts.join(" • ");
}

function getHistoryStatusLabel(item, state = null) {
  if (state?.markedDeleted || item.status === "deleted") return "Deleted";
  if (item.status === "cancelled") return "Canceled";
  if (item.status === "failed") return "Failed";
  if (item.status === "duplicate") return "Duplicated";
  if (item.status === "paused") return "Paused";
  if (item.status === "downloading") return "Downloading";
  if (state?.missing) return "Missing";
  return "";
}

function isExpiredTerminalHistoryItem(item, now = Date.now()) {
  if (item.status !== "cancelled" && item.status !== "failed") return false;
  const recordedAt = Number(item.started_at || item.timestamp || 0);
  return recordedAt > 0 && now - recordedAt >= TERMINAL_HISTORY_RETENTION_MS;
}

function trimHistoryItems(items) {
  const retained = items.filter(item => !isExpiredTerminalHistoryItem(item));
  while (retained.length > MAX_HISTORY_ITEMS) {
    let removeIndex = -1;
    for (let index = retained.length - 1; index >= 0; index--) {
      if (retained[index].status !== "cancelled" &&
          retained[index].status !== "failed" &&
          retained[index].status !== "downloading") {
        removeIndex = index;
        break;
      }
    }
    if (removeIndex < 0) break;
    retained.splice(removeIndex, 1);
  }
  return retained;
}

function renderHistoryListIfLoaded() {
  if (!historyListLoaded) return;
  void buildHistoryList([...sessionDuplicateHistory, ...(_historyCache || [])]);
}

function getTimestampLabel(timestamp) {
  if (!timestamp) return "";
  try {
    return new Date(timestamp).toLocaleString();
  } catch {
    return "";
  }
}

async function resolveHistoryPath(item, { searchMissing = true } = {}) {
  if (item.file_path) {
    try {
      const exists = await invoke("path_exists", { path: item.file_path });
      if (exists) {
        return resolveTorrentHistoryFolder(item, item.file_path);
      }
    } catch (err) {
      console.warn("Error checking file existence:", err);
    }
  }

  if (!searchMissing) return "";

  if (item.download_id || item.file_name) {
    try {
      const candidate = await invoke("find_history_file", {
        downloadId: item.download_id || "",
        fileName: item.file_name || "",
        originalPath: item.file_path || ""
      });
      if (candidate) {
        const exists = await invoke("path_exists", { path: candidate });
        if (exists) {
          return resolveTorrentHistoryFolder(item, candidate);
        }
      }
    } catch (err) {
      console.warn("History file lookup failed:", err);
    }
  }

  return "";
}

async function adoptResolvedHistoryPath(item, el, resolvedPath) {
  if (!resolvedPath) return;

  const oldKey = el?.dataset.historyKey || historyItemKey(item);
  const fileName = isAria2TorrentHistoryItem(item)
    ? resolvedPath.split(/[\\/]/).pop() || item.file_name || ""
    : resolvedPath === item.file_path
      ? item.file_name
      : resolvedPath.split(/[\\/]/).pop() || item.file_name || "";
  if (resolvedPath === item.file_path && fileName === item.file_name) return;
  item.file_path = resolvedPath;
  item.file_name = fileName;
  if (el) {
    el.dataset.filePath = resolvedPath;
    el.dataset.fileName = fileName;
    el.dataset.historyKey = historyItemKey(item);
  }
  const isCached = _historyCache?.some(
    cachedItem => cachedItem === item || historyItemKey(cachedItem) === oldKey
  );
  if (isCached) {
    await updateHistoryItemInCache(
      oldKey,
      { file_path: resolvedPath, file_name: fileName },
      item
    );
  }
}

function buildHistoryItemElement(item) {
  const el = document.createElement("div");
  el.className = "history-item";
  el.tabIndex = 0;
  el.dataset.historyKey = createItemKey(item);
  el.dataset.downloadId = item.download_id || "";
  el.dataset.filePath = item.file_path || "";
  el.dataset.fileName = item.file_name || "";
  el.dataset.formatId = item.format_id || "";
  el.dataset.url = item.url || "";
  el.dataset.title = item.title || "";
  el.dataset.platform = item.platform || "";
  el.dataset.format = item.format || "";
  el.dataset.quality = item.quality || "";
  el.dataset.filesize = String(item.filesize || 0);
  el.dataset.historyTimestamp = String(item.timestamp || 0);
  el.dataset.status = item.status || "";
  el.dataset.historyStartedAt = String(item.started_at || "");

  const fileLabel = getItemLabel(item);
  const metaLabel = getItemMeta(item);
  const timestampLabel = getTimestampLabel(item.timestamp);
  const statusLabel = getHistoryStatusLabel(item);
  const displayTitle = getHistoryDisplayTitle(item);

  el.innerHTML = `
    <span class="history-checkbox"><label><input type="checkbox"/></label></span>
    <div class="history-main">
      <div class="history-top">
        <span class="item-url">${statusLabel ? `<span class="history-entry-status ${escHtml(item.status || "deleted")}">${escHtml(statusLabel)}</span>` : ""}<span class="history-entry-title">${escHtml(displayTitle)}</span></span>
        <span class="item-meta">${escHtml(metaLabel)} ${metaLabel ? "•" : ""} ${escHtml(formatFileSizeLabel(item.filesize || 0))} ${timestampLabel ? `<span class="item-timestamp">• ${escHtml(timestampLabel)}</span>` : ""}</span>
        <div class="history-actions"></div>
      </div>
      ${fileLabel ? `<div class="item-file">${escHtml(fileLabel)}</div>` : ""}
    </div>
  `;

  attachHistoryItemListeners(el, item);
  return el;
}

function getHistoryDisplayTitle(item) {
  const fallback = item.title || item.url || "Untitled";
  if (item.format !== "Playlist" || !item.file_name) return fallback;

  const fileName = item.file_name.split(/[\\/]/).pop() || "";
  const withoutExtension = fileName.replace(/\.[^.]+$/, "");
  const videoTitle = withoutExtension.replace(/\s+\[[A-Za-z0-9_-]{11}\](?:\s+\[\d+p\])?$/, "");
  return videoTitle || fallback;
}

function getHistoryItemFromElement(el) {
  return {
    url: el.dataset.url || "",
    download_id: el.dataset.downloadId || "",
    file_path: el.dataset.filePath || "",
    file_name: el.dataset.fileName || "",
    format_id: el.dataset.formatId || "",
    title: el.dataset.title || "",
    platform: el.dataset.platform || "",
    format: el.dataset.format || "",
    quality: el.dataset.quality || "",
    filesize: Number(el.dataset.filesize || 0),
    timestamp: Number(el.dataset.historyTimestamp || 0),
    status: el.dataset.status || "",
    started_at: Number(el.dataset.historyStartedAt || 0) || null
  };
}

// State of a history entry as used by the menus:
//  - hasLocation:   the entry carries file location data (file_path)
//  - hasUrl:        the entry carries the source URL
//  - fileAvailable: location data present AND the file exists on disk
//  - markedDeleted: user has flagged the entry as deleted
async function getHistoryItemState(item, el, { searchMissing = false } = {}) {
  const hasLocation = !!(item.file_path || "").trim();
  const hasUrl = !!(item.url || "").trim();
  let resolvedPath = "";
  if (hasLocation) {
    try {
      resolvedPath = await resolveHistoryPath(item, { searchMissing });
    } catch {
      resolvedPath = "";
    }
  }
  const fileAvailable = !!resolvedPath;
  const markedDeleted = item.status === "deleted" || (el ? el.dataset.markedDeleted === "1" : false);
  const missing = hasLocation && !fileAvailable;
  return { hasLocation, hasUrl, fileAvailable, resolvedPath, markedDeleted, missing, duplicate: item.status === "duplicate" };
}

// Hover actions (swap in place of the metadata row on hover).
//   marked as deleted     -> Remove from History
//   file available        -> Open, Reveal in Folder
//   location known, file  -> Link the missing file
//   no location, URL      -> Download again
//   no location, no URL   -> Mark as deleted file
function buildHoverButtons(state) {
  if (state.markedDeleted) {
    return [["remove", "Remove from History"]];
  }
  if (state.fileAvailable) {
    return [["open", "Open"], ["reveal", "Reveal in Folder"]];
  }
  if (state.hasLocation) {
    return [["link", "Link the missing file"]];
  }
  if (state.hasUrl) {
    return [["download", "Download again"]];
  }
  return [["mark-deleted", "Mark as deleted file"]];
}

// Right-click context menu items. Each entry: [action, label, disabled?]
//   Marked as deleted     -> Remove from History only
//   Available             -> Open, Reveal in Folder, Rename, Delete, Remove from
//                            History, Download again, Copy URL, Open the URL
//   Missing + URL         -> Link the missing file, Download again, Copy URL,
//                            Mark as deleted file (URL absent => Download again
//                            and Copy URL are grayed out)
//   No location + URL     -> Download again, Copy URL, Mark as deleted file,
//                            Remove from History
//   No location, no URL   -> Mark as deleted file, Remove from History
function buildContextMenuItems(state) {
  if (state.duplicate) {
    return [["open", "Open"], ["reveal", "Reveal in Folder"], ["remove", "Remove from History"]];
  }
  if (state.markedDeleted) {
    return [["remove", "Remove from History"]];
  }
  const items = [];
  if (state.fileAvailable) {
    items.push(["open", "Open"]);
    items.push(["reveal", "Reveal in Folder"]);
    items.push(["rename", "Rename"]);
    items.push(["delete", "Delete"]);
    items.push(["remove", "Remove from History"]);
    if (state.hasUrl) {
      items.push(["download", "Download again"]);
      items.push(["copy-url", "Copy URL"]);
      items.push(["open-url", "Open the URL"]);
    }
  } else if (state.hasLocation) {
    items.push(["link", "Link the missing file"]);
    items.push(["download", "Download again", !state.hasUrl]);
    items.push(["copy-url", "Copy URL", !state.hasUrl]);
    items.push(["mark-deleted", "Mark as deleted file"]);
  } else {
    if (state.hasUrl) {
      items.push(["download", "Download again"]);
      items.push(["copy-url", "Copy URL"]);
    }
    items.push(["mark-deleted", "Mark as deleted file"]);
    items.push(["remove", "Remove from History"]);
  }
  return items;
}

async function refreshHistoryItemState(el, item) {
  let state = await getHistoryItemState(item, el);
  if (state.missing) {
    state = await getHistoryItemState(item, el, { searchMissing: true });
  }
  await updateHistoryItemState(el, item, state);
}

async function updateHistoryItemState(el, item, state) {
  if (state.fileAvailable) {
    await adoptResolvedHistoryPath(item, el, state.resolvedPath);
  }
  el.classList.toggle("missing", state.missing);
  el.classList.toggle("marked-deleted", state.markedDeleted);
  const title = el.querySelector(".item-url");
  if (title) {
    let statusLabel = title.querySelector(".history-entry-status");
    const text = getHistoryStatusLabel(item, state);
    if (text) {
      if (!statusLabel) {
        statusLabel = document.createElement("span");
        title.prepend(statusLabel);
      }
      const statusClass = state.markedDeleted ? "deleted" : state.missing ? "missing" : item.status || "";
      statusLabel.className = `history-entry-status ${statusClass}`.trim();
      statusLabel.textContent = text;
    } else {
      statusLabel?.remove();
    }
    title.querySelector(".history-entry-title")?.classList.toggle("is-deleted", state.markedDeleted);
  }
  await renderHistoryActions(el, item, state);
}

async function renderHistoryActions(el, item, state) {
  const container = el.querySelector(".history-actions");
  if (!container) return;
  const buttons = buildHoverButtons(state);
  container.innerHTML = buttons.map(([action, label]) =>
    `<button type="button" class="history-action-btn" data-action="${action}">${escHtml(label)}</button>`
  ).join("");
  container.querySelectorAll("button").forEach(btn => {
    btn.addEventListener("click", async () => {
      await handleHistoryAction(item, el, btn.dataset.action);
    });
  });
}

function hideHistoryContextMenu() {
  historyContextMenuRequest++;
  const historyContextMenu = getHistoryContextMenu();
  if (historyContextMenu) {
    historyContextMenu.hidden = true;
  }
}

async function showHistoryContextMenu(el, x, y, item) {
  const historyContextMenu = getHistoryContextMenu();
  if (!historyContextMenu) return;

  const requestId = ++historyContextMenuRequest;
  historyContextMenu.innerHTML = '<div class="history-context-menu-loading" role="status">Checking file...</div>';
  historyContextMenu.style.left = `${x}px`;
  historyContextMenu.style.top = `${y}px`;
  historyContextMenu.hidden = false;

  try {
    const state = await getHistoryItemState(item, el, { searchMissing: true });
    if (requestId !== historyContextMenuRequest || !el.isConnected) return;
    await updateHistoryItemState(el, item, state);
    if (requestId !== historyContextMenuRequest || !el.isConnected) return;
    const items = buildContextMenuItems(state);

    historyContextMenu.innerHTML = items.map(([action, label, disabled]) => {
      const icon = ctxIcons[action] || "";
      return `<button type="button" class="history-context-menu-item" data-action="${action}" ${disabled ? "disabled" : ""}>
        <span class="ctx-icon">${icon}</span>
        <span>${escHtml(label)}</span>
      </button>`;
    }).join("");

    historyContextMenu.querySelectorAll("button").forEach(button => {
      button.addEventListener("click", async () => {
        hideHistoryContextMenu();
        const action = button.dataset.action;
        await handleHistoryAction(item, el, action);
      });
    });
  } catch (error) {
    if (requestId !== historyContextMenuRequest) return;
    console.error("Could not open the history context menu:", error);
    showToast("Could not open this history menu. Check the application logs.", "error");
    hideHistoryContextMenu();
  }
}

function getItemPathFromElement(el) {
  return {
    url: el.dataset.url || "",
    download_id: el.dataset.downloadId || "",
    file_path: el.dataset.filePath || "",
    file_name: el.dataset.fileName || ""
  };
}

async function handleHistoryAction(item, el, action) {
  switch (action) {
    case "open":
      return openHistoryFile(item, el);
    case "reveal":
      return revealHistoryFile(item, el);
    case "download":
      return downloadHistoryItem(item);
    case "rename":
      return renameHistoryFile(item, el);
    case "delete":
      return deleteHistoryFile(item, el);
    case "remove":
      return removeHistoryItem(item, el);
    case "copy-url":
      return copyHistoryUrl(item);
    case "link":
      return linkMissingFile(item, el);
    case "mark-deleted":
      return markAsDeleted(item, el);
    case "open-url":
      return openHistoryUrl(item);
  }
}

async function openHistoryUrl(item) {
  const url = item.url || item.title || "";
  if (!url) {
    alert("No video URL available.");
    return;
  }
  try {
    await invoke("open_url", { url });
  } catch (err) {
    console.error(err);
    alert("Could not open the video link.");
  }
}

async function copyHistoryUrl(item) {
  const url = item.url || "";
  if (!url) return;
  try {
    await writeText(url);
    showToast("✓ Copied to Clipboard");
  } catch (err) {
    console.error(err);
    alert("Could not copy the URL.");
  }
}

async function removeHistoryItem(item, el) {
  const isDeletedFile = item.status === "deleted" || el.dataset.markedDeleted === "1";
  if (!isDeletedFile &&
      !await confirm("Remove this item from history? The file will not be deleted.")) return;
  const key = el.dataset.historyKey;
  const updated = (_historyCache || []).filter(i => historyItemKey(i) !== key);
  const sessionIndex = sessionDuplicateHistory.findIndex(i => historyItemKey(i) === key);
  if (sessionIndex !== -1) sessionDuplicateHistory.splice(sessionIndex, 1);
  setHistoryCache(updated);
  await persistHistoryCache();
  el.remove();
  applyHistorySearch();
}

async function updateHistoryItemInCache(key, patch, item) {
  const cache = _historyCache || [];
  // Reference match first: item.file_path/file_name are part of the key, and
  // they were already mutated by the caller — the entry can only be found by
  // identity at that point.
  let idx = item ? cache.findIndex(i => i === item) : -1;
  if (idx === -1) idx = cache.findIndex(i => historyItemKey(i) === key);
  if (idx === -1) {
    console.error("updateHistoryItemInCache: no cache entry found for", key);
    return;
  }
  // Mutate in place — the rendered element captured a reference to this same
  // object, so replacing it would break every later reference lookup.
  Object.assign(cache[idx], patch);
  setHistoryCache(cache);
  await persistHistoryCache();
}

function nameMatches(picked, expected) {
  const a = String(picked).trim().toLowerCase();
  const b = String(expected).trim().toLowerCase();
  if (a === b) return true;
  return a.replace(/\.[^.]+$/, "") === b.replace(/\.[^.]+$/, "");
}

// "Link the missing file": open a file picker, validate the selected file
// against the stored JSON (name exact/relative, size within ±100 MB, creation
// date within 48h of the recorded download time), then re-point the entry.
async function linkMissingFile(item, el) {
  const picked = await open({ multiple: false, directory: false });
  const filePath = Array.isArray(picked) ? picked[0] : picked;
  if (!filePath) return;

  let meta = null;
  try {
    meta = await invoke("get_file_metadata", { path: filePath });
  } catch (err) {
    console.error("Failed to read selected file metadata:", err);
  }

  const pickedName = String(filePath).split(/[\\/]/).pop() || "";
  const expectedName = item.file_name || "";
  const storedSize = Number(item.filesize || 0);

  const problems = [];
  if (expectedName && !nameMatches(pickedName, expectedName)) {
    problems.push(`File name doesn't match — expected "${expectedName}"`);
  }
  if (meta && storedSize > 0 && Math.abs(Number(meta.size) - storedSize) > 100 * 1024 * 1024) {
    problems.push("File size differs by more than 100 MB");
  }
  if (meta && item.timestamp) {
    const createdMs = Number(meta.created || 0);
    if (createdMs > 0 && Math.abs(createdMs - Number(item.timestamp)) > 48 * 3600 * 1000) {
      problems.push("File creation date doesn't match the download date");
    }
  }

  if (problems.length) {
    const proceed = await confirm(
      "These checks didn't match:\n\n- " + problems.join("\n- ") + "\n\nLink this file anyway?"
    );
    if (!proceed) return;
  }

  const key = el.dataset.historyKey;
  item.file_path = filePath;
  item.file_name = pickedName;
  item.status = "completed";
  el.dataset.filePath = filePath;
  el.dataset.fileName = pickedName;
  el.dataset.markedDeleted = "";
  el.dataset.status = "completed";
  el.dataset.historyKey = historyItemKey(item);
  await updateHistoryItemInCache(key, { file_path: filePath, file_name: pickedName, status: "completed" }, item);
  await refreshHistoryItemState(el, item);
  alert("File linked.");
}

// "Mark as deleted file": drops the location data. The title gets a
// strikethrough only when there's no URL left to re-download from; otherwise
// it stays grayed out and the menus still offer Download again / Copy URL.
async function markAsDeleted(item, el) {
  if (!await confirm("Mark this file as deleted?")) return;
  const key = el.dataset.historyKey;
  item.file_path = "";
  item.status = "deleted";
  el.dataset.filePath = "";
  el.dataset.markedDeleted = "1";
  el.dataset.status = "deleted";
  el.dataset.historyKey = historyItemKey(item);
  await updateHistoryItemInCache(key, { file_path: "", status: "deleted" }, item);
  await refreshHistoryItemState(el, item);
}

async function openHistoryFile(item, el) {
  const resolved = await resolveHistoryPath(item, { searchMissing: true });
  if (!resolved) {
    alert("File not found. It might have been moved or removed.");
    return;
  }
  await adoptResolvedHistoryPath(item, el, resolved);
  if (el) await refreshHistoryItemState(el, item);
  try {
    await invoke("open_file", { path: resolved });
  } catch (err) {
    console.error(err);
    alert("Could not open the file.");
  }
}

async function revealHistoryFile(item, el) {
  const resolved = await resolveHistoryPath(item, { searchMissing: true });
  if (!resolved) {
    alert("File not found. It might have been moved or removed.");
    return;
  }
  await adoptResolvedHistoryPath(item, el, resolved);
  if (el) await refreshHistoryItemState(el, item);
  try {
    await invoke("reveal_in_folder", { path: resolved });
  } catch (err) {
    console.error(err);
    alert("Could not reveal the file in folder.");
  }
}

async function downloadHistoryItem(item) {
  const url = item.url || item.title || "";
  if (!url) {
    alert("No URL available to download again.");
    return;
  }
  window.dispatchEvent(new CustomEvent("history-action", {
    detail: {
      type: "download-again",
      url,
      formatId: item.format_id || "",
      platform: item.platform || "",
      fileName: item.file_name || ""
    }
  }));
}

async function deleteHistoryFile(item, el) {
  const resolved = await resolveHistoryPath(item, { searchMissing: true });
  if (!resolved) {
    alert("File not found. Nothing to delete.");
    return;
  }
  const confirmed = await confirm(
    isAria2TorrentHistoryItem(item)
      ? "Move this torrent download folder and all its contents to trash?"
      : "Move this file to trash?"
  );
  if (!confirmed) return;

  try {
    await invoke("move_to_trash", { path: resolved });
    const key = el.dataset.historyKey;
    item.file_path = "";
    item.status = "deleted";
    el.dataset.filePath = "";
    el.dataset.markedDeleted = "1";
    el.dataset.status = "deleted";
    el.dataset.historyKey = historyItemKey(item);
    await updateHistoryItemInCache(key, { file_path: "", status: "deleted" }, item);
    await refreshHistoryItemState(el, item);
  } catch (err) {
    console.error(err);
    alert("Could not delete the file.");
  }
}

function splitFileExtension(name) {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return { base: name, ext: "" };
  return { base: name.slice(0, dot), ext: name.slice(dot) };
}

function createRenameControls(el, currentName, onSave, onCancel) {
  const { base: baseName, ext } = splitFileExtension(currentName);

  const container = document.createElement("div");
  container.className = "history-rename-wrapper";

  const input = document.createElement("input");
  input.type = "text";
  input.className = "history-rename-input";
  input.value = baseName;
  input.spellcheck = false;

  const finalName = () => {
    const trimmed = input.value.trim();
    if (!trimmed) return "";
    if (trimmed === baseName) return currentName;
    if (ext && trimmed.toLowerCase().endsWith(ext.toLowerCase())) return trimmed;
    return trimmed + ext;
  };

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "history-action-btn";
  saveBtn.textContent = "Save";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "history-action-btn";
  cancelBtn.textContent = "Cancel";

  container.append(input);

  if (ext) {
    const extChip = document.createElement("span");
    extChip.className = "history-rename-ext";
    extChip.textContent = ext;
    container.append(extChip);
  }

  container.append(saveBtn, cancelBtn);

  saveBtn.addEventListener("click", async () => {
    await onSave(finalName());
  });
  cancelBtn.addEventListener("click", () => onCancel());
  input.addEventListener("keydown", async (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      await onSave(finalName());
    }
    if (e.key === "Escape") {
      e.preventDefault();
      onCancel();
    }
  });

  return container;
}

async function renameHistoryFile(item, el) {
  const resolved = await resolveHistoryPath(item);
  if (!resolved) {
    alert("File not found. It might have been moved or removed.");
    return;
  }

  const currentName = item.file_name || resolved.split(/[\\/]/).pop() || "";
  const main = el.querySelector(".history-main");
  if (!main) {
    alert("No filename available to rename.");
    return;
  }

  const wrapper = createRenameControls(el, currentName, async (newName) => {
    if (!newName) {
      alert("Filename cannot be empty.");
      return;
    }
    if (newName === currentName) {
      wrapper.remove();
      return;
    }

    const sep = resolved.includes("\\") ? "\\" : "/";
    const dir = parentPath(resolved);
    const newPath = dir ? `${dir}${sep}${newName}` : newName;

    try {
      await invoke("rename_file", { oldPath: resolved, newPath: newPath });
      const key = el.dataset.historyKey;
      item.file_path = newPath;
      item.file_name = newName;
      item.status = "completed";
      el.dataset.filePath = newPath;
      el.dataset.fileName = newName;
      el.dataset.status = "completed";
      el.dataset.historyKey = historyItemKey(item);
          await updateHistoryItemInCache(key, { file_path: newPath, file_name: newName, status: "completed" }, item);
      wrapper.remove();
      await refreshHistoryItemState(el, item);
    } catch (err) {
      console.error(err);
      alert("Could not rename the file.");
    }
  }, () => wrapper.remove());

  main.insertBefore(wrapper, main.querySelector(".item-file") || null);
  wrapper.querySelector("input").select();
}

function attachHistoryItemListeners(el, item) {
  el.addEventListener("click", (event) => {
    if (event.target.closest(".history-actions, .history-checkbox, button, input")) return;
    historyEl.querySelectorAll(".history-item.preview-focused").forEach(focused => {
      focused.classList.remove("preview-focused");
    });
    el.classList.add("preview-focused");
    el.focus({ preventScroll: true });
  });

  el.addEventListener("dblclick", async (event) => {
    if (event.target.closest(".history-actions, .history-checkbox, button, input")) return;
    const state = await getHistoryItemState(item, el, { searchMissing: true });
    if (state.fileAvailable) openHistoryFile(item, el);
  });

  el.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    void showHistoryContextMenu(el, event.pageX, event.pageY, item);
  });

  const checkbox = el.querySelector(".history-checkbox input");
  checkbox?.addEventListener("change", () => {
    el.classList.toggle("selected", !!checkbox.checked);
    updateDeleteSelectedButton();
  });

  refreshHistoryItemState(el, item);
}

function isCompletedHistoryItem(item) {
  const status = String(item.status || "").toLowerCase();
  if (status) return status === "completed" || status === "done";
  return Number(item.timestamp) > 0 &&
    (!!String(item.file_path || "").trim() || !!String(item.file_name || "").trim());
}

export async function previewHistoryItem(item) {
  if (!isCompletedHistoryItem(item)) return;
  const resolved = await resolveHistoryPath(item, { searchMissing: true });
  if (!resolved) {
    showToast("This completed download is no longer available.", "error");
    return;
  }
  try {
    await invoke("preview_history_download", {
      downloadId: item.download_id || "",
      path: resolved
    });
  } catch (error) {
    console.error("Could not preview history download:", error);
    showToast(`Could not preview this download: ${error?.message || String(error)}`, "error");
  }
}

document.addEventListener("keydown", event => {
  if (event.code !== "Space" ||
      !document.getElementById("page-history")?.classList.contains("active")) return;
  if (event.target instanceof HTMLElement &&
      (event.target.isContentEditable || event.target.closest("input, textarea, select, button, [role='button']"))) {
    return;
  }
  const focused = historyEl.querySelector(".history-item.preview-focused");
  if (!focused) return;

  event.preventDefault();
  if (event.repeat) return;
  void previewHistoryItem(getHistoryItemFromElement(focused));
});

function updateDeleteSelectedButton() {
  if (!deleteSelectedHistoryBtn) return;
  const selected = historyEl.querySelectorAll(".history-item.selected").length;
  deleteSelectedHistoryBtn.hidden = selected === 0;
}

function setSelectMode(enabled) {
  isSelectMode = enabled;
  if (!enabled) {
    missingSelectionActive = false;
    if (selectMissingFilesBtn) {
      selectMissingFilesBtn.classList.remove("active");
      selectMissingFilesBtn.hidden = false;
    }
  }
  document.querySelectorAll(".history-item").forEach(el => {
    el.classList.toggle("select-mode", enabled);
    const checkbox = el.querySelector(".history-checkbox input");
    if (!enabled) {
      if (checkbox) checkbox.checked = false;
      el.classList.remove("selected");
    }
  });
  if (toggleSelectModeBtn) {
    toggleSelectModeBtn.textContent = enabled ? "Done" : "Select";
  }
  if (clearHistoryBtn) {
    // "Clear all" only exists outside select mode; inside select mode the
    // "Clear" button (delete selected) replaces it.
    clearHistoryBtn.hidden = enabled;
  }
  if (deleteSelectedHistoryBtn) {
    deleteSelectedHistoryBtn.hidden = !enabled || historyEl.querySelectorAll(".history-item.selected").length === 0;
  }
  if (linkFolderBtn) {
    linkFolderBtn.hidden = !enabled;
  }
}

async function deleteSelectedHistoryItems() {
  const selectedEls = Array.from(historyEl.querySelectorAll(".history-item.selected"));
  if (!selectedEls.length) return;
  const confirmed = await confirm(`Remove ${selectedEls.length} selected history item(s)?`);
  if (!confirmed) return;

  const keysToRemove = new Set(selectedEls.map(el => el.dataset.historyKey));
  const updated = (_historyCache || []).filter(item => !keysToRemove.has(historyItemKey(item)));
  for (let index = sessionDuplicateHistory.length - 1; index >= 0; index--) {
    if (keysToRemove.has(historyItemKey(sessionDuplicateHistory[index]))) {
      sessionDuplicateHistory.splice(index, 1);
    }
  }
  setHistoryCache(updated);
  persistHistoryCache();
  selectedEls.forEach(el => el.remove());
  applyHistorySearch();
  setSelectMode(false);
}

async function buildHistoryList(items) {
  historyEl.innerHTML = "";
  if (!items.length) {
    applyHistorySearch();
    return;
  }
  items.forEach(item => {
    const el = buildHistoryItemElement(item);
    historyEl.appendChild(el);
  });
  applyHistorySearch();
}

export async function addHistory({
  url,
  download_id,
  file_path,
  file_name,
  format_id,
  title,
  platform,
  format,
  quality,
  filesize,
  status = "completed"
}) {
  const savedHistory = await getHistoryCache();
  emptyHistory.style.display = "none";

  const historyItem = {
    url,
    download_id: download_id || "",
    file_path: file_path || "",
    file_name: file_name || "",
    format_id: format_id || "",
    title,
    platform,
    format: format || "",
    quality: quality || "",
    filesize,
    timestamp: status === "completed" ? Date.now() : 0,
    started_at: null,
    status
  };

  const existingIndex = download_id
    ? savedHistory.findIndex(item => item.download_id === download_id)
    : -1;
  if (existingIndex !== -1) {
    savedHistory.splice(existingIndex, 1);
  }
  savedHistory.unshift(historyItem);
  const retainedHistory = trimHistoryItems(savedHistory);
  setHistoryCache(retainedHistory);
  await persistHistoryCache();
  renderHistoryListIfLoaded();
  window.dispatchEvent(new Event("history-updated"));
  if (status === "completed") await recordDownloadStatistics(historyItem);
}

export async function addPendingHistory({
  url,
  download_id,
  file_name = "",
  title,
  platform = "",
  format = "",
  quality = "",
  format_id = "",
  resume_data = null
}) {
  if (!download_id) return;
  const savedHistory = await getHistoryCache();
  const item = {
    url: url || "",
    download_id,
    file_path: "",
    file_name,
    format_id,
    title: title || file_name || url || "Untitled",
    platform,
    format,
    quality,
    filesize: 0,
    timestamp: 0,
    started_at: Date.now(),
    status: "downloading",
    resume_data
  };
  const existingIndex = savedHistory.findIndex(historyItem => historyItem.download_id === download_id);
  if (existingIndex !== -1) savedHistory.splice(existingIndex, 1);
  savedHistory.unshift(item);
  setHistoryCache(trimHistoryItems(savedHistory));
  await persistHistoryCache();
  renderHistoryListIfLoaded();
  window.dispatchEvent(new Event("history-updated"));
}

export async function updatePendingHistoryStatus(downloadId, status, resumeData = null) {
  if (!downloadId || !["cancelled", "failed", "paused", "downloading"].includes(status)) return;
  const savedHistory = await getHistoryCache();
  const item = savedHistory.find(historyItem => historyItem.download_id === downloadId);
  if (!item) return;
  item.status = status;
  item.timestamp = 0;
  item.started_at = Number(item.started_at) || Date.now();
  if (resumeData) item.resume_data = resumeData;
  setHistoryCache(savedHistory);
  await persistHistoryCache();
  renderHistoryListIfLoaded();
  window.dispatchEvent(new Event("history-updated"));
}

export async function removePendingHistory(downloadId) {
  if (!downloadId) return;
  const savedHistory = await getHistoryCache();
  const updated = savedHistory.filter(item =>
    item.download_id !== downloadId || item.status !== "downloading"
  );
  if (updated.length === savedHistory.length) return;
  setHistoryCache(updated);
  await persistHistoryCache();
  renderHistoryListIfLoaded();
  window.dispatchEvent(new Event("history-updated"));
}

export async function addSessionDuplicateHistory(item) {
  const savedHistory = await getHistoryCache();
  const updated = savedHistory.filter(historyItem => historyItem.download_id !== item.download_id);
  if (updated.length !== savedHistory.length) {
    setHistoryCache(updated);
    await persistHistoryCache();
  }
  const duplicateItem = {
    ...item,
    status: "duplicate",
    timestamp: Date.now(),
    started_at: null
  };
  const existingIndex = sessionDuplicateHistory.findIndex(
    historyItem => historyItem.download_id === duplicateItem.download_id
  );
  if (existingIndex !== -1) sessionDuplicateHistory.splice(existingIndex, 1);
  sessionDuplicateHistory.unshift(duplicateItem);
  renderHistoryListIfLoaded();
  window.dispatchEvent(new Event("history-updated"));
}

function isSubtitleHistoryItem(historyItem) {
  return [historyItem.format, historyItem.quality]
    .some(value => String(value || "").trim().toLowerCase() === "subtitle");
}

async function recordDownloadStatistics(historyItem) {
  if (isSubtitleHistoryItem(historyItem)) return;
  try {
    const completedAt = Number(historyItem.timestamp);
    if (!Number.isFinite(completedAt) || completedAt <= 0) {
      throw new Error("The completion timestamp is unavailable.");
    }
    await invoke("record_completed_download", {
      recordId: historyItem.download_id || crypto.randomUUID(),
      url: String(historyItem.url || ""),
      fileName: String(historyItem.file_name || ""),
      bytes: parseFileSizeToBytes(historyItem.filesize),
      completedAt: Math.trunc(completedAt)
    });
    window.dispatchEvent(new Event("download-statistics-updated"));
  } catch (error) {
    console.error("Download history was saved, but local statistics could not be updated:", error);
    window.dispatchEvent(new CustomEvent("download-statistics-error", { detail: error }));
  }
}

async function recoverInterruptedAria2History(items) {
  let activeDownloadIds;
  try {
    activeDownloadIds = new Set(await invoke("get_active_aria2_downloads"));
  } catch (error) {
    console.error("Could not check active aria2 downloads; pending history was left unchanged:", error);
    return false;
  }

  let changed = false;
  for (const item of items) {
    const startedAt = Number(item?.started_at || 0);
    if (
      item?.status === "downloading" &&
      item.platform === "HTTP/Torrent · aria2c" &&
      Number.isFinite(startedAt) &&
      startedAt > 0 &&
      startedAt <= HISTORY_SESSION_STARTED_AT &&
      !activeDownloadIds.has(item.download_id)
    ) {
      item.status = item.resume_data?.engine === "aria2" && item.resume_data?.request
        ? "paused"
        : "cancelled";
      changed = true;
    }
  }

  if (changed) {
    setHistoryCache(items);
    await persistHistoryCache();
  }
  return changed;
}

export async function getPausedResumeHistory() {
  const items = await getHistoryCache();
  return items.filter(item =>
    item.status === "paused" &&
    item.resume_data &&
    (item.resume_data.engine === "ytdlp" || item.resume_data.engine === "aria2")
  ).map(item => ({ ...item, resume_data: { ...item.resume_data } }));
}

export async function loadHistoryFromStorage() {
  let savedHistory = await getHistoryCache();

  if (savedHistory.length === 0) {
    const legacyHistory = readLegacyHistory();
    if (legacyHistory) {
      savedHistory = legacyHistory;
      setHistoryCache(savedHistory);
      await persistHistoryCache();
      console.log(`Migrated ${legacyHistory.length} history item(s) from localStorage to persistent storage.`);
    }
  }

  await recoverInterruptedAria2History(savedHistory);
  historyListLoaded = true;
  await buildHistoryList([...sessionDuplicateHistory, ...savedHistory]);
  try {
    await invoke("migrate_download_history", {
      history: savedHistory.map(item => {
        const numericTimestamp = Number(item.timestamp);
        const parsedTimestamp = typeof item.timestamp === "string"
          ? Date.parse(item.timestamp)
          : Number.NaN;
        return {
          download_id: String(item.download_id || ""),
          url: String(item.url || ""),
          file_name: String(item.file_name || ""),
          format: String(item.format || ""),
          quality: String(item.quality || ""),
          filesize: parseFileSizeToBytes(item.filesize),
          timestamp: Number.isFinite(numericTimestamp) && numericTimestamp > 0
            ? Math.trunc(numericTimestamp)
            : Number.isFinite(parsedTimestamp) ? parsedTimestamp : 0,
          status: typeof item.status === "string" ? item.status : null
        };
      })
    });
    window.dispatchEvent(new Event("download-statistics-updated"));
  } catch (error) {
    console.error("Existing download history could not be migrated to local statistics:", error);
    window.dispatchEvent(new CustomEvent("download-statistics-error", { detail: error }));
  }
}

export async function getRecentHistory(limit = 5) {
  let history = await getHistoryCache();
  if (history.length === 0) {
    const legacyHistory = readLegacyHistory();
    if (legacyHistory) {
      history = legacyHistory.filter(item => !isExpiredTerminalHistoryItem(item));
      setHistoryCache(history);
      void persistHistoryCache();
    }
  }
  const recentLimit = Math.max(0, Math.floor(Number(limit) || 0));
  if (!recentLimit) return [];

  return history.filter(item =>
    !item.status || item.status === "completed" || item.status === "done"
  ).slice(0, recentLimit);
}

const clearHistoryBtn = document.getElementById("clearHistory");

const toggleSelectModeBtn = getToggleSelectModeBtn();
if (toggleSelectModeBtn) {
  toggleSelectModeBtn.addEventListener("click", () => {
    setSelectMode(!isSelectMode);
  });
}

const deleteSelectedHistoryBtn = getDeleteSelectedHistoryBtn();
if (deleteSelectedHistoryBtn) {
  deleteSelectedHistoryBtn.addEventListener("click", deleteSelectedHistoryItems);
}

const selectMissingFilesBtn = document.getElementById("selectMissingFilesBtn");
const linkFolderBtn = document.getElementById("linkFolderBtn");
let missingSelectionActive = false;

async function getStoredPathMissingState(el) {
  const item = getHistoryItemFromElement(el);
  const hasLocation = !!item.file_path.trim();
  const fileAvailable = hasLocation && await invoke("path_exists", { path: item.file_path });
  return {
    hasLocation,
    fileAvailable,
    resolvedPath: fileAvailable ? item.file_path : "",
    markedDeleted: item.status === "deleted" || el.dataset.markedDeleted === "1",
    missing: hasLocation && !fileAvailable,
    duplicate: item.status === "duplicate"
  };
}

// "Select missing files": enters select mode and checks entries whose stored
// file location no longer resolves. Unlocks "Link a Folder" for that selection.
// Runs once per select-mode session.
selectMissingFilesBtn?.addEventListener("click", async () => {
  setSelectMode(true);
  if (missingSelectionActive) return;
  missingSelectionActive = true;
  if (selectMissingFilesBtn) selectMissingFilesBtn.hidden = true;
  let missing = 0;
  for (const el of historyEl.querySelectorAll(".history-item")) {
    const checkbox = el.querySelector(".history-checkbox input");
    if (checkbox) checkbox.checked = false;
    el.classList.remove("selected");
  }
  const entries = Array.from(historyEl.querySelectorAll(".history-item"));
  try {
    const states = await Promise.all(entries.map(el => getStoredPathMissingState(el)));
    await Promise.all(entries.map((el, index) => updateHistoryItemState(
      el,
      getHistoryItemFromElement(el),
      states[index]
    )));
    entries.forEach((el, index) => {
      if (!states[index].missing) return;
      const checkbox = el.querySelector(".history-checkbox input");
      if (checkbox) checkbox.checked = true;
      el.classList.add("selected");
      missing++;
    });
  } catch (error) {
    console.error("Could not check history files for missing paths:", error);
    missingSelectionActive = false;
    if (selectMissingFilesBtn) selectMissingFilesBtn.hidden = false;
    showToast("Could not check for missing files. Check the application logs.", "error");
    return;
  }
  updateDeleteSelectedButton();
  if (!missing) {
    alert("No missing files found.");
  }
});

// "Link a Folder": only works on selected entries whose stored file location
// no longer resolves. Available entries are skipped, and the
// button does nothing at all if none of the selection is missing.
linkFolderBtn?.addEventListener("click", async () => {
  const selectedEls = Array.from(historyEl.querySelectorAll(".history-item.selected"));
  if (!selectedEls.length) {
    alert("Select missing files first (use 'Select missing files').");
    return;
  }

  let missingEls;
  try {
    const states = await Promise.all(selectedEls.map(el => getStoredPathMissingState(el)));
    missingEls = selectedEls.filter((el, index) => states[index].missing);
  } catch (error) {
    console.error("Could not check selected history files:", error);
    showToast("Could not check selected files. Check the application logs.", "error");
    return;
  }
  if (!missingEls.length) {
    alert("None of the selected files are missing. 'Link a Folder' only works with missing files.");
    return;
  }

  const picked = await open({ directory: true, multiple: false });
  const folder = Array.isArray(picked) ? picked[0] : picked;
  if (!folder) return;

  const items = missingEls.map(el => getHistoryItemFromElement(el));
  let matches;
  try {
    matches = await invoke("match_history_files_in_folder", { folder, items });
  } catch (err) {
    console.error(err);
    alert("Could not scan that folder: " + (err?.message || String(err)));
    return;
  }

  let linked = 0;
  for (let i = 0; i < missingEls.length; i++) {
    const el = missingEls[i];
    const matched = matches[i];
    if (!matched) continue;

    const key = el.dataset.historyKey;
    const item = items[i];
    const fileName = String(matched).split(/[\\/]/).pop() || "";
    item.file_path = matched;
    item.file_name = fileName;
    item.status = "completed";
    el.dataset.filePath = matched;
    el.dataset.fileName = fileName;
    el.dataset.status = "completed";
    el.dataset.markedDeleted = "";
    el.dataset.historyKey = historyItemKey(item);
    await updateHistoryItemInCache(key, { file_path: matched, file_name: fileName, status: "completed" }, item);
    await refreshHistoryItemState(el, item);
    linked++;
  }

  alert(`Linked ${linked} of ${missingEls.length} missing file(s).`);
});

if (clearHistoryBtn) {
  clearHistoryBtn.addEventListener("click", async () => {
    if (!historyEl.children.length) return;
    const ok = await confirm("Clear history?", "Are you sure you want to clear all history items? This cannot be undone.");
    if (!ok) return;
    historyEl.innerHTML = "";
    applyHistorySearch();
    sessionDuplicateHistory.length = 0;
    setHistoryCache([]);
    await persistHistoryCache();
    localStorage.removeItem("downloadHistory");
    setSelectMode(false);
  });
}

document.addEventListener("click", (event) => {
  const historyContextMenu = getHistoryContextMenu();
  if (historyContextMenu && !historyContextMenu.contains(event.target)) {
    hideHistoryContextMenu();
  }
});

document.addEventListener("scroll", () => hideHistoryContextMenu(), true);

export { getHistoryCache, persistHistoryCache };
