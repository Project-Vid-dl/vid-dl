console.log("APP STARTING");

import { invoke } from "./vendor/core.js";
import { listen } from "./vendor/event.js";
import { getCurrentWindow } from "./vendor/window.js";
import { loadPage } from "./pages/page_loader.js";
import { formatBytesForDisplay, formatFileSizeLabel } from "./units.js";
import { formatYtdlpCommand, escHtml, yieldToMain, mapWithConcurrency, extractTitle, formatBatchBytes, getFormatBytes } from "./utils.js";
import { relaunch } from "./vendor/plugin-process/dist-js/index.js";
import { readText, writeText } from "./vendor/plugin-clipboard-manager/dist-js/index.js";
import { confirm } from "./vendor/plugin-dialog/dist-js/index.js";
import "./terminal.js";
import { initSnapOverlay } from "./snap-overlay.js";
import { mountDownloadFx } from "./download-button-fx.js";
import { initButtonPressMotion } from "./motion.js";
import { initProtocolLinks } from "./protocol-links.js";
import { initPlaylistPage } from "./pages/playlist.js";

import {
  activeSource, setActiveSource,
  lastFetchedSource, setLastFetchedSource,
  lastFetchedFormats, setLastFetchedFormats,
  lastFetchedUrl, setLastFetchedUrl,
  currentVideoTitle, setCurrentVideoTitle,
  sourceConfig, isYouTubeUrl,
  isBulkModeActive, setIsBulkModeActive,
  settings, setSettings,
  setSelectedFormatId,
  syncDynamicElementsFromWindow,
  urlInput, pasteBtn, fetchBtn, downloadBtn, dropZone,
  setUrlInput, setPasteBtn, setFetchBtn, setDownloadBtn, setDropZone,
  activeQueueCount, setActiveQueueCount,
  batchUrls, selectedBatchUrls, batchFormat, batchMode, batchImportStats
} from "./state.js";

import {
  APP_VERSION,
  queueEl, historyEl, queueCount, emptyHistory,
  settingsOverlay,
  proxyToggle, proxyUrl, ipv4Toggle,
  thumbnailToggle, subsToggle, noPlaylistToggle, metadataToggle,
  socketTimeoutInput, sourceAddressSelect,
  multiNetworkToggle, multiNetworkAdapters,
  presetSelect
} from "./root.js";

import {
  getSettingsFromUI, getDefaultSettings, saveSettings,
  loadSavedSettings, syncNativeTitlebarTheme,
  initSettings, initOutputPath, checkUpdatesOnStartup
} from "./settings-sidepanel.js";

import {
  initAdvancedSettingsTabs, checkYtdlpVersionOnce, populateNetworkAdapters,
  checkAndDisplayDependencies, initPresetUI,
  initNotifications
} from "./settings-advanced.js";

import { initImpersonateUI } from "./impersonate.js";

import { initFileNamingUI } from "./file-naming.js";
import { initExtensionLab } from "./extension.js";
import { initVideoProcessor } from "./video-processor.js";
import {
  initHttpTorrent, startAria2Download, restorePausedAria2Downloads,
  inspectMagnetInAria2
} from "./http-download.js";

import {
  fetchFormats, renderVideoMeta, renderFormats, selectFormat,
  resetFetchUI, setSingleDownloadUIVisible, updateVideoMetaFormatDetails,
  showVideoMetaSkeleton, clearVideoMetaSkeleton,
  chooseFormatForPreset, rebindQualityButtons,
  getSelectedFormatDetails, buildArgs,
  resolveOutputPath,
  renderSubtitlePanel, removeSubtitlePanel,
  getSubtitlePanelState, restoreSubtitlePanelState,
  cancelPendingFetches, isFetchCancelledError
} from "./fetch-formats.js";

import {
  startDownload, runDownloadPollLoop, enqueue, restorePausedDownloads,
  wireQueueItemButtons, pauseDownloadItem, resumeDownloadItem, cancelDownloadItem,
  createItem, setItemState, updateItem, finishItem,
  initQueueControls
} from "./download-queue.js";

import {
  processBatchUrls, restoreBatchInputUI, detectPlatform,
  readDroppedFile, extractUrlsFromText, handleUrlFile,
  showBatchImportUI, showBatchLoadingPanel, updateBatchLoadingProgress,
  showBatchResultsPanel, fetchSelectedBatch, updateBatchResultSummary,
  getActiveBatchPanel
} from "./batch-bulk.js";

import {
  addHistory, loadHistoryFromStorage, openHistorySearch
} from "./history.js";

import {
  showConfirm, showToast
} from "./error-handling.js";

import { initializeUser } from "./firebase-db.js";
import { checkUrl } from "./rules.js";
import { renderGenericFormats } from "./pages/generic.js";
import { registerStartupTask, runStartupTasks, initStartupStatus, STARTUP_PRIORITY } from "./startup.js";
import { initHome, refreshHomeRecentDownloads, resolveHomeAnnouncement } from "./home.js";
import { refreshDownloadStatistics } from "./statistics.js";
import {
  initScheduledDownloads,
  startScheduledDownloadProcessing
} from "./scheduled-downloads.js";

initButtonPressMotion();

// ─────────────────────────────────────────────
// OPEN EXTERNAL LINKS IN DEFAULT BROWSER
// ─────────────────────────────────────────────

window.openExternal = async function(url) {
  try {
    await invoke("open_url", { url });
  } catch (e) {
    console.warn("Failed to open URL:", e);
  }
};

// ─────────────────────────────────────────────
// DISABLE BROWSER FEATURES
// ─────────────────────────────────────────────

document.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  return false;
});

void initProtocolLinks(async (url) => {
  await window.waitForFetchIdle();
  if (/^magnet:\?/i.test(url)) {
    await switchPage("http-torrent");
    await inspectMagnetInAria2(url);
    return;
  }
  const hostname = new URL(url).hostname.toLowerCase();
  const page = hostname === "youtube.com" ||
    hostname.endsWith(".youtube.com") ||
    hostname === "youtu.be" ||
    hostname.endsWith(".youtu.be")
    ? "youtube"
    : "other";

  await switchPage(page);
  const input = document.getElementById("url");
  if (!input || typeof window.fetchUrl !== "function") {
    throw new Error("The URL input is not ready");
  }
  input.value = url;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  if (!input.value.trim()) return;
  await window.fetchUrl({ forceNoPlaylist: true });
}, () => protocolUiReady).catch(error => {
  console.error("Could not initialize protocol URL handling:", error);
});

// ─────────────────────────────────────────────
// CONTEXTUAL TAB CYCLING 
// ─────────────────────────────────────────────

const ADV_TAB_ORDER = ["general", "download", "subtitles", "connection", "auth", "dependencies", "notifications", "lab", "about"];
const MAIN_PAGE_ORDER = ["youtube", "other", "generic", "video-processor", "http-torrent", "queue", "history"];
const TERMINAL_TAB_ORDER = ["output", "bandwidth", "disk"];

function cycleOrder(list, current, step) {
  const i = list.indexOf(current);
  return list[(i === -1 ? 0 : (i + step + list.length) % list.length)];
}

// Ctrl+Tab goes to whatever context is on top: Advanced Settings tabs first
// (it's a modal), then the Terminal panel's tabs, then the main extractor
// pages (including Queue / History).
function cycleContextualTab(step) {
  const advOverlay = document.getElementById("advancedSettingsOverlay");
  if (advOverlay?.classList.contains("open")) {
    // Skip hidden tabs (e.g. the locked Lab tab) during cycling.
    const order = ADV_TAB_ORDER.filter(tab => {
      const btn = document.querySelector(`.adv-nav[data-tab="${tab}"]`);
      return btn && !btn.hidden;
    });
    const current = document.querySelector(".adv-nav.active")?.dataset.tab;
    const next = cycleOrder(order, current, step);
    document.querySelector(`.adv-nav[data-tab="${next}"]`)?.click();
    return;
  }
  const termPanel = document.getElementById("terminalPanel");
  if (termPanel?.classList.contains("open")) {
    const current = termPanel.dataset.view || "output";
    const next = cycleOrder(TERMINAL_TAB_ORDER, current, step);
    document.querySelector(`[data-terminal-tab="${next}"]`)?.click();
    return;
  }
  switchPage(cycleOrder(MAIN_PAGE_ORDER, activeSource, step));
}

