// ─────────────────────────────────────────────
// GLOBAL STATE
// ─────────────────────────────────────────────

import { checkUrl } from "./rules.js";

window.selectedFormatId = null;
window._outputDir = "";

export let currentVideoTitle = null;
export let currentVideoId = null;
export let lastFetchedFormats = null;

// Formats cached per URL so audio pairing stays correct even when a later
// fetch overwrites the global (tab switches, history re-download, retry,
// multi-URL batch). Look up by the download's own URL first.
export const fetchedFormatsByUrl = new Map();
export function rememberFormatsForUrl(url, formats) {
  if (url) fetchedFormatsByUrl.set(url, formats || null);
}

export function setCurrentVideoTitle(v) { currentVideoTitle = v; }
export function setCurrentVideoId(v) { currentVideoId = v; }
export function setLastFetchedFormats(v) { lastFetchedFormats = v; }

export let activeSource = "youtube";
export let lastFetchedSource = null;
export let batchUrls = [];
export let selectedBatchUrls = [];
export let batchFormat = "mp4";
export let batchMode = false;
export let batchImportStats = {};
export let isBulkModeActive = false;

export function setActiveSource(v) { activeSource = v; }
export function setLastFetchedSource(v) { lastFetchedSource = v; }
export function setBatchUrls(v) { batchUrls = v; }
export function setSelectedBatchUrls(v) { selectedBatchUrls = v; }
export function setBatchFormat(v) { batchFormat = v; }
export function setBatchMode(v) { batchMode = v; }
export function setBatchImportStats(v) { batchImportStats = v; }
export function setIsBulkModeActive(v) { isBulkModeActive = v; }

export let settings = null;

export function setSettings(v) { settings = v; }

// Per-video subtitle track selection (keys "lang|manual" / "lang|auto"),
// the Fetch page's "subtitles only" mode, and the URL those belong to —
// module state, not DOM, so page-switch HTML caching can restore them.
export let subtitleSelection = new Set();
export let subtitlesOnlyMode = false;
export let lastFetchedUrl = null;

export function setSubtitleSelection(v) { subtitleSelection = v; }
export function setSubtitlesOnlyMode(v) { subtitlesOnlyMode = v; }
export function setLastFetchedUrl(v) { lastFetchedUrl = v; }

export let ytdlpVersionCache = null;

export function setYtdlpVersionCache(v) { ytdlpVersionCache = v; }

export let urlInput = null;
export let pasteBtn = null;
export let fetchBtn = null;
export let downloadBtn = null;
export let dropZone = null;

export function setUrlInput(v) { urlInput = v; }
export function setPasteBtn(v) { pasteBtn = v; }
export function setFetchBtn(v) { fetchBtn = v; }
export function setDownloadBtn(v) { downloadBtn = v; }
export function setDropZone(v) { dropZone = v; }

export const MAX_CONCURRENT = 3;
export const SINGLE_VIDEO_MAX_RES = 4320;
export const BULK_VIDEO_MAX_RES = 1080;
export let running = 0;
export const queue = [];
export let queuePaused = false;
export const activeTasks = new Map();
export let activeQueueCount = 0;

export function setRunning(v) { running = v; }
export function setQueuePaused(v) { queuePaused = v; }
export function setActiveQueueCount(v) { activeQueueCount = v; }

export let networkAdaptersCache = [];

export function setNetworkAdaptersCache(v) { networkAdaptersCache = v; }

export const downloadRecords = new Map();

export let _historyCache = null;

export function setHistoryCache(v) { _historyCache = v; }

// YouTube has its own page; TikTok and Facebook are handled by Universal.
export function isYouTubeUrl(url) {
  const value = String(url || "").trim();
  if (!value) return false;

  try {
    const parsed = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    const host = parsed.hostname.toLowerCase();
    return ["http:", "https:"].includes(parsed.protocol) &&
      (host === "youtube.com" || host.endsWith(".youtube.com") ||
       host === "youtu.be" || host.endsWith(".youtu.be"));
  } catch {
    return false;
  }
}

const isDedicatedPlatformUrl = isYouTubeUrl;

const isGenericExcludedUrl = url =>
  isDedicatedPlatformUrl(url) ||
  url.includes("tiktok.com") ||
  url.includes("facebook.com") ||
  url.includes("fb.watch");

const isHttpUrl = url => /^https?:\/\//i.test(String(url || "").trim());

const isGenericUrlAllowed = url =>
  isHttpUrl(url) &&
  !isGenericExcludedUrl(url) &&
  !checkUrl(url).blocked;

const isOtherUrlAllowed = url =>
  isHttpUrl(url) &&
  !isDedicatedPlatformUrl(url) &&
  !checkUrl(url).blocked;

export const sourceConfig = {
  youtube: {
    generic: false,
    validate: isYouTubeUrl
  },
  generic: {
    generic: true,
    validate: isGenericUrlAllowed
  },
  other: {
    generic: false,
    validate: isOtherUrlAllowed
  }
};

export function setSelectedFormatId(v) {
  window.selectedFormatId = v;
}

export function getOutputDir() {
  return window._outputDir;
}

export function setOutputDir(v) {
  window._outputDir = v;
}

export function syncDynamicElementsFromWindow() {
  urlInput = window.urlInput;
  pasteBtn = window.pasteBtn;
  fetchBtn = window.fetchBtn;
  downloadBtn = window.downloadBtn;
  dropZone = window.dropZone;
}
