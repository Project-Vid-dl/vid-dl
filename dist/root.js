// ─────────────────────────────────────────────
// ROOT SETUP
// ─────────────────────────────────────────────
// Imports, browser feature disabling, dialog helpers, DOM references,
// and initialization that must run on page load.

import { invoke } from "./vendor/core.js";
import { getCurrentWindow } from "./vendor/window.js";
import { loadPage } from "./pages/page_loader.js";
import { getDeviceId, checkForUpdates } from "./firebase-db.js";
import { formatBytesForDisplay, formatFileSizeLabel } from "./units.js";
import { relaunch } from "./vendor/plugin-process/dist-js/index.js";
import { readText } from "./vendor/plugin-clipboard-manager/dist-js/index.js";
import { confirm } from "./vendor/plugin-dialog/dist-js/index.js";

// ─────────────────────────────────────────────
// DISABLE BROWSER FEATURES
// ─────────────────────────────────────────────

document.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  return false;
});

document.addEventListener("keydown", (e) => {
  // Disable Ctrl+R / Cmd+R
  if ((e.ctrlKey || e.metaKey) && e.key === "r") {
    e.preventDefault();
    return false;
  }
  // Disable Ctrl+P / Cmd+P
  if ((e.ctrlKey || e.metaKey) && e.key === "p") {
    e.preventDefault();
    return false;
  }
  // Disable Ctrl+F / Cmd+F
  if ((e.ctrlKey || e.metaKey) && e.key === "f") {
    e.preventDefault();
    return false;
  }
  // Disable Ctrl+J / Cmd+J
  if ((e.ctrlKey || e.metaKey) && e.key === "j") {
    e.preventDefault();
    return false;
  }
  // Disable Ctrl+G / Cmd+G
  if ((e.ctrlKey || e.metaKey) && e.key === "g") {
    e.preventDefault();
    return false;
  }
  // Disable Ctrl+Shift+G / Cmd+Shift+G
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === "G") {
    e.preventDefault();
    return false;
  }
  // Disable F3
  if (e.key === "F3") {
    e.preventDefault();
    return false;
  }
  // Disable F5
  if (e.key === "F5") {
    e.preventDefault();
    return false;
  }
  // Disable F7
  if (e.key === "F7") {
    e.preventDefault();
    return false;
  }
});

// ─────────────────────────────────────────────
// APP VERSION
// ─────────────────────────────────────────────

export const APP_VERSION = "2.0.0";

// ─────────────────────────────────────────────
// WINDOW ERROR HANDLER
// ─────────────────────────────────────────────

window.onerror = function(msg, src, line, col, err) {
  console.error("WINDOW ERROR:", msg, err);
};

// ─────────────────────────────────────────────
// STATIC DOM REFERENCES
// ─────────────────────────────────────────────


export const queueEl = document.getElementById("queue");
export const historyEl = document.getElementById("history");
export const queueCount = document.getElementById("queueCount");
export const emptyHistory = document.getElementById("emptyHistory");
export const emptyQueue = document.getElementById("emptyQueue");

export const settingsOverlay = document.getElementById("settingsOverlay");
export const proxyToggle = document.getElementById("proxyToggle");
export const proxyUrl = document.getElementById("proxyUrl");
export const ipv4Toggle = document.getElementById("ipv4Toggle");
export const proxyCustomRow = document.getElementById("proxyCustomRow");
export const thumbnailToggle = document.getElementById("thumbnailToggle");
export const subsToggle = document.getElementById("subsToggle");
export const noPlaylistToggle = document.getElementById("noPlaylistToggle");
export const metadataToggle = document.getElementById("metadataToggle");
export const socketTimeoutInput = document.getElementById("socketTimeoutInput");
export const sourceAddressSelect = document.getElementById("sourceAddressSelect");
export const sourceAddressNote = document.getElementById("sourceAddressNote");
export const multiNetworkToggle = document.getElementById("multiNetworkToggle");
export const multiNetworkGroup = document.getElementById("multiNetworkGroup");
export const multiNetworkAdapters = document.getElementById("multiNetworkAdapters");
export const multiNetworkNote = document.getElementById("multiNetworkNote");
export const impersonateEnabled = document.getElementById("impersonateEnabled");
export const impersonateTarget = document.getElementById("impersonateTarget");

export const checkUpdateBtn = document.getElementById("checkUpdateBtn");
export const presetSelect = document.getElementById("presetSelect");

// ─────────────────────────────────────────────
// DYNAMIC DOM (filled in by bindDynamicElements)
// ─────────────────────────────────────────────

export let urlInput = null;
export let pasteBtn = null;
export let fetchBtn = null;
export let downloadBtn = null;
export let dropZone = null;

export { invoke, getCurrentWindow, loadPage, relaunch, readText, confirm, formatFileSizeLabel, getDeviceId, checkForUpdates };