document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "r") { e.preventDefault(); return false; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
    e.preventDefault();
    if (document.getElementById("page-history")?.classList.contains("active")) {
      openHistorySearch();
    }
    return false;
  }
  if ((e.ctrlKey || e.metaKey) && e.key === "j") { e.preventDefault(); return false; }
  if ((e.ctrlKey || e.metaKey) && e.key === "g") { e.preventDefault(); return false; }
  if (e.key === "F3") { e.preventDefault(); return false; }
  if (e.key === "F5") { e.preventDefault(); return false; }
  if (e.key === "F7") { e.preventDefault(); return false; }
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.shiftKey && e.key === "J") { e.preventDefault(); switchPage("queue"); return; }
  if (mod && e.shiftKey && e.key === "H") { e.preventDefault(); switchPage("history"); return; }
  if (mod && e.key === ",") { e.preventDefault(); settingsOverlay?.classList.toggle("open"); return; }
  // Ctrl+I — open Advanced Settings (close only via ESC or ✕)
  if (mod && !e.shiftKey && (e.key === "i" || e.key === "I")) {
    e.preventDefault();
    const advancedSettingsButton = document.getElementById("advancedSettingsBtn");
    if (advancedSettingsButton) advancedSettingsButton.click();
    else {
      const overlay = document.getElementById("advancedSettingsOverlay");
      overlay?.classList.add("open");
      const content = overlay?.querySelector(".adv-content");
      if (content) content.scrollTop = 0;
    }
    return;
  }
  // Ctrl+Tab (Shift reverses) — contextual tab cycling
  if (mod && e.key === "Tab") {
    e.preventDefault();
    cycleContextualTab(e.shiftKey ? -1 : 1);
    return;
  }
});

window.onerror = function(msg, src, line, col, err) {
  console.error("WINDOW ERROR:", msg, err);
};

window.addEventListener("history-action", async (event) => {
  const detail = event.detail || {};
  if (detail.type === "download-again" && detail.url) {
    if (detail.platform === "HTTP/Torrent · aria2c") {
      await switchPage("http-torrent");
      await startAria2Download(detail.url, detail.fileName || "");
      return;
    }
    await switchPage("youtube");
    await startDownload(detail.url, detail.formatId || "");
  }
});

async function processExtensionDownloadRequests() {
  const requests = await invoke("claim_extension_downloads");
  for (const request of requests) {
    const validRequest = request
      && typeof request.url === "string"
      && /^https?:\/\//i.test(request.url)
      && Array.isArray(request.commandArgs)
      && request.commandArgs.length <= 512
      && request.commandArgs.every(argument => typeof argument === "string" && argument.length <= 32768)
      && /^[\da-f-]{36}$/i.test(request.extensionRequestId || "");
    if (!validRequest) {
      console.error("Ignoring invalid browser download request from Vid-dl.");
      if (/^[\da-f-]{36}$/i.test(request?.extensionRequestId || "")) {
        invoke("update_extension_download_status", {
          extensionRequestId: request.extensionRequestId,
          status: { status: "error", error: "The browser download request was invalid." }
        }).catch(error => console.error("Unable to report invalid download request:", error));
      }
      continue;
    }
    const options = {
      extensionRequestId: request.extensionRequestId,
      commandArgs: request.commandArgs,
      outputDirectory: request.outputDirectory || "",
      outputTemplate: request.outputTemplate || "",
      duplicateMode: request.duplicateMode || "rename",
      title: request.title || request.url,
      formatLabel: request.formatLabel || "",
      qualityLabel: request.qualityLabel || "",
      filesize: Number(request.filesize) || 0
    };
    startDownload(request.url, request.format || "", options).catch(error => {
      console.error("Unable to start browser download in Vid-dl:", error);
      if (options.extensionRequestId) {
        invoke("update_extension_download_status", {
          extensionRequestId: options.extensionRequestId,
          status: { status: "error", error: error?.message || "Unable to start download." }
        }).catch(statusError => {
          console.error("Unable to report browser download error:", statusError);
        });
      }
    });
  }
}

function initExtensionDownloadHandoff() {
  let polling = false;
  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      await processExtensionDownloadRequests();
    } catch (error) {
      console.error("Unable to check for browser downloads:", error);
    } finally {
      polling = false;
    }
  };
  poll();
  setInterval(poll, 1200);
}

// ─────────────────────────────────────────────
// SOURCE STATE PERSISTENCE
// ─────────────────────────────────────────────

const sourceState = {};

function saveCurrentSourceState(source = activeSource) {
  const panel = document.getElementById("qualityPanel");
  const meta = document.getElementById("videoMeta");
  const fetchBtnEl = document.getElementById("fetchBtn");
  const downloadBtnEl = document.getElementById("downloadBtn");

  sourceState[source] = {
    url: document.getElementById("url")?.value || "",
    qualityHTML: panel?.innerHTML || "",
    qualityVisible: panel?.classList.contains("visible") || false,
    selectedFormatId: window.selectedFormatId,
    formats: lastFetchedFormats,
    fetchedUrl: lastFetchedUrl,
    metaHTML: meta ? meta.outerHTML : null,
    downloadVisible: downloadBtnEl?.classList.contains("visible") || false,
    fetchHidden: fetchBtnEl?.style.display === "none" || false,
    subtitleHTML: document.getElementById("subPanel")?.outerHTML || null,
    subtitleState: getSubtitlePanelState()
  };
}

function restoreSourceState(source) {
  const state = sourceState[source];
  const urlInputEl = document.getElementById("url");

  if (!state) {
    if (urlInput) urlInput.value = "";
    resetFetchUI();
    updateYouTubeRouteNotice("");
    return;
  }

  // Restore this tab's formats pool — the global may point at another tab's
  // video; without this, Download after a tab switch skips audio pairing.
  setLastFetchedFormats(state.formats || null);
  setLastFetchedUrl(state.fetchedUrl || null);

  if (urlInputEl) {
    urlInputEl.removeEventListener("input", resetFetchUI);
    urlInputEl.value = state.url || "";
    urlInputEl.addEventListener("input", resetFetchUI);
  }
  updateYouTubeRouteNotice(urlInputEl?.value || "");

  const panel = document.getElementById("qualityPanel");

  if (state.qualityHTML && panel) {
    panel.innerHTML = state.qualityHTML;
    rebindQualityButtons();
  }

  const localDropZone = document.getElementById("dropZone");

  if (state.qualityVisible && panel) {
    panel.classList.add("visible");
    if (localDropZone) localDropZone.style.display = "none";
  } else {
    if (localDropZone) localDropZone.style.display = "";
  }

  if (state.metaHTML) {
    const oldMeta = document.getElementById("videoMeta");
    if (oldMeta) oldMeta.remove();
    document.querySelector(".download-box")?.insertAdjacentHTML("afterbegin", state.metaHTML);
  }

  // Subtitle panel lives outside qualityPanel (see fetch-formats.js) —
  // re-attach its cached HTML and re-apply selection/subsOnly state that
  // innerHTML cannot carry.
  removeSubtitlePanel();
  if (state.subtitleHTML) {
    document.querySelector(".download-box")?.insertAdjacentHTML("beforeend", state.subtitleHTML);
    restoreSubtitlePanelState(state.subtitleState);
  }

  const downloadBtnEl = document.getElementById("downloadBtn");
  if (state.downloadVisible && downloadBtnEl) {
    downloadBtnEl.classList.add("visible");
  }

  const fetchBtnEl = document.getElementById("fetchBtn");
  if (state.fetchHidden && fetchBtnEl) {
    fetchBtnEl.style.display = "none";
  }

  setSelectedFormatId(state.selectedFormatId || null);
  if (window.selectedFormatId) {
    document.querySelectorAll(".format-card, .quality-btn").forEach(btn => {
      btn.classList.toggle("selected", btn.dataset.formatId === window.selectedFormatId);
    });
  }
}

// ─────────────────────────────────────────────
// PAGE SWITCHING
// ─────────────────────────────────────────────

let pageSwitchGeneration = 0;
let resolveProtocolUiReady;
const protocolUiReady = new Promise(resolve => {
  resolveProtocolUiReady = resolve;
});

let fetchInProgress = false;
let fetchIdleWaiters = [];
let protocolNoPlaylistUrl = null;
window.waitForFetchIdle = () => fetchInProgress
  ? new Promise(resolve => fetchIdleWaiters.push(resolve))
  : Promise.resolve();

async function switchPage(page) {
  const isPageChange = lastAnimatedPage !== page;
  const generation = isPageChange ? ++pageSwitchGeneration : pageSwitchGeneration;
  if (isPageChange) {
    await cancelPendingFetches();
    if (generation !== pageSwitchGeneration) return;
  }

  const dashboard = document.getElementById("homeDashboard");
  const downloaderView = document.getElementById("downloaderView");
  downloaderView?.classList.toggle("playlist-mode", page === "playlist");
  if (page !== "home" && dashboard && !dashboard.hidden) {
    const pages = document.querySelector(".pages");
    if (pages) pages.scrollTop = 0;
  }
  if (page === "home") {
    if (["youtube", "other", "generic"].includes(activeSource)) {
      saveCurrentSourceState(activeSource);
    }
    document.querySelectorAll(".page").forEach(p => p.classList.remove("active"));
    document.getElementById("page-home")?.classList.add("active");
    if (dashboard) dashboard.hidden = false;
    if (downloaderView) downloaderView.hidden = true;
    updateNavActiveState("home");
    if (lastAnimatedPage !== page) {
      animatePageIn(dashboard);
      lastAnimatedPage = page;
    }
    refreshDownloadStatistics();
    await refreshHomeRecentDownloads();
    return;
  }

  if (dashboard) dashboard.hidden = true;
  if (downloaderView) downloaderView.hidden = false;
  const prevSource = activeSource;

  if (prevSource !== page) {
    saveCurrentSourceState(prevSource);
  }

  setActiveSource(page === "playlist" ? "youtube" : page);

  if (page === "queue" || page === "history" || page === "video-processor" || page === "http-torrent") {
    document.querySelectorAll(".page").forEach(p => p.classList.remove("active"));
    const pageEl = document.getElementById(`page-${page}`);
    if (pageEl) pageEl.classList.add("active");
    updateNavActiveState(page);
  } else {
    await loadPage(page);
    if (page === "playlist") {
      await initPlaylistPage();
    } else {
      bindDynamicElements();
      bindPageEvents();
    }
    document.querySelectorAll(".page").forEach(p => p.classList.remove("active"));
    document.getElementById("page-home").classList.add("active");
    if (page !== "playlist") {
      restoreSourceState(page);
    }
    updateNavActiveState(page === "playlist" ? "youtube" : page);

    // The batch panel is pinned to the page it was opened on: while any
    // other page is active it is kept off-DOM (still alive through
    // getActiveBatchPanel) so it never shows up here — and it comes back
    // only on its home page, until Abort / Clear resets the batch.
    // loadPage() may also have destroyed it on the old DOM, hence the
    // isConnected checks.
    const liveBatchPanel = getActiveBatchPanel();
    if (liveBatchPanel) {
      const home = liveBatchPanel.dataset.home;
      if (home && home !== page) {
        if (liveBatchPanel.isConnected) liveBatchPanel.remove();
      } else if (!liveBatchPanel.isConnected) {
        reattachBatchPanel(liveBatchPanel);
      }
    }
  }

  updatePresetAvailabilityForSource();

  // Micro page transition — a subtle fade + rise on the newly visible panel.
  // Skip it when the user re-clicks the page they're already on.
  if (lastAnimatedPage !== page) {
    animatePageIn(
      page === "queue" || page === "history" || page === "video-processor" || page === "http-torrent"
        ? document.getElementById(`page-${page}`)
        : document.getElementById("dynamicPageContainer")
    );
    lastAnimatedPage = page;
  }
}

let lastAnimatedPage = null;

// Re-home a batch panel (import / loading / results) onto the freshly built
// page and keep the normal URL input hidden while a batch panel is showing
// (restoreBatchInputUI() puts everything back on cancel / clear).
function reattachBatchPanel(panel) {
  const box = document.querySelector(".download-box");
  if (!box) return;
  box.appendChild(panel);

  const fetchBtnEl = document.getElementById("fetchBtn");
  if (fetchBtnEl) fetchBtnEl.style.display = "none";
  const inputWrap = document.querySelector(".input-wrap");
  if (inputWrap) inputWrap.style.display = "none";
  const controlsRow = document.querySelector(".controls-row");
  if (controlsRow) controlsRow.style.display = "none";
  const dropEl = document.getElementById("dropZone");
  if (dropEl) dropEl.style.display = "none";
}

// ─────────────────────────────────────────────
// MICRO PAGE TRANSITION
// ─────────────────────────────────────────────

let _pageTransitionStyleInjected = false;

function ensurePageTransitionStyle() {
  if (_pageTransitionStyleInjected) return;
  _pageTransitionStyleInjected = true;

  const style = document.createElement("style");
  style.id = "pageTransitionStyle";
  style.textContent = `
    .micro-in { opacity: 0; transform: translateY(4px); }
    .micro-in.micro-in-go { animation: microPageIn 0.2s cubic-bezier(0.2, 0.6, 0.3, 1) forwards; }
    @keyframes microPageIn {
      from { opacity: 0; transform: translateY(4px); }
      to   { opacity: 1; transform: translateY(0); }
    }

    #impersonateTargetRow .setting-desc {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    @media (max-width: 1200px) {
      .item-timestamp { display: none; }
    }
  `;
  document.head.appendChild(style);
}

function animatePageIn(target) {
  if (!target) return;
  ensurePageTransitionStyle();
  target.classList.remove("micro-in", "micro-in-go");
  void target.offsetWidth;
  target.classList.add("micro-in", "micro-in-go");
  target.addEventListener("animationend", () => {
    target.classList.remove("micro-in", "micro-in-go");
  }, { once: true });
}

// Presets only make sense for sources that report resolution/bitrate. The
// Generic extractor exposes plain streams, so disable the preset selector
// there to avoid silently picking a format the preset can't match.
function updatePresetAvailabilityForSource() {
  const isGeneric = activeSource === "generic";
  const section = document.getElementById("presetSection");
  section?.classList.toggle("preset-unavailable", isGeneric);
  if (presetSelect) presetSelect.disabled = isGeneric;
  window.CustomDropdown?.refresh(presetSelect);
  const addBtn = document.getElementById("addPresetBtn");
  if (addBtn) {
    addBtn.disabled = isGeneric || (settings?.custom_presets || []).length >= 3;
  }
}

function updateNavActiveState(page) {
  document.querySelectorAll("[data-page]").forEach(btn => {
    btn.classList.remove("active");
    if (btn.dataset.page === page) {
      btn.classList.add("active");
      const navTitle = btn.querySelector(".nav-title")?.textContent || "";
      const navSub = btn.querySelector(".nav-sub")?.textContent || "";
      const sourceLabel = document.getElementById("sourceLabel");
      const sourceModeLabel = document.getElementById("sourceModeLabel");
      if (sourceLabel) sourceLabel.textContent = navTitle;
      if (sourceModeLabel) sourceModeLabel.textContent = navSub;
    }
  });
}

window.switchPage = switchPage;

// ─────────────────────────────────────────────
// SIDEBAR COLLAPSE (collapse button, Ctrl+B, or double-click the sidebar's empty space)
// The user's collapsed preference is stored in localStorage. Maximizing
// temporarily expands the sidebar without overwriting that preference, so
// restoring the window brings back the user's collapsed layout.
// The logo only ever navigates Home (instantly, no click delay). Expanded, the
// collapse button appears on sidebar hover; in the collapsed rail it opens in
// a slot under the logo after a 2s logo hover and closes 3s after the pointer
// leaves the sidebar.
// ─────────────────────────────────────────────

// Cached maximized state — syncSidebarTooltips() reads it synchronously so
// the "Collapse sidebar" tip can be dropped the moment the window maximizes.
let _windowMaximized = false;
let _sidebarSyncVersion = 0;
let _toggleRevealTimer;
let _toggleHideTimer;
const SIDEBAR_REVEAL_DELAY_MS = 2000;
const SIDEBAR_HIDE_DELAY_MS = 3000;

function closeSidebarToggleSlot() {
  clearTimeout(_toggleRevealTimer);
  clearTimeout(_toggleHideTimer);
  document.body.classList.remove("sidebar-toggle-open");
}

function syncSidebarTooltips(collapsed) {
  // Custom (data-tooltip) labels while the rail is collapsed; expanded rows
  // show their labels inline, so no tooltip is needed there.
  document.querySelectorAll(".nav-btn").forEach(btn => {
    const title = btn.querySelector(".nav-title")?.textContent || "";
    if (collapsed && title) btn.dataset.tooltip = title;
    else delete btn.dataset.tooltip;
  });
  const toggle = document.getElementById("sidebarToggle");
  if (toggle) {
    toggle.setAttribute("aria-label", "Home");
    toggle.removeAttribute("title");
    toggle.dataset.tooltip = "Home";
  }
  const collapseBtn = document.getElementById("sidebarCollapseBtn");
  if (collapseBtn) {
    const label = collapsed ? "Expand sidebar" : "Collapse sidebar";
    collapseBtn.setAttribute("aria-label", label);
    collapseBtn.dataset.tooltip = `${label} (Ctrl+B)`;
  }
}

async function isWindowMaximized() {
  try {
    _windowMaximized = await getCurrentWindow().isMaximized();
    return _windowMaximized;
  } catch {
    return _windowMaximized;
  }
}

async function syncSidebarWithMaximize() {
  const syncVersion = ++_sidebarSyncVersion;
  const maximized = await isWindowMaximized();
  if (syncVersion !== _sidebarSyncVersion) return;
  const shouldBeCollapsed = localStorage.getItem("vid-dl-sidebar") === "collapsed";
  if (maximized) {
    document.body.classList.remove("sidebar-collapsed");
    closeSidebarToggleSlot();
  } else if (shouldBeCollapsed) {
    document.body.classList.add("sidebar-collapsed");
  }
  // Always resync labels: restoring a collapsed window should expose its
  // expand affordance, while maximized mode keeps the sidebar expanded.
  syncSidebarTooltips(document.body.classList.contains("sidebar-collapsed"));
}

async function toggleSidebar() {
  if (await isWindowMaximized()) return; // not allowed while maximized
  const collapsed = document.body.classList.toggle("sidebar-collapsed");
  localStorage.setItem("vid-dl-sidebar", collapsed ? "collapsed" : "expanded");
  closeSidebarToggleSlot();
  syncSidebarTooltips(collapsed);
}

const sidebarToggleBtn = document.getElementById("sidebarToggle");
if (sidebarToggleBtn) {
  // Logo = Home, immediately. Collapsing lives on its own button / Ctrl+B.
  sidebarToggleBtn.addEventListener("click", () => switchPage("home"));

  // Collapsed rail: hovering the logo for 2s opens the toggle slot.
  sidebarToggleBtn.addEventListener("mouseenter", () => {
    clearTimeout(_toggleHideTimer);
    if (!document.body.classList.contains("sidebar-collapsed")) return;
    clearTimeout(_toggleRevealTimer);
    _toggleRevealTimer = setTimeout(() => {
      if (document.body.classList.contains("sidebar-collapsed")) {
        document.body.classList.add("sidebar-toggle-open");
      }
    }, SIDEBAR_REVEAL_DELAY_MS);
  });
  sidebarToggleBtn.addEventListener("mouseleave", () => clearTimeout(_toggleRevealTimer));

  const sidebarEl = document.querySelector(".sidebar");
  sidebarEl?.addEventListener("mouseenter", () => clearTimeout(_toggleHideTimer));
  sidebarEl?.addEventListener("mouseleave", () => {
    clearTimeout(_toggleRevealTimer);
    clearTimeout(_toggleHideTimer);
    if (document.body.classList.contains("sidebar-toggle-open")) {
      _toggleHideTimer = setTimeout(closeSidebarToggleSlot, SIDEBAR_HIDE_DELAY_MS);
    }
  });
  // Keyboard users: focusing the button keeps the slot open.
  document.getElementById("sidebarCollapseBtn")?.addEventListener("focus", () => clearTimeout(_toggleHideTimer));

  document.getElementById("sidebarCollapseBtn")?.addEventListener("click", () => toggleSidebar());

  document.addEventListener("keydown", event => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    if (event.key.toLowerCase() !== "b") return;
    if (event.target instanceof HTMLElement && event.target.isContentEditable) return;
    event.preventDefault();
    toggleSidebar();
  });
  document.querySelector(".sidebar")?.addEventListener("dblclick", (e) => {
    if (e.target.closest("button, a, input")) return;
    toggleSidebar();
  });
  syncSidebarTooltips(document.body.classList.contains("sidebar-collapsed"));
  syncSidebarWithMaximize();
  let sidebarResizeTimer = null;
  getCurrentWindow().onResized(() => {
    clearTimeout(sidebarResizeTimer);
    sidebarResizeTimer = setTimeout(syncSidebarWithMaximize, 150);
  }).catch(() => {});
}

// ─────────────────────────────────────────────
// CLIPBOARD
// ─────────────────────────────────────────────

function showClipboardPermissionPrompt() {
  const overlay = document.getElementById("clipboardPermissionOverlay");
  if (!overlay) return;
  overlay.classList.add("open");
}

function hideClipboardPermissionPrompt() {
  const overlay = document.getElementById("clipboardPermissionOverlay");
  if (!overlay) return;
  overlay.classList.remove("open");
}

// Pasting (auto or manual) must respect the page the user is on: each
// dedicated page only accepts its own platform, Generic / Other accept any
// http(s) URL except dedicated platforms and rule-blocked (DRM) URLs.
function isAutoPasteUrlAllowed(url) {
  return Boolean(sourceConfig[activeSource]?.validate(url)) ||
    (activeSource === "youtube" && getYouTubeRouteTarget(url) === "other");
}

function fetchPastedUrl(input) {
  if (!input) return;
  if (input.id === "playlistUrl") {
    document.getElementById("playlistFetchBtn")?.click();
    return;
  }
  if (input !== window.urlInput || isBulkModeActive) return;
  const url = input.value.trim();
  if (activeSource === "youtube" && getYouTubeRouteTarget(url)) return;
  if (url && sourceConfig[activeSource]?.validate(url)) {
    window.fetchBtn?.click();
  }
}

function getYouTubeRouteTarget(value) {
  let url;
  try {
    url = new URL(String(value || "").trim());
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol)) return null;
  if (checkUrl(url.href).blocked) return null;

  if (!isYouTubeUrl(url.href)) return "other";
  const host = url.hostname.toLowerCase();
  const directPlaylistHost = host === "youtube.com" || host.endsWith(".youtube.com");
  return directPlaylistHost && url.pathname.replace(/\/+$/, "") === "/playlist" &&
    Boolean(url.searchParams.get("list")?.trim())
    ? "playlist"
    : null;
}

function updateYouTubeRouteNotice(value) {
  const notice = document.getElementById("youtubeUrlRouteNotice");
  const action = document.getElementById("youtubeUrlRouteAction");
  if (!notice || !action) return;

  const target = getYouTubeRouteTarget(value);
  action.textContent = target === "playlist"
    ? "Need to Download YouTube Playlist?"
    : target === "other"
      ? "Head to Universal Tab"
      : "";
  action.href = target === "playlist" ? "#playlist" : "#other";
  action.dataset.routeTarget = target || "";
  notice.classList.toggle("visible", Boolean(target));
  notice.setAttribute("aria-hidden", target ? "false" : "true");
}

async function followYouTubeRouteNotice(input) {
  const target = getYouTubeRouteTarget(input.value);
  if (!target) {
    updateYouTubeRouteNotice(input.value);
    return;
  }

  const url = input.value.trim();
  try {
    await switchPage(target);
    const destinationInput = document.getElementById(target === "playlist" ? "playlistUrl" : "url");
    if (!destinationInput) throw new Error("The destination URL field is not ready");

    destinationInput.value = url;
    destinationInput.dispatchEvent(new Event("input", { bubbles: true }));

    if (target === "playlist") {
      const fetchButton = document.getElementById("playlistFetchBtn");
      if (!fetchButton) throw new Error("The playlist Fetch button is not ready");
      fetchButton.click();
    } else {
      if (typeof window.fetchUrl !== "function") throw new Error("The Universal Fetch action is not ready");
      await window.fetchUrl();
    }
  } catch (error) {
    console.error("Could not redirect and fetch this URL:", error);
    showToast("Could not switch tabs and fetch this URL.", "error");
  }
}

async function pasteFromClipboard() {
  hideClipboardPermissionPrompt();
  try {
    const text = await readText();
    if (text && window.urlInput) {
      const trimmed = text.trim();
      const result = checkUrl(trimmed);
      if (result.blocked) {
        alert(result.message);
        return;
      }
      if (!isAutoPasteUrlAllowed(trimmed)) {
        alert("Clipboard isn't a valid URL for this page.");
        return;
      }
      window.urlInput.value = trimmed;
      window.urlInput.dispatchEvent(new Event("input", { bubbles: true }));
      fetchPastedUrl(window.urlInput);
    }
  } catch (err) {
    console.error("Clipboard read failed:", err);
  }
}

// ─────────────────────────────────────────────
// DYNAMIC DOM
// ─────────────────────────────────────────────

function bindDynamicElements() {
  window.urlInput = document.getElementById("url");
  window.pasteBtn = document.getElementById("pasteBtn");
  window.fetchBtn = document.getElementById("fetchBtn");
  window.downloadBtn = document.getElementById("downloadBtn");
  window.dropZone = document.getElementById("dropZone");
  syncDynamicElementsFromWindow();
}

// Injected once: hover pointer + the small click colour pulse for the zone.
function ensureDropZoneStyle() {
  if (document.getElementById("dropZoneStyle")) return;

  const style = document.createElement("style");
  style.id = "dropZoneStyle";
  style.textContent = `
    #dropZone { cursor: pointer; }
    .drop-zone.zone-hype { animation: dropZoneHype 0.45s ease; }
    @keyframes dropZoneHype {
      0%   { box-shadow: 0 0 0 0 rgba(59,130,246,0.55); background-color: var(--accent-dim); }
      100% { box-shadow: 0 0 0 14px rgba(59,130,246,0); background-color: transparent; }
    }
  `;
  document.head.appendChild(style);
}

// Remove the drop zone, then add it back. The zone is rebuilt from scratch in
// JS (never trusted to the static page HTML) so both behaviours are always
// wired: click opens the native "Open file" picker, and drag-and-drop works
// for both files and dragged text.
function ensureDropZone() {
  document.querySelectorAll("#dropZone").forEach(el => el.remove());
  const oldInput = document.getElementById("urlFileInput");
  if (oldInput) oldInput.remove();

  const hero = document.querySelector("#dynamicPageContainer .hero, .hero");
  if (!hero || hero.dataset.source === "generic") return;

  const downloadBox = document.querySelector("#dynamicPageContainer .download-box, .download-box");
  if (!downloadBox) return;

  const zone = document.createElement("div");
  zone.className = "drop-zone";
  zone.id = "dropZone";

  const icon = document.createElement("span");
  icon.className = "drop-icon";
  icon.textContent = "⤵";

  const textWrap = document.createElement("span");
  textWrap.className = "drop-text";

  const title = document.createElement("span");
  title.className = "drop-title";
  title.textContent = "Drop a URL file or drag & drop links here";

  const sub = document.createElement("span");
  sub.className = "drop-sub";
  sub.textContent = "TXT · CSV · XML · MD · pasted URL list — one URL per row";

  textWrap.append(title, sub);
  zone.append(icon, textWrap);

  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.id = "urlFileInput";
  fileInput.accept = ".txt,.csv,.xml,.md";
  fileInput.hidden = true;
  zone.appendChild(fileInput);

  downloadBox.after(zone);

  ensureDropZoneStyle();

  // Click → open the native file selection dialog, with a tiny colour pulse.
  zone.addEventListener("click", () => {
    zone.classList.remove("zone-hype");
    void zone.offsetWidth;
    zone.classList.add("zone-hype");
    fileInput.click();
  });
  fileInput.addEventListener("change", handleUrlFile);

  // Drag & drop over the zone.
  zone.addEventListener("dragover", e => {
    e.preventDefault();
    zone.classList.add("drag-over");
  });

  zone.addEventListener("dragleave", () => {
    zone.classList.remove("drag-over");
  });

  zone.addEventListener("drop", async e => {
    e.preventDefault();
    zone.classList.remove("drag-over");

    const files = Array.from(e.dataTransfer.files || []);

    // Dragged links arrive as text/uri-list (browser address bar / page
    // links) or text/html, and WebView2 may leave text/plain empty for
    // external drags. Browsers also sometimes attach a fake File entry to
    // URL drags, so any real http(s) URLs in the drag text win over files.
    const uriList = (e.dataTransfer.getData("text/uri-list") || "").trim();
    const droppedText = (uriList ||
      e.dataTransfer.getData("text/plain") ||
      e.dataTransfer.getData("text/html") || "").trim();

    const urls = extractUrlsFromText(droppedText);
    if (urls.length) {
      // Same click pulse for URL drops. showBatchImportUI hides this zone the
      // moment it runs, so let the 0.45s animation finish before switching UIs.
      zone.classList.remove("zone-hype");
      void zone.offsetWidth;
      zone.classList.add("zone-hype");
      const rawLineCount = droppedText.split(/\r?\n/).filter(l => l.trim() !== "").length;
      setTimeout(() => processBatchUrls(urls, { fileName: "pasted text", rawLineCount }), 300);
      return;
    }

    // No http(s) content — treat the drop as a file.
    if (files.length > 1) { alert("Please drop only one file."); return; }
    const file = files[0];
    if (!file) return;

    const allowed = [".txt", ".csv", ".xml", ".md"];
    const ext = "." + file.name.split(".").pop().toLowerCase();
    if (!allowed.includes(ext)) { alert("Supported files:\n\nTXT\nCSV\nXML\nMD"); return; }

    const text = await file.text();
    if (!text.trim()) { alert("The dropped file is empty."); return; }

    const allUrls = extractUrlsFromText(text);
    if (!allUrls.length) { alert("No URLs were found in that file."); return; }

    const rawLineCount = text.split(/\r?\n/).filter(l => l.trim() !== "").length;
    processBatchUrls(allUrls, { fileName: file.name, rawLineCount });
  });

  // Refresh shared references (state.js keeps dropZone in sync).
  window.dropZone = zone;
  setDropZone(zone);

  // A URL dropped just outside the zone would otherwise make WebView2
  // navigate the whole app away. Swallow those drops and hint instead.
  document.addEventListener("drop", (e) => {
    const types = e.dataTransfer?.types || [];
    const hasUri = types.includes("text/uri-list");
    const hasFiles = types.includes("Files");
    if (!hasUri && !hasFiles) return;
    e.preventDefault();
    if (!e.target.closest?.("#dropZone")) {
      zone.classList.remove("zone-hype");
      void zone.offsetWidth;
      zone.classList.add("zone-hype");
    }
  }, true);
}

// ─────────────────────────────────────────────
// PAGE EVENTS
// ─────────────────────────────────────────────

function bindPageEvents() {
  // Rebuild the drop zone first so the _dropZone references captured below
  // point at the freshly created element (hiding it post-fetch still works).
  ensureDropZone();

  const _urlInput = window.urlInput;
  const _pasteBtn = window.pasteBtn;
  const _fetchBtn = window.fetchBtn;
  const _downloadBtn = window.downloadBtn;
  const _dropZone = window.dropZone;
  let inputEditGeneration = 0;
  let activeFetchCancelled = false;

  if (!_urlInput) return;

  _urlInput.addEventListener("input", (e) => {
    inputEditGeneration++;
    if (fetchInProgress && !activeFetchCancelled) {
      activeFetchCancelled = true;
      void cancelPendingFetches();
    }
    const raw = e.target.value.trim();
    if (!raw && !isBulkModeActive) {
      resetFetchUI();
      return;
    }
    const result = checkUrl(raw);
    if (result.blocked) {
      alert(result.message);
      _urlInput.value = "";
      resetFetchUI();
    }
  });
  _urlInput.addEventListener("input", () => updateYouTubeRouteNotice(_urlInput.value));

  _urlInput.addEventListener("paste", () => {
    setTimeout(() => fetchPastedUrl(_urlInput), 0);
  });

  _urlInput.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const fetchVisible = _fetchBtn && _fetchBtn.style.display !== "none";
    if (fetchVisible && !_fetchBtn.disabled) {
      _fetchBtn.click();
    } else if (_downloadBtn && _downloadBtn.classList.contains("visible") && !_downloadBtn.disabled) {
      _downloadBtn.click();
    }
  });

  const allNotices = document.querySelectorAll("[id$='Notice']");
  allNotices.forEach(notice => notice.classList.remove("visible"));

  const universalNotice = document.getElementById("universalNotice");
  if (universalNotice) {
    if (activeSource === "generic" || activeSource === "other") {
      universalNotice.classList.add("visible");
    } else {
      universalNotice.classList.remove("visible");
    }
  }

  const youtubeRouteAction = document.getElementById("youtubeUrlRouteAction");
  updateYouTubeRouteNotice(_urlInput.value);
  if (youtubeRouteAction) {
    youtubeRouteAction.onclick = event => {
      event.preventDefault();
      void followYouTubeRouteNotice(_urlInput);
    };
  }

  if (_pasteBtn) {
    _pasteBtn.closest(".input-wrap")?.classList.add("paste-go");
    _pasteBtn.setAttribute("aria-label", "Paste and fetch");

    _pasteBtn.onclick = async () => {
      try {
        const text = await readText();
        if (text) {
          const trimmed = text.trim();
          const result = checkUrl(trimmed);
          if (result.blocked) {
            alert(result.message);
            return;
          }
          if (!isAutoPasteUrlAllowed(trimmed)) {
            alert("Clipboard isn't a valid URL for this page.");
            return;
          }
          if (activeSource === "other") {
            resetFetchUI();
          }
          _urlInput.value = trimmed;
          _urlInput.dispatchEvent(new Event("input", { bubbles: true }));
          fetchPastedUrl(_urlInput);
        }
      } catch (err) {
        console.error("Clipboard read failed:", err);
        alert("Clipboard access failed. Please paste the URL manually by Ctrl+V");
      }
    };
  }

  const clipboardAllow = document.getElementById("clipboardAllowBtn");
  if (clipboardAllow) clipboardAllow.onclick = pasteFromClipboard;

  const clipboardCancel = document.getElementById("clipboardCancelBtn");
  if (clipboardCancel) clipboardCancel.onclick = hideClipboardPermissionPrompt;

  // FETCH
  if (_fetchBtn) {
    // Each page ships its own label ("Fetch" / "Fetch the Videos") — restore
    // THAT text after a fetch instead of a hardcoded string.
    const fetchBtnDefaultText = _fetchBtn.textContent.trim() || "Fetch";
    window.fetchUrl = _fetchBtn.onclick = async (options = {}) => {
      const url = _urlInput.value.trim();
      if (!url) { alert("Enter URL"); return; }

      const config = sourceConfig[activeSource];
      if (!config.validate(url)) { alert("Invalid URL for this page"); return; }

      const forceNoPlaylist = options.forceNoPlaylist === true;
      protocolNoPlaylistUrl = forceNoPlaylist ? url : null;
      const fetchGeneration = pageSwitchGeneration;
      const inputGeneration = inputEditGeneration;
      let fetchedSuccessfully = false;

      try {
        fetchInProgress = true;
        activeFetchCancelled = false;
        _fetchBtn.disabled = true;
        _fetchBtn.textContent = "Fetching...";

        if (_dropZone) _dropZone.style.display = "none";
        showVideoMetaSkeleton();
        const data = await fetchFormats(url, config.generic, forceNoPlaylist);
        if (fetchGeneration !== pageSwitchGeneration ||
            inputGeneration !== inputEditGeneration ||
            _urlInput.value.trim() !== url) return;
        await yieldToMain();
        if (fetchGeneration !== pageSwitchGeneration ||
            inputGeneration !== inputEditGeneration ||
            _urlInput.value.trim() !== url) return;

        renderVideoMeta(data);
        if (config.generic) {
          renderGenericFormats(data);
          removeSubtitlePanel();
        } else {
          renderFormats(data.formats || []);
          renderSubtitlePanel(data, url);
        }
        updateVideoMetaFormatDetails(window.selectedFormatId, data.formats || []);

        try {
          const currentSettings = getSettingsFromUI();
          if (!config.generic && currentSettings.preset && currentSettings.preset !== "choose") {
            const fmt = chooseFormatForPreset(data.formats || [], currentSettings.preset, currentSettings.custom_presets || []);
            if (fmt) {
              setSelectedFormatId(fmt);
              const qualityPanel = document.getElementById("qualityPanel");
              if (qualityPanel) {
                qualityPanel.classList.remove("visible");
                qualityPanel.style.display = "none";
              }
              if (_fetchBtn) _fetchBtn.style.display = "none";
              _downloadBtn.classList.add("visible");
            }
          }
        } catch (e) {
          console.error('Preset auto-select failed:', e);
        }

        if (_dropZone) _dropZone.style.display = "none";
        setIsBulkModeActive(false);
        _downloadBtn.classList.add("visible");
        _fetchBtn.style.display = "none";
        setLastFetchedSource(activeSource);
        fetchedSuccessfully = true;

        const appWindow = getCurrentWindow();
        const maximized = await isWindowMaximized();
        const fullscreen = await appWindow.isFullscreen().catch(error => {
          console.warn("Could not check the window's fullscreen state:", error);
          return false;
        });
        const controlsRow = document.querySelector(".controls-row");
        const panel = document.getElementById("qualityPanel");
        if (maximized || fullscreen) {
          [controlsRow, panel].forEach((element, index) => {
            if (!element) return;
            element.classList.remove("fetch-fade-down");
            void element.offsetWidth;
            element.style.setProperty("--fetch-reveal-index", String(index));
            element.classList.add("fetch-fade-down");
          });
        } else {
          controlsRow?.scrollIntoView({
            behavior: "smooth",
            block: "start"
          });
        }

      } catch (err) {
        if (isFetchCancelledError(err)) return;
        console.error("FETCH ERROR:", err);
        // Backend errors arrive as a JSON string {"message", "raw"} — show
        // the friendly message, not the blob. Smart-auth throws a plain
        // Error("Pass authentication to access this video") instead.
        let msg = err?.message || String(err);
        try {
          const parsed = JSON.parse(msg);
          if (parsed && typeof parsed === "object" && parsed.message) msg = parsed.message;
        } catch (_) { /* not a backend JSON error */ }
        alert("Failed to fetch video: " + msg);
      } finally {
        clearVideoMetaSkeleton();
        if (!fetchedSuccessfully && fetchGeneration === pageSwitchGeneration && _dropZone) {
          _dropZone.style.display = "";
        }
        if (_fetchBtn) {
          _fetchBtn.disabled = false;
          _fetchBtn.textContent = fetchBtnDefaultText;
        }
        fetchInProgress = false;
        activeFetchCancelled = false;
        fetchIdleWaiters.forEach(resolve => resolve());
        fetchIdleWaiters = [];
      }
    };
  }

  // DOWNLOAD
  if (_downloadBtn) {
    // Button feedback controller. Idempotent per element, so it is safe when
    // bindPageEvents runs again after a page swap (youtube / other / generic).
    const downloadFx = mountDownloadFx(_downloadBtn);

    _downloadBtn.onclick = async (evt) => {
      // Duplicate-click guard: ignore clicks (and the Enter shortcut) while the
      // previous click is still being added to the queue.
      if (downloadFx?.isBusy()) return;

      const url = _urlInput.value.trim();
      if (!url) { alert("Enter URL"); return; }
      if (!window.selectedFormatId) { alert("Select quality first"); return; }
      const selectedFormatId = window.selectedFormatId;
      const subtitleSnapshot = lastFetchedUrl === url ? getSubtitlePanelState() : null;
      const subtitleOnly = subtitleSnapshot
        ? (document.getElementById("subOnlyCheck")?.checked ?? subtitleSnapshot.subsOnly)
        : false;

      const detectedPlatform = detectPlatform(url);
      const restrictedPlatforms = ["youtube"];

      if ((activeSource === "generic" || activeSource === "other") &&
          detectedPlatform && restrictedPlatforms.includes(detectedPlatform)) {
        alert(`This is a ${detectedPlatform.charAt(0).toUpperCase() + detectedPlatform.slice(1)} video. Please use the dedicated ${detectedPlatform.charAt(0).toUpperCase() + detectedPlatform.slice(1)} tab to download it.`);
        return;
      }

      // Validation passed: start the pending animation. It resolves to
      // success or error only when the queue actually reports back (below).
      const fxOp = downloadFx?.begin(evt) ?? null;

      const count = queueCount;
      count?.classList.remove("is-bumped");
      void count?.offsetWidth;
      count?.classList.add("is-bumped");
      setTimeout(() => count?.classList.remove("is-bumped"), 700);

      setActiveQueueCount(activeQueueCount + 1);
      queueCount.textContent = String(activeQueueCount);

      // Release this click's slot in the counter exactly once, whichever path
      // (task finished, task failed, enqueue threw) gets there first.
      let counted = true;
      const releaseCount = () => {
        if (!counted) return;
        counted = false;
        setActiveQueueCount(activeQueueCount - 1);
        if (activeQueueCount < 0) setActiveQueueCount(0);
        queueCount.textContent = String(activeQueueCount);
      };

      try {
        const ticket = enqueue(async () => {
          try {
            await startDownload(url, selectedFormatId, {
              forceNoPlaylist: protocolNoPlaylistUrl === url,
              subtitleOnly,
              subtitleSelection: subtitleSnapshot?.selection || null,
              // Fired once the item really exists in the queue list.
              onQueued: () => fxOp?.succeed()
            });
          } catch (err) {
            // Failed before a queue item was created. No-op if the button has
            // already reported success. Re-thrown so the queue logs it as before.
            fxOp?.fail(err);
            throw err;
          } finally {
            releaseCount();
          }
        });
        // Parked behind a paused queue / full slots: it is accepted and counted
        // even though no list item exists yet, so confirm right away.
        if (ticket?.waiting) fxOp?.succeed();
      } catch (err) {
        console.error("Could not add the download to the queue:", err);
        releaseCount();
        fxOp?.fail(err);
      }
    };
  }
}

// ─────────────────────────────────────────────
// WINDOW CONTROLS
// ─────────────────────────────────────────────

function initWindowControls() {
  const appWindow = getCurrentWindow();
  document.getElementById("min-btn")?.addEventListener("click", () => appWindow.minimize());
  document.getElementById("max-btn")?.addEventListener("click", async () => {
    (await appWindow.isMaximized()) ? appWindow.unmaximize() : appWindow.maximize();
  });
  document.getElementById("close-btn")?.addEventListener("click", () => appWindow.close());

  // Zoom state drives the maximize button's inverted hover art. The DOM
  // resize event fires on maximize, restore, and snap-layout moves.
  const syncMaximizedClass = () => {
    appWindow
      .isMaximized()
      .then((m) => {
        document.body.classList.toggle("window-maximized", m);
        const maxBtn = document.getElementById("max-btn");
        if (maxBtn) {
          const label = m ? "Restore" : "Maximize";
          maxBtn.title = label;
          maxBtn.setAttribute("aria-label", label);
        }
      })
      .catch(() => {});
  };
  window.addEventListener("resize", syncMaximizedClass);
  syncMaximizedClass();

  // Plant the Win11 Snap Layout overlay over the maximize button.
  initSnapOverlay();

  window.addEventListener("blur", () => document.body.classList.add("window-unfocused"));
  window.addEventListener("focus", () => document.body.classList.remove("window-unfocused"));
}

// ─────────────────────────────────────────────
// FILE DROP (Tauri window-level drag & drop)
// ─────────────────────────────────────────────

function setDropZoneHighlight(on) {
  const dz = document.getElementById("dropZone");
  if (!dz) return;
  dz.classList.toggle("drag-over", on);
}

function isDropZoneVisible() {
  const dz = document.getElementById("dropZone");
  if (!dz || !document.getElementById("page-home")?.classList.contains("active")) return false;
  return dz.style.display !== "none" && !dz.hidden;
}

function dropPointerInZone(position) {
  if (!position || typeof position.x !== "number" || typeof position.y !== "number") return true;
  const dz = document.getElementById("dropZone");
  if (!dz) return false;
  const rect = dz.getBoundingClientRect();
  const scale = window.devicePixelRatio || 1;
  const x = position.x / scale;
  const y = position.y / scale;
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

async function handleDroppedFilePaths(paths) {
  if (!isDropZoneVisible() || !paths || !paths.length) return;
  if (paths.length > 1) {
    alert("Please drop only one file.");
    return;
  }

  const filePath = paths[0];
  const allowed = [".txt", ".csv", ".xml", ".md"];
  const ext = "." + filePath.split(".").pop().toLowerCase();
  if (!allowed.includes(ext)) {
    alert("Supported files:\n\nTXT\nCSV\nXML\nMD");
    return;
  }

  try {
    const text = await invoke("read_text_file", { path: filePath });
    if (!text || !text.trim()) {
      alert("The dropped file is empty.");
      return;
    }

    const allUrls = extractUrlsFromText(text);
    if (!allUrls.length) {
      alert("No URLs were found in that file.");
      return;
    }

    const rawLineCount = text.split(/\r?\n/).filter(l => l.trim() !== "").length;
    processBatchUrls(allUrls, { fileName: filePath.split(/[\\/]/).pop(), rawLineCount });
  } catch (err) {
    console.error("Failed to read dropped file:", err);
    alert("Failed to read the dropped file: " + (err?.message || String(err)));
  }
}

function initFileDrop() {
  getCurrentWindow().onDragDropEvent((event) => {
    const payload = event.payload;
    if (payload.type === "enter" || payload.type === "over") {
      if (isDropZoneVisible() && dropPointerInZone(payload.position)) {
        setDropZoneHighlight(true);
      }
    } else if (payload.type === "leave") {
      setDropZoneHighlight(false);
    } else if (payload.type === "drop") {
      setDropZoneHighlight(false);
      handleDroppedFilePaths(payload.paths);
    }
  }).catch(err => console.error("Failed to init file drop events:", err));
}

// ─────────────────────────────────────────────
// INPUT CONTEXT MENU (right-click "Paste" on inputs)
// ─────────────────────────────────────────────

let inputContextMenuEl = null;

function insertTextIntoElement(el, text) {
  try {
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    el.value = el.value.slice(0, start) + text + el.value.slice(end);
    const pos = start + text.length;
    el.setSelectionRange(pos, pos);
  } catch {
    el.value += text;
  }
  el.focus();
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function initInputContextMenu() {
  if (inputContextMenuEl) return;
  const menu = document.createElement("div");
  menu.className = "input-context-menu";
  menu.hidden = true;
  document.body.appendChild(menu);
  inputContextMenuEl = menu;

  document.addEventListener("contextmenu", (e) => {
    const target = e.target.closest?.(
      "input:not([type=checkbox]):not([type=radio]):not([type=range]), textarea"
    );
    if (!target || target.disabled || target.readOnly) return;
    e.preventDefault();

    const hasSelection = target.selectionStart != null
      && target.selectionEnd != null
      && target.selectionStart !== target.selectionEnd;

    let html = "";
    if (hasSelection) {
      html += `<button type="button" data-act="copy">Copy</button>`;
    }
    html += `<button type="button" data-act="paste">Paste</button>`;
    menu.innerHTML = html;

    menu.querySelector('[data-act="paste"]').addEventListener("click", () => {
      menu.hidden = true;
      pasteIntoInput(target);
    });

    if (hasSelection) {
      menu.querySelector('[data-act="copy"]').addEventListener("click", async () => {
        menu.hidden = true;
        const start = target.selectionStart ?? 0;
        const end = target.selectionEnd ?? 0;
        const text = target.value.slice(start, end);
        if (text) {
          try {
            await writeText(text);
            showToast("✓ Copied to Clipboard");
          } catch (err) {
            console.error("Copy failed:", err);
            alert("Could not copy to clipboard: " + (err?.message || String(err)));
          }
        }
      });
    }

    const menuW = Math.min(menu.offsetWidth || 120, window.innerWidth - 16);
    const menuH = menu.offsetHeight || 40;
    menu.style.left = `${Math.max(8, Math.min(e.pageX, window.innerWidth - menuW - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(e.pageY, window.innerHeight - menuH - 8))}px`;
    menu.hidden = false;
  }, true);

  document.addEventListener("click", () => {
    if (inputContextMenuEl) inputContextMenuEl.hidden = true;
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && inputContextMenuEl) inputContextMenuEl.hidden = true;
  });
}

async function pasteIntoInput(target) {
  let text = "";
  try {
    text = await readText();
  } catch (err) {
    console.error("Clipboard read failed:", err);
    return;
  }
  if (text) {
    insertTextIntoElement(target, text);
    fetchPastedUrl(target);
  }
}

// ─────────────────────────────────────────────
// SIDEBAR NAVIGATION
// ─────────────────────────────────────────────

function initSidebar() {
  document.querySelectorAll("[data-page]").forEach(btn => {
    btn.onclick = async () => {
      btn.classList.remove("nav-tap");
      void btn.offsetWidth;
      btn.classList.add("nav-tap");
      const page = btn.dataset.page;
      await switchPage(page);
    };
  });
}

// ─────────────────────────────────────────────
// INITIALIZATION
// ─────────────────────────────────────────────

// NOTE: The Startup Manager (startup.js) coordinates all startup work.
// Critical UI wiring below happens synchronously so the window is interactive
// immediately. Everything else (settings, history, dependencies, Firebase,
// update checks…) runs as prioritized background tasks that never block.

async function loadLocalSettings() {
  try {
    const loaded = await invoke("load_settings");
    console.log("Settings loaded:", loaded);
    const { auto_filling: legacyAutoFilling, ...savedSettings } = loaded || {};
    setSettings({
      ...getDefaultSettings(),
      ...savedSettings,
      auto_paste: Boolean(savedSettings.auto_paste || legacyAutoFilling)
    });
    settings.custom_presets = (loaded.custom_presets || []);
  } catch {
    console.log("[settings] no settings file yet, using defaults");
    setSettings(getDefaultSettings());
  }
}

function applySettingsToUi() {
  if (!settings) return;
  loadSavedSettings();
  syncNativeTitlebarTheme();
}

function initPresetsTask() {
  const { refreshCustomUI, updatePresetDescription } = initPresetUI();
  setTimeout(() => {
    try {
      refreshCustomUI();
      updatePresetDescription();
    } catch (e) {
      console.error('Failed to init preset UI', e);
    }
  }, 200);
}

async function dependencyCheckStartup() {
  try {
    await checkAndDisplayDependencies();
  } catch (e) {
    console.error("Dependency scan startup failed:", e);
  }
}

function wireAutoSave() {
  [thumbnailToggle, subsToggle, noPlaylistToggle, proxyToggle, ipv4Toggle, metadataToggle].forEach(toggle => {
    toggle?.addEventListener("change", saveSettings);
  });

  const autoUpdateYtdlp = document.getElementById("autoUpdateYtdlp");
  autoUpdateYtdlp?.addEventListener("change", saveSettings);

  const startupOnStart = document.getElementById("startupOnStart");
  startupOnStart?.addEventListener("change", async () => {
    await saveSettings();
    invoke("set_startup_on_start", { enabled: startupOnStart.checked }).catch(err => {
      console.error("Failed to set startup on start:", err);
    });
  });

  const minimizeToTray = document.getElementById("minimizeToTray");
  minimizeToTray?.addEventListener("change", saveSettings);

  const autoPaste = document.getElementById("autoPaste");
  autoPaste?.addEventListener("change", saveSettings);

  const showLogs = document.getElementById("showLogs");
  showLogs?.addEventListener("change", saveSettings);

  const hardwareAcceleration = document.getElementById("hardwareAcceleration");
  hardwareAcceleration?.addEventListener("change", saveSettings);

  const aria2cYtdlpEnabled = document.getElementById("aria2cYtdlpEnabled");
  aria2cYtdlpEnabled?.addEventListener("change", saveSettings);

  proxyUrl?.addEventListener("change", saveSettings);
  socketTimeoutInput?.addEventListener("input", saveSettings);
  socketTimeoutInput?.addEventListener("change", saveSettings);
  sourceAddressSelect?.addEventListener("change", saveSettings);
  multiNetworkToggle?.addEventListener("change", async () => {
    await populateNetworkAdapters(sourceAddressSelect?.value);
    await saveSettings();
  });
  multiNetworkAdapters?.addEventListener("change", saveSettings);

  const duplicateHandlingSelect = document.getElementById("duplicateHandlingSelect");
  duplicateHandlingSelect?.addEventListener("change", saveSettings);

  const speedLimitInput = document.getElementById("speedLimitInput");
  speedLimitInput?.addEventListener("input", saveSettings);
  speedLimitInput?.addEventListener("change", saveSettings);

  // File Naming (per-type filename templates + restrict/reverse toggles).
  initFileNamingUI({ onChange: saveSettings });
}

window.addEventListener("DOMContentLoaded", () => {

  // ── CRITICAL: wire the basic UI synchronously, no awaits ──
  initWindowControls();
  initFileDrop();
  initInputContextMenu();
  initSettings();
  initSidebar();
  initQueueControls();
  initScheduledDownloads();
  window.addEventListener("scheduled-downloads-claimed", () => switchPage("queue"));
  initAdvancedSettingsTabs();
  initExtensionLab();
  initVideoProcessor();
  initHttpTorrent();

  document.querySelectorAll(".setting-link[data-url]").forEach(el => {
    el.addEventListener("click", event => {
      event.preventDefault();
      invoke("open_url", { url: el.dataset.url });
    });
  });
  document.getElementById("viewThirdPartyNotices")?.addEventListener("click", event => {
    event.preventDefault();
    invoke("open_third_party_licenses").catch(error => {
      console.error("Could not open third-party notices:", error);
      showToast("Could not open third-party notices.", "error");
    });
  });
  document.getElementById("openPlaylistPage")?.addEventListener("click", async event => {
    event.preventDefault();
    document.getElementById("settingsOverlay")?.classList.remove("open");
    await switchPage("playlist");
  });
  initStartupStatus();

  listen("open-settings", () => {
    const settingsBtn = document.getElementById("settingsBtn");
    if (settingsBtn) settingsBtn.click();
  });

  // ── CRITICAL tasks (sequential, fast, local) ──
  registerStartupTask({
    name: "settings",
    label: "Settings",
    priority: STARTUP_PRIORITY.CRITICAL,
    fn: loadLocalSettings
  });

  registerStartupTask({
    name: "theme",
    label: "Theme",
    priority: STARTUP_PRIORITY.CRITICAL,
    fn: applySettingsToUi
  });

  registerStartupTask({
    name: "page",
    label: "Main Page",
    priority: STARTUP_PRIORITY.CRITICAL,
    fn: async () => {
      try {
        await switchPage("home");
      } finally {
        resolveProtocolUiReady();
      }
    }
  });

  // ── IMPORTANT tasks (parallel, never block critical path) ──
  registerStartupTask({
    name: "presets",
    label: "Presets",
    priority: STARTUP_PRIORITY.IMPORTANT,
    fn: initPresetsTask
  });

  registerStartupTask({
    name: "history",
    label: "History",
    priority: STARTUP_PRIORITY.IMPORTANT,
    fn: async () => {
      await loadHistoryFromStorage();
      await restorePausedDownloads();
      await restorePausedAria2Downloads();
    }
  });

  registerStartupTask({
    name: "scheduled-downloads",
    label: "Scheduled Downloads",
    priority: STARTUP_PRIORITY.IMPORTANT,
    fn: startScheduledDownloadProcessing
  });

  registerStartupTask({
    name: "home",
    label: "Home",
    priority: STARTUP_PRIORITY.IMPORTANT,
    fn: initHome
  });

  registerStartupTask({
    name: "extension-downloads",
    label: "Browser Downloads",
    priority: STARTUP_PRIORITY.IMPORTANT,
    fn: initExtensionDownloadHandoff
  });

  registerStartupTask({
    name: "deps",
    label: "Dependencies",
    priority: STARTUP_PRIORITY.IMPORTANT,
    fn: dependencyCheckStartup
  });

  registerStartupTask({
    name: "notifications",
    label: "Notifications",
    priority: STARTUP_PRIORITY.IMPORTANT,
    fn: initNotifications
  });

  registerStartupTask({
    name: "impersonate",
    label: "Impersonate",
    priority: STARTUP_PRIORITY.IMPORTANT,
    fn: initImpersonateUI
  });

  registerStartupTask({
    name: "output-path",
    label: "Output Path",
    priority: STARTUP_PRIORITY.IMPORTANT,
    fn: initOutputPath
  });

  registerStartupTask({
    name: "auto-save",
    label: "Auto Save",
    priority: STARTUP_PRIORITY.IMPORTANT,
    fn: wireAutoSave
  });

  let startupAppUpdateCheck = Promise.resolve(null);
  let startupYtdlpCheck = Promise.resolve(null);

  registerStartupTask({
    name: "update-check",
    label: "Update Check",
    priority: STARTUP_PRIORITY.BACKGROUND,
    fn: () => {
      startupAppUpdateCheck = checkUpdatesOnStartup();
      return startupAppUpdateCheck;
    }
  });

  // ── BACKGROUND tasks (optional online / slow services — never block UI) ──
  registerStartupTask({
    name: "firebase",
    label: "Connection",
    priority: STARTUP_PRIORITY.BACKGROUND,
    silent: true,
    fn: () => initializeUser()
  });

  registerStartupTask({
    name: "ytdlp-version",
    label: "yt-dlp Version",
    priority: STARTUP_PRIORITY.BACKGROUND,
    fn: () => {
      startupYtdlpCheck = checkYtdlpVersionOnce();
      return startupYtdlpCheck;
    }
  });

  registerStartupTask({
    name: "home-announcement",
    label: "Home Announcement",
    priority: STARTUP_PRIORITY.BACKGROUND,
    silent: true,
    fn: async () => {
      const [appUpdateStatus, ytdlpStatus] = await Promise.all([
        startupAppUpdateCheck,
        startupYtdlpCheck
      ]);
      await resolveHomeAnnouncement(appUpdateStatus, ytdlpStatus);
    }
  });

  registerStartupTask({
    name: "auto-fill",
    label: "Auto Fill",
    priority: STARTUP_PRIORITY.IMPORTANT,
    fn: () => {
      const autoFillEnabled = document.getElementById("autoPaste")?.checked ?? false;
      if (!autoFillEnabled) return;
      readText().then(text => {
        const urlEl = window.urlInput;
        if (urlEl && !urlEl.value.trim() && text && text.trim()) {
          const trimmed = text.trim();
          if (!/^https?:\/\//i.test(trimmed)) return;
          if (isAutoPasteUrlAllowed(trimmed)) {
            urlEl.value = trimmed;
            urlEl.dispatchEvent(new Event("input", { bubbles: true }));
            fetchPastedUrl(urlEl);
          }
        }
      }).catch(err => console.warn("Auto-fill clipboard read failed:", err));
    }
  });

  // ── Auto paste: paste clipboard into any text field on focus ──
  document.addEventListener("focusin", (e) => {
    const autoFillEnabled = document.getElementById("autoPaste")?.checked ?? false;
    if (!autoFillEnabled) return;
    if (e.target.closest("#settingsOverlay, .settings-overlay, #advancedSettingsOverlay, .adv-overlay")) return;
    const target = e.target.closest?.(
      "input:not([type=checkbox]):not([type=radio]):not([type=range]):not([readonly]), textarea:not([readonly])"
    );
    if (!target) return;
    // Don't clobber a value the user already entered (e.g. a URL typed or
    // pasted earlier) — auto-paste only fills empty fields.
    if (target.value.trim()) return;
    readText().then(text => {
      if (text && text.trim()) {
        const trimmed = text.trim();
        const isAria2Url = target.id === "aria2Url";
        const isValidUrl = isAria2Url
          ? /^(https?|ftp):\/\//i.test(trimmed)
          : /^https?:\/\//i.test(trimmed) && isAutoPasteUrlAllowed(trimmed);
        if (isValidUrl) {
          target.value = trimmed;
          target.dispatchEvent(new Event("input", { bubbles: true }));
          fetchPastedUrl(target);
        }
      }
    }).catch(() => {});
  });

  runStartupTasks();

});