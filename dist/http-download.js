import { invoke } from "./vendor/core.js";
import { listen } from "./vendor/event.js";
import { getCurrentWindow } from "./vendor/window.js";
import { readText } from "./vendor/plugin-clipboard-manager/dist-js/index.js";
import { confirm, open } from "./vendor/plugin-dialog/dist-js/index.js";
import { initNumberSteppers, saveSettings } from "./settings-sidepanel.js";
import {
  addHistory, addPendingHistory, getPausedResumeHistory, updatePendingHistoryStatus
} from "./history.js";
import { showToast } from "./error-handling.js";

const $ = id => document.getElementById(id);
const jobs = new Map();
let progressUnlisten;
let outputUnlisten;
let nativeDropUnlisten;
let progressReady;
let outputReady;
let openLogJobId = null;
let openLogContent = null;
let closeOpenLog = null;
const MAX_LOG_LINES = 3000;
const HISTORY_SAVE_INTERVAL_MS = 3000;

function isHttpTorrentPageActive() {
  return document.getElementById("page-http-torrent")?.classList.contains("active");
}

function validInputUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:", "ftp:"].includes(url.protocol);
  } catch {
    return false;
  }
}

function validSource(value) {
  return validInputUrl(value) || /^magnet:\?/i.test(value);
}

function isTorrentSource(source) {
  if (/^magnet:\?/i.test(source)) return true;
  try {
    if (["http:", "https:", "ftp:"].includes(new URL(source).protocol)) return false;
  } catch {
    // Local torrent file paths are not URLs.
  }
  return /\.torrent$/i.test(source.split(/[\\/]/).pop() || "");
}

const INVALID_FILE_NAME = /[\\/:*?"<>|\u0000-\u001f]/;

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "Size unavailable";
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / (1024 ** unit)).toFixed(unit ? 2 : 0)} ${units[unit]}`;
}

function getSourceName(source) {
  let name;
  if (/^magnet:\?/i.test(source)) {
    try {
      name = new URLSearchParams(source.slice(source.indexOf("?") + 1)).get("dn") || "Torrent download";
    } catch {
      name = "Torrent download";
    }
  } else {
    try {
      const url = new URL(source);
      name = decodeURIComponent(url.pathname.split("/").pop() || "") || "Download";
    } catch {
      name = source.split(/[\\/]/).pop() || "Torrent download";
    }
  }
  return isTorrentSource(source) ? name.replace(/\.(torrent|magnet)$/i, "") || "Torrent download" : name;
}

function createJob(jobId, source, outputName = "") {
  const createCard = (isQueueCard = false) => {
    const card = document.createElement("article");
    card.className = "http-job";
    card.dataset.jobId = jobId;
    card.dataset.state = "starting";
    const heading = document.createElement("div");
    heading.className = "http-job-heading";
    const sourceLabel = document.createElement("span");
    sourceLabel.className = "http-job-source";
    sourceLabel.textContent = outputName || getSourceName(source);
    sourceLabel.title = sourceLabel.textContent;
    const status = document.createElement("span");
    status.className = "http-job-status";
    status.textContent = "Starting";
    heading.append(sourceLabel, status);
    const progress = document.createElement("div");
    progress.className = "http-job-progress is-indeterminate";
    const fill = document.createElement("span");
    progress.appendChild(fill);
    const progressMeta = document.createElement("div");
    progressMeta.className = "http-job-progress-meta";
    progressMeta.setAttribute("aria-live", "polite");
    const detail = document.createElement("div");
    detail.className = "http-job-detail";
    card.append(heading, progress, progressMeta, detail);
    let pauseButton;
    let resumeButton;
    let cancelButton;
    if (isQueueCard) {
      const controls = document.createElement("div");
      controls.className = "http-job-controls";
      pauseButton = document.createElement("button");
      pauseButton.type = "button";
      pauseButton.className = "item-ctrl-btn http-job-pause";
      pauseButton.textContent = "Pause";
      resumeButton = document.createElement("button");
      resumeButton.type = "button";
      resumeButton.className = "item-ctrl-btn http-job-resume";
      resumeButton.textContent = "Resume";
      cancelButton = document.createElement("button");
      cancelButton.type = "button";
      cancelButton.className = "item-ctrl-btn item-ctrl-btn-danger http-job-cancel";
      cancelButton.textContent = "Cancel";
      controls.append(pauseButton, resumeButton, cancelButton);
      card.appendChild(controls);
    }
    if (isQueueCard) {
      card.dataset.tooltip = "Double-click to view live aria2c output";
    }
    card.addEventListener("dblclick", event => {
      if (event.target.closest("button")) return;
      showAria2Log(jobId, card);
    });
    return { card, status, fill, progress, progressMeta, detail, pauseButton, resumeButton, cancelButton };
  };
  const tabCard = createCard();
  const queueCard = createCard(true);
  $("aria2Jobs").prepend(tabCard.card);
  $("aria2QueueJobs").prepend(queueCard.card);
  $("aria2QueueSection").hidden = false;
  const job = {
    cards: [tabCard, queueCard],
    source,
    totalBytes: 0,
    downloadedBytes: 0,
    percent: null,
    speed: "",
    eta: "",
    connections: null,
    seeders: null,
    uploadSpeed: "",
    logs: [],
    outputName,
    lastHistorySave: 0,
    partialFiles: [],
    status: "starting",
    cancelRequested: false
  };
  queueCard.pauseButton.addEventListener("click", async () => {
    try {
      await invoke("pause_aria2_download", { jobId });
      await saveAria2HistoryState(job, "paused", true);
      updateJob({ jobId, status: "paused" });
    } catch (error) {
      showFileInfo(`Could not pause this download: ${error?.message || String(error)}`, true);
    }
  });
  queueCard.resumeButton.addEventListener("click", () => {
    startDownload(job.source, job.outputName, job.resumeData);
  });
  queueCard.cancelButton.addEventListener("click", () => cancelAria2Job(job));
  jobs.set(jobId, job);
  window.dispatchEvent(new Event("aria2-queue-updated"));
  return job;
}

function updateJob(payload) {
  const job = jobs.get(payload.jobId);
  if (!job) return;
  if (job.cancelRequested && !["cancelling", "cancelled"].includes(payload.status)) return;
  if (job.status === "cancelled" && payload.status !== "cancelled") return;
  const states = {
    starting: "Starting",
    processing: "Downloading",
    paused: "Paused",
    completed: "Completed",
    error: "Failed",
    cancelling: "Cancelling",
    cancelled: "Cancelled"
  };
  const state = states[payload.status] || "Downloading";
  job.status = payload.status || "processing";
  const detail = payload.status === "error"
    ? payload.detail || "Download failed."
    : payload.result || "";
  if (Number.isFinite(payload.totalBytes) && payload.totalBytes > 0) {
    job.totalBytes = payload.totalBytes;
  }
  if (Number.isFinite(payload.downloadedBytes)) job.downloadedBytes = payload.downloadedBytes;
  if (Number.isFinite(payload.percent)) job.percent = payload.percent;
  if (typeof payload.speed === "string") job.speed = payload.speed;
  if (typeof payload.eta === "string") job.eta = payload.eta;
  if (Number.isFinite(payload.connections)) job.connections = payload.connections;
  if (Number.isFinite(payload.seeders)) job.seeders = payload.seeders;
  if (typeof payload.uploadSpeed === "string") job.uploadSpeed = payload.uploadSpeed;
  if (payload.status === "completed" && job.totalBytes > 0) {
    job.downloadedBytes = job.totalBytes;
  }
  for (const card of job.cards) {
    card.card.dataset.state = payload.status || "processing";
    card.status.textContent = state;
    if (card.pauseButton) card.pauseButton.hidden = payload.status !== "processing";
    if (card.resumeButton) card.resumeButton.hidden = payload.status !== "paused";
    if (card.cancelButton) {
      card.cancelButton.hidden = ["completed", "error", "cancelled"].includes(payload.status);
      card.cancelButton.disabled = payload.status === "cancelling";
      card.cancelButton.textContent = payload.status === "cancelling" ? "Cancelling..." : "Cancel";
    }
    const progressParts = [];
    if (job.speed) progressParts.push(`Download ${/\/s$/i.test(job.speed) ? job.speed : `${job.speed}/s`}`);
    if (job.percent !== null) progressParts.push(`${Math.round(job.percent)}%`);
    if (job.eta) progressParts.push(`ETA ${job.eta}`);
    if (job.connections !== null) progressParts.push(`Connections ${job.connections}`);
    if (job.seeders !== null) progressParts.push(`Seeders ${job.seeders}`);
    if (job.uploadSpeed) {
      progressParts.push(`Upload ${/\/s$/i.test(job.uploadSpeed) ? job.uploadSpeed : `${job.uploadSpeed}/s`}`);
    }
    if (payload.status === "completed") {
      progressParts.splice(0, progressParts.length, "100%");
    }
    card.progressMeta.textContent = progressParts.join(" · ");
    const sizeDetail = job.totalBytes > 0
      ? `${formatBytes(job.downloadedBytes)} / ${formatBytes(job.totalBytes)}`
      : "";
    card.detail.textContent = [sizeDetail, detail].filter(Boolean).join(" · ");
    if (job.percent !== null) {
      card.progress.classList.remove("is-indeterminate");
      card.fill.style.width = `${Math.max(0, Math.min(100, job.percent))}%`;
    } else if (payload.status === "completed") {
      card.progress.classList.remove("is-indeterminate");
      card.fill.style.width = "100%";
    } else if (payload.status === "error") {
      card.progress.classList.remove("is-indeterminate");
      card.fill.style.width = "0%";
    }
  }
  if (!job.cancelRequested && (payload.status === "processing" || payload.status === "paused")) {
    saveAria2HistoryState(job, payload.status === "paused" ? "paused" : "downloading",
      payload.status === "paused");
  }
  window.dispatchEvent(new Event("aria2-queue-updated"));
}

async function saveAria2HistoryState(job, status, force = false) {
  if (!job.resumeData) return;
  const now = Date.now();
  if (!force && now - job.lastHistorySave < HISTORY_SAVE_INTERVAL_MS) return;
  job.lastHistorySave = now;
  try {
    await updatePendingHistoryStatus(job.resumeData.request.jobId, status, {
      ...job.resumeData,
      files: job.partialFiles,
      progress: {
        percent: job.percent,
        downloadedBytes: job.downloadedBytes,
        totalBytes: job.totalBytes,
        speed: job.speed,
        eta: job.eta
      }
    });
  } catch (error) {
    console.error("Could not save aria2 resume information:", error);
  }
}

async function cancelAria2Job(job) {
  const deleteFiles = await confirm(
    "Choose what to do with the downloaded part files. The download will be cancelled either way.",
    {
      title: "Cancel aria2 download",
      kind: "warning",
      okLabel: "Delete partial files",
      cancelLabel: "Keep partial files"
    }
  );
  const button = job.cards.find(card => card.cancelButton)?.cancelButton;
  const previousStatus = job.status;
  job.cancelRequested = true;
  updateJob({ jobId: job.resumeData.request.jobId, status: "cancelling" });
  if (button) {
    button.disabled = true;
    button.textContent = "Cancelling...";
  }
  try {
    await invoke("cancel_aria2_download", {
      jobId: job.resumeData.request.jobId,
      deleteFiles,
      outputDir: job.resumeData.request.outputDir,
      outputName: job.resumeData.request.outputName || "",
      files: job.partialFiles
    });
  } catch (error) {
    const message = error?.message || String(error);
    if (message.includes("download stopped, but some partial files could not be removed")) {
      updateJob({ jobId: job.resumeData.request.jobId, status: "cancelled" });
      try {
        await updatePendingHistoryStatus(job.resumeData.request.jobId, "cancelled", job.resumeData);
      } catch (historyError) {
        console.error("Could not save the cancelled aria2 download to history:", historyError);
      }
      showToast(`Download cancelled, but partial files could not be deleted: ${message}`, "error");
    } else {
      job.cancelRequested = false;
      updateJob({ jobId: job.resumeData.request.jobId, status: previousStatus });
      showToast(`Could not cancel the aria2 download: ${message}`, "error");
    }
    return;
  }
  updateJob({ jobId: job.resumeData.request.jobId, status: "cancelled" });
  try {
    await updatePendingHistoryStatus(job.resumeData.request.jobId, "cancelled", job.resumeData);
  } catch (error) {
    console.error("Could not save the cancelled aria2 download to history:", error);
    showToast(`Download cancelled, but its history could not be updated: ${error}`, "error");
    return;
  }
  showToast(deleteFiles
    ? "Download cancelled; partial files deleted."
    : "Download cancelled; partial files kept.");
}

function renderAria2Log(job) {
  if (!openLogContent) return;
  openLogContent.textContent = job.logs.length
    ? job.logs.join("\n")
    : "Waiting for aria2c output...";
  openLogContent.scrollTop = openLogContent.scrollHeight;
}

function showAria2Log(jobId, card) {
  const job = jobs.get(jobId);
  if (!job) return;
  closeOpenLog?.();

  const overlay = document.createElement("div");
  overlay.id = "logModalOverlay";
  overlay.className = "log-modal-overlay";
  overlay.innerHTML = `
    <div class="log-modal">
      <div class="log-modal-header">
        <span class="log-modal-title">aria2c output</span>
        <span class="log-modal-url"></span>
        <button class="log-modal-copy" type="button">Copy</button>
        <button class="log-modal-close" type="button" aria-label="Close">&times;</button>
      </div>
      <pre class="log-modal-content"></pre>
    </div>
  `;
  const title = overlay.querySelector(".log-modal-url");
  title.textContent = card.querySelector(".http-job-source")?.textContent || job.source;
  const content = overlay.querySelector(".log-modal-content");
  const closeButton = overlay.querySelector(".log-modal-close");
  const copyButton = overlay.querySelector(".log-modal-copy");
  document.body.appendChild(overlay);
  openLogJobId = jobId;
  openLogContent = content;

  const close = () => {
    overlay.remove();
    document.removeEventListener("keydown", onKeyDown);
    if (openLogJobId === jobId) {
      openLogJobId = null;
      openLogContent = null;
      closeOpenLog = null;
    }
  };
  const onKeyDown = event => {
    if (event.key === "Escape") close();
  };
  closeButton.addEventListener("click", close);
  copyButton.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(content.textContent || "");
    } catch (error) {
      console.error("Could not copy aria2c output:", error);
    }
  });
  overlay.addEventListener("click", event => {
    if (event.target === overlay) close();
  });
  document.addEventListener("keydown", onKeyDown);
  closeOpenLog = close;
  renderAria2Log(job);
}

function appendAria2Output(payload) {
  const job = jobs.get(payload?.jobId);
  if (!job || typeof payload.line !== "string") return;
  const fileMatch = payload.line.trim().match(/^FILE:\s*(.*?)(?:\s+\(\d+more\))?$/);
  const filePath = fileMatch?.[1]?.trim().replace(/^"(.*)"$/, "$1");
  if (filePath && !job.partialFiles.includes(filePath)) {
    job.partialFiles.push(filePath);
    if (job.resumeData) {
      job.resumeData.files = job.partialFiles;
    }
  }
  job.logs.push(payload.line);
  if (job.logs.length > MAX_LOG_LINES) job.logs.splice(0, job.logs.length - MAX_LOG_LINES);
  if (openLogJobId === payload.jobId) renderAria2Log(job);
}

function showFileInfo(text, isError = false) {
  const output = $("aria2FileInfo");
  output.textContent = text;
  output.classList.toggle("is-error", isError);
}

async function pasteUrl() {
  try {
    const text = (await readText())?.trim();
    if (!text) return;
    if (!validSource(text)) {
      showFileInfo("Clipboard must contain an HTTP, HTTPS, FTP or magnet link.", true);
      return;
    }
    $("aria2Url").value = text;
    $("aria2Url").dispatchEvent(new Event("input", { bubbles: true }));
  } catch (error) {
    showFileInfo(`Unable to read clipboard: ${error}`, true);
  }
}

let fetchToken = 0;
let knownFileSize = null;

async function fetchFileInfo() {
  const url = $("aria2Url").value.trim();
  if (/^magnet:\?/i.test(url)) {
    const token = ++fetchToken;
    const fetchButton = $("aria2Fetch");
    fetchButton.disabled = true;
    knownFileSize = null;
    updateSegmentHint();
    showFileInfo("Fetching magnet metadata from the torrent network…");
    try {
      const metadata = await invoke("probe_aria2_magnet", {
        source: url,
        enableDht: $("aria2EnableDht").checked
      });
      if (token !== fetchToken) return;
      knownFileSize = Number.isFinite(metadata.size) ? metadata.size : null;
      updateSegmentHint();
      showFileInfo(`${metadata.name || "Torrent"} · ${formatBytes(metadata.size)}`);
    } catch (error) {
      if (token === fetchToken) {
        showFileInfo(`Could not fetch magnet metadata: ${error?.message || String(error)}`, true);
      }
    } finally {
      if (token === fetchToken) fetchButton.disabled = false;
    }
    return;
  }
  if (!validInputUrl(url)) {
    showFileInfo("Enter a valid HTTP, HTTPS, or FTP URL.", true);
    return;
  }
  const token = ++fetchToken;
  const fetchButton = $("aria2Fetch");
  fetchButton.disabled = true;
  showFileInfo("Checking server file information…");
  try {
    const metadata = await invoke("probe_aria2_url", { url });
    if (token !== fetchToken) return; // URL changed while the request was running
    knownFileSize = Number.isFinite(metadata.size) ? metadata.size : null;
    updateSegmentHint();
    const name = metadata.name || "File name unavailable";
    const size = metadata.size == null ? "Size unavailable" : formatBytes(metadata.size);
    showFileInfo(`${name} · ${size}`);
    const outputName = $("aria2OutputName");
    if (metadata.name && (!outputName.value.trim() || outputName.dataset.metadataAutofilled === "true")) {
      outputName.value = metadata.name;
      outputName.dataset.metadataAutofilled = "true";
    }
  } catch (error) {
    if (token === fetchToken) showFileInfo(`Could not fetch file information: ${error}`, true);
  } finally {
    if (token === fetchToken) fetchButton.disabled = false;
  }
}

// ─── aria2 preferences ──────────────────────────────────────
const PREF_DEFAULTS = {
  speed: 0, upload: 0, maxTries: 5, retryWait: 5,
  split: 8, minSplit: 20, mode: "count",
  allocation: "none", integrity: true, dht: true, disableIpv6: false
};
const PREF_UI_KEY = "vid-dl-aria2-ui";
const PREF_RESTORE = { speed: 1024, upload: 512, maxTries: 5, retryWait: 5, split: 8 };
const prefStash = {};
const prefLast = {};

function loadPrefUi() {
  try { return JSON.parse(localStorage.getItem(PREF_UI_KEY)) || {}; } catch { return {}; }
}

function savePrefUi() {
  try {
    localStorage.setItem(PREF_UI_KEY, JSON.stringify({
      master: $("aria2PrefsToggle").checked,
      mode: $("aria2SplitMode").value
    }));
  } catch { /* storage unavailable */ }
}

function setField(id, value) {
  const el = $(id);
  if (el.type === "checkbox") el.checked = Boolean(value);
  else el.value = String(value);
  if (el instanceof HTMLSelectElement) window.CustomDropdown?.refresh(el);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function setDependent(el, enabled) {
  el.classList.toggle("is-disabled", !enabled);
  el.inert = !enabled;
  el.setAttribute("aria-disabled", String(!enabled));
  el.querySelectorAll("input, select").forEach(control => { control.disabled = !enabled; });
}

function segmentEstimate() {
  if (!$("aria2SplitEnabled").checked) return 1;
  const mode = $("aria2SplitMode").value;
  const size = knownFileSize;
  const minBytes = (mode === "size" ? Math.max(1, numericValue("aria2MinSplitSize", 20)) : 1) * 1048576;
  const cap = mode === "size" ? 16 : Math.max(2, numericValue("aria2Split", 8));
  if (!size) return null;
  return Math.max(1, Math.min(cap, Math.floor(size / minBytes)));
}

function updateSegmentHint() {
  const hint = $("aria2SegmentHint");
  if (!hint) return;
  if (!$("aria2SplitEnabled").checked) {
    hint.textContent = "Downloads use a single connection.";
    return;
  }
  const mode = $("aria2SplitMode").value;
  const estimate = segmentEstimate();
  const base = mode === "size"
    ? `Each segment is at least ${numericValue("aria2MinSplitSize", 20)} MiB; up to 16 run in parallel.`
    : `Up to ${numericValue("aria2Split", 8)} segments run in parallel.`;
  hint.textContent = estimate ? `${base} This file: about ${estimate} segment${estimate === 1 ? "" : "s"}.` : base;
}

// Reads the values and brings every toggle, min/max limit and grayed-out
// state in line with them. Safe to call at any time.
function syncPrefs() {
  const master = $("aria2PrefsToggle").checked;
  $("aria2PrefsGroup").hidden = !master;

  const state = {
    aria2SpeedEnabled: numericValue("aria2SpeedLimit", 0) > 0,
    aria2UploadEnabled: numericValue("aria2UploadLimit", 0) > 0,
    aria2RetryEnabled: numericValue("aria2MaxTries", PREF_DEFAULTS.maxTries) > 1,
    aria2SplitEnabled: numericValue("aria2Split", PREF_DEFAULTS.split) > 1
  };
  for (const [id, on] of Object.entries(state)) {
    if (document.activeElement !== $(id)) $(id).checked = on;
  }

  $("aria2SpeedLimit").min = state.aria2SpeedEnabled ? "1" : "0";
  $("aria2UploadLimit").min = state.aria2UploadEnabled ? "1" : "0";
  $("aria2MaxTries").min = state.aria2RetryEnabled ? "2" : "1";
  $("aria2Split").min = state.aria2SplitEnabled ? "2" : "1";

  document.querySelectorAll("[data-depends]").forEach(body => {
    setDependent(body, $(body.dataset.depends).checked);
  });

  const splitOn = $("aria2SplitEnabled").checked;
  const mode = $("aria2SplitMode").value;
  document.querySelectorAll("[data-mode-field]").forEach(field => {
    setDependent(field, splitOn && field.dataset.modeField === mode);
  });
  updateSegmentHint();
}

function writePrefDefaults() {
  setField("aria2SpeedLimit", PREF_DEFAULTS.speed);
  setField("aria2UploadLimit", PREF_DEFAULTS.upload);
  setField("aria2MaxTries", PREF_DEFAULTS.maxTries);
  setField("aria2RetryWait", PREF_DEFAULTS.retryWait);
  setField("aria2Split", PREF_DEFAULTS.split);
  setField("aria2MinSplitSize", PREF_DEFAULTS.minSplit);
  setField("aria2SplitMode", PREF_DEFAULTS.mode);
  setField("aria2FileAllocation", PREF_DEFAULTS.allocation);
  setField("aria2CheckIntegrity", PREF_DEFAULTS.integrity);
  setField("aria2EnableDht", PREF_DEFAULTS.dht);
  setField("aria2DisableIpv6", PREF_DEFAULTS.disableIpv6);
}

function prefsAreDefault() {
  return numericValue("aria2SpeedLimit", 0) === PREF_DEFAULTS.speed
    && numericValue("aria2UploadLimit", 0) === PREF_DEFAULTS.upload
    && numericValue("aria2MaxTries", 5) === PREF_DEFAULTS.maxTries
    && numericValue("aria2RetryWait", 5) === PREF_DEFAULTS.retryWait
    && numericValue("aria2Split", 8) === PREF_DEFAULTS.split
    && numericValue("aria2MinSplitSize", 20) === PREF_DEFAULTS.minSplit
    && $("aria2FileAllocation").value === PREF_DEFAULTS.allocation
    && $("aria2CheckIntegrity").checked === PREF_DEFAULTS.integrity
    && $("aria2EnableDht").checked === PREF_DEFAULTS.dht
    && $("aria2DisableIpv6").checked === PREF_DEFAULTS.disableIpv6;
}

function stashPrefs() {
  for (const id of ["aria2SpeedLimit", "aria2UploadLimit", "aria2MaxTries", "aria2RetryWait", "aria2Split", "aria2MinSplitSize", "aria2SplitMode", "aria2FileAllocation"]) {
    prefStash[id] = $(id).value;
  }
  prefStash.aria2CheckIntegrity = $("aria2CheckIntegrity").checked;
  prefStash.aria2EnableDht = $("aria2EnableDht").checked;
  prefStash.aria2DisableIpv6 = $("aria2DisableIpv6").checked;
}

function onMasterToggle() {
  if ($("aria2PrefsToggle").checked) {
    for (const [id, value] of Object.entries(prefStash)) setField(id, value);
  } else {
    stashPrefs();
    writePrefDefaults();
  }
  syncPrefs();
  savePrefUi();
  settingsChanged();
}

// Turning a feature off stores its "off" value (0 / 1 attempt / 1 segment) so
// the saved settings stay consistent; turning it back on restores the last value.
function bindFeatureToggle(toggleId, fields) {
  $(toggleId).addEventListener("change", () => {
    const on = $(toggleId).checked;
    for (const { id, offValue, key } of fields) {
      if (on) {
        const remembered = Number(prefLast[id]);
        setField(id, remembered > 0 ? remembered : PREF_RESTORE[key]);
      } else {
        const current = numericValue(id, offValue);
        if (current > 0 && current !== offValue) prefLast[id] = current;
        setField(id, offValue);
      }
    }
    syncPrefs();
    settingsChanged();
  });
}

function initPrefs() {
  const ui = loadPrefUi();
  const splitMode = $("aria2SplitMode");
  splitMode.value = ui.mode === "size" ? "size" : "count";
  window.CustomDropdown?.refresh(splitMode);
  $("aria2PrefsToggle").checked = Boolean(ui.master) || !prefsAreDefault();
  $("aria2PrefsToggle").addEventListener("change", onMasterToggle);
  bindFeatureToggle("aria2SpeedEnabled", [{ id: "aria2SpeedLimit", offValue: 0, key: "speed" }]);
  bindFeatureToggle("aria2UploadEnabled", [{ id: "aria2UploadLimit", offValue: 0, key: "upload" }]);
  bindFeatureToggle("aria2RetryEnabled", [
    { id: "aria2MaxTries", offValue: 1, key: "maxTries" },
    { id: "aria2RetryWait", offValue: 0, key: "retryWait" }
  ]);
  bindFeatureToggle("aria2SplitEnabled", [{ id: "aria2Split", offValue: 1, key: "split" }]);
  $("aria2SplitMode").addEventListener("change", () => {
    syncPrefs();
    savePrefUi();
  });
  for (const id of ["aria2SpeedLimit", "aria2UploadLimit", "aria2MaxTries", "aria2RetryWait", "aria2Split", "aria2MinSplitSize"]) {
    $(id).addEventListener("input", updateSegmentHint);
    $(id).addEventListener("change", syncPrefs);
  }
  syncPrefs();
}

// What aria2 actually receives. Segment count and segment size are mutually
// exclusive, so the two can never contradict each other.
function segmentSettings() {
  if (!$("aria2SplitEnabled").checked) {
    return { split: 1, connections: 1, minSplitSizeMib: PREF_DEFAULTS.minSplit };
  }
  if ($("aria2SplitMode").value === "size") {
    return { split: 16, connections: 16, minSplitSizeMib: numericValue("aria2MinSplitSize", PREF_DEFAULTS.minSplit) };
  }
  const count = Math.min(16, Math.max(2, numericValue("aria2Split", PREF_DEFAULTS.split)));
  return { split: count, connections: count, minSplitSizeMib: 1 };
}

function numericValue(id, fallback) {
  const value = Number($(id).value);
  return Number.isFinite(value) ? value : fallback;
}

async function startDownload(source, outputName = "", savedResumeData = null) {
  const optionIds = [
    "aria2SpeedLimit",
    "aria2Split",
    "aria2MaxTries",
    "aria2RetryWait",
    "aria2MinSplitSize",
    "aria2UploadLimit"
  ];
  // Disabled (grayed-out) inputs are skipped by checkValidity, so only
  // options that are actually in use can block a download.
  const invalidOption = savedResumeData
    ? null
    : optionIds.map($).find(input => !input.disabled && !input.checkValidity());
  if (invalidOption) {
    invalidOption.reportValidity();
    return;
  }
  const isTorrent = isTorrentSource(source);
  if (outputName && (isTorrent || INVALID_FILE_NAME.test(outputName) || /^\.+$/.test(outputName))) {
    if (isTorrent) {
      outputName = "";
    } else {
      showFileInfo('File name cannot contain \\ / : * ? " < > | or control characters.', true);
      return;
    }
  }
  const segments = segmentSettings();
  const jobId = savedResumeData?.request?.jobId || crypto.randomUUID();
  const job = savedResumeData ? jobs.get(jobId) || createJob(jobId, source, outputName) : createJob(jobId, source, outputName);
  job.source = source;
  job.outputName = outputName;
  job.resumeData = savedResumeData;
  updateJob({ jobId, status: "starting" });
  const historyName = outputName || getSourceName(source);
  const request = savedResumeData?.request || {
    jobId,
    source,
    outputDir: $("aria2OutputDirectory").value,
    outputName,
    speedLimitKib: $("aria2SpeedEnabled").checked ? numericValue("aria2SpeedLimit", 0) : 0,
    connections: segments.connections,
    split: segments.split,
    maxTries: $("aria2RetryEnabled").checked ? numericValue("aria2MaxTries", 5) : 1,
    retryWait: $("aria2RetryEnabled").checked ? numericValue("aria2RetryWait", 5) : 0,
    minSplitSizeMib: segments.minSplitSizeMib,
    uploadLimitKib: $("aria2UploadEnabled").checked ? numericValue("aria2UploadLimit", 0) : 0,
    fileAllocation: $("aria2FileAllocation").value,
    checkIntegrity: $("aria2CheckIntegrity").checked,
    enableDht: $("aria2EnableDht").checked,
    disableIpv6: $("aria2DisableIpv6").checked
  };
  request.jobId = jobId;
  job.partialFiles = Array.isArray(savedResumeData?.files) ? [...savedResumeData.files] : [];
  job.resumeData = {
    engine: "aria2",
    request,
    files: job.partialFiles,
    progress: savedResumeData?.progress || null
  };
  await addPendingHistory({
    url: source,
    download_id: jobId,
    file_name: historyName,
    title: historyName,
    platform: "HTTP/Torrent · aria2c",
    resume_data: job.resumeData
  }).catch(error => console.error("Could not save the aria2c download start to history:", error));
  try {
    await Promise.all([
      initProgressListener().catch(() => {}),
      initOutputListener().catch(() => {})
    ]);
    const result = await invoke("run_aria2_download", request);
    if (result === "cancelled") {
      updateJob({ jobId, status: "cancelled" });
      await updatePendingHistoryStatus(jobId, "cancelled", job.resumeData);
      return;
    }
    if (result === "paused") {
      updateJob({ jobId, status: "paused" });
      await saveAria2HistoryState(job, "paused", true);
      return;
    }
    updateJob({ jobId, status: "completed", percent: 100, result });
    const resultPath = typeof result === "string" ? result : "";
    const resultFileName = resultPath.split(/[\\/]/).pop() || historyName;
    try {
      await addHistory({
        url: source,
        download_id: jobId,
        file_path: resultPath,
        file_name: resultFileName,
        title: historyName,
        platform: "HTTP/Torrent · aria2c",
        format: "",
        quality: "",
        filesize: jobs.get(jobId)?.totalBytes || 0
      });
    } catch (error) {
      console.error("aria2c download completed, but local history could not be updated:", error);
      showFileInfo(`Download completed, but could not save it to history: ${error}`, true);
    }
  } catch (error) {
    updateJob({ jobId, status: "error", detail: String(error) });
    await updatePendingHistoryStatus(jobId, "failed").catch(historyError =>
      console.error("Could not save the failed aria2c download to history:", historyError)
    );
  }
}

export async function restorePausedAria2Downloads() {
  const entries = await getPausedResumeHistory();
  for (const entry of entries) {
    const resumeData = entry.resume_data;
    if (resumeData.engine !== "aria2" || !resumeData.request) continue;
    const job = createJob(entry.download_id, entry.url, entry.file_name);
    job.resumeData = resumeData;
    job.partialFiles = Array.isArray(resumeData.files) ? [...resumeData.files] : [];
    job.source = entry.url;
    job.outputName = resumeData.request.outputName || "";
    updateJob({
      jobId: entry.download_id,
      status: "paused",
      percent: Number(resumeData.progress?.percent),
      downloadedBytes: Number(resumeData.progress?.downloadedBytes),
      totalBytes: Number(resumeData.progress?.totalBytes)
    });
  }
}

function settingsChanged() {
  saveSettings();
}

function pointInDropzone(position) {
  const zone = $("aria2Dropzone");
  if (!position || typeof position.x !== "number" || typeof position.y !== "number") return true;
  const rect = zone.getBoundingClientRect();
  const scale = window.devicePixelRatio || 1;
  const x = position.x / scale;
  const y = position.y / scale;
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

function pulseDropzone() {
  const zone = $("aria2Dropzone");
  zone.classList.remove("zone-hype");
  void zone.offsetWidth;
  zone.classList.add("zone-hype");
}

function clearDropzoneFeedback() {
  const zone = $("aria2Dropzone");
  zone.classList.remove("zone-hype", "drag-over");
}

async function startDroppedPaths(paths) {
  for (const path of paths) {
    const extension = path.split(/[\\/]/).pop().split(".").pop().toLowerCase();
    if (extension === "torrent") {
      startDownload(path);
    } else if (extension === "magnet") {
      try {
        const content = await invoke("read_text_file", { path });
        const magnet = content.split(/\r?\n/).map(line => line.trim()).find(line => line.startsWith("magnet:?"));
        if (!magnet) {
          showFileInfo(`No magnet link found in ${path.split(/[\\/]/).pop()}.`, true);
        } else {
          startDownload(magnet);
        }
      } catch (error) {
        showFileInfo(`Unable to read magnet file: ${error}`, true);
      }
    } else {
      showFileInfo("Only .torrent files and .magnet link files can be dropped here.", true);
    }
  }
}

function initProgressListener() {
  if (!progressReady) {
    progressReady = listen("aria2-progress", event => updateJob(event.payload || {}))
      .then(unlisten => { progressUnlisten = unlisten; })
      .catch(error => {
        showFileInfo(`Unable to listen for aria2 progress: ${error}`, true);
        throw error;
      });
  }
  return progressReady;
}

function initOutputListener() {
  if (!outputReady) {
    outputReady = listen("aria2-output", event => appendAria2Output(event.payload || {}))
      .then(unlisten => { outputUnlisten = unlisten; })
      .catch(error => {
        showFileInfo(`Unable to listen for aria2 output: ${error}`, true);
        throw error;
      });
  }
  return outputReady;
}

function initNativeDropListener() {
  if (nativeDropUnlisten) return;
  getCurrentWindow().onDragDropEvent(event => {
    const payload = event.payload;
    if (!isHttpTorrentPageActive()) return;
    const zone = $("aria2Dropzone");
    if (payload.type === "enter" || payload.type === "over") {
      zone.classList.toggle("drag-over", pointInDropzone(payload.position));
    } else if (payload.type === "leave") {
      zone.classList.remove("drag-over");
    } else if (payload.type === "drop") {
      zone.classList.remove("drag-over");
      if (pointInDropzone(payload.position)) {
        pulseDropzone();
        startDroppedPaths(payload.paths).catch(error => showFileInfo(String(error), true));
      }
    }
  }).then(unlisten => { nativeDropUnlisten = unlisten; })
    .catch(error => showFileInfo(`Unable to enable torrent file drop: ${error}`, true));
}

export function initHttpTorrent() {
  initNumberSteppers();
  initProgressListener().catch(() => {});
  initOutputListener().catch(() => {});
  initNativeDropListener();
  invoke("get_default_download_dir").then(defaultDir => {
    if (!$("aria2OutputDirectory").value) $("aria2OutputDirectory").value = defaultDir;
  }).catch(error => showFileInfo(`Unable to load the default download folder: ${error}`, true));

  $("aria2Paste").addEventListener("click", pasteUrl);
  $("aria2Fetch").addEventListener("click", fetchFileInfo);
  $("aria2Url").addEventListener("input", () => {
    fetchToken++;
    knownFileSize = null;
    $("aria2Fetch").disabled = false;
    updateSegmentHint();
    showFileInfo("");
    const outputName = $("aria2OutputName");
    if (outputName.dataset.metadataAutofilled === "true") {
      outputName.value = "";
      outputName.dataset.metadataAutofilled = "";
    }
  });
  $("aria2OutputName").addEventListener("input", event => {
    event.currentTarget.dataset.metadataAutofilled = "";
  });
  $("aria2Url").addEventListener("keydown", event => {
    if (event.key === "Enter") fetchFileInfo();
  });
  $("aria2Start").addEventListener("click", () => {
    const url = $("aria2Url").value.trim();
    if (!validSource(url)) {
      showFileInfo("Enter a valid HTTP, HTTPS, FTP or magnet link, or drop a .torrent file.", true);
      return;
    }
    startDownload(url, $("aria2OutputName").value.trim());
  });
  $("aria2ChooseDirectory").addEventListener("click", async () => {
    try {
      const selected = await open({ directory: true, multiple: false });
      if (typeof selected === "string" && selected) {
        $("aria2OutputDirectory").value = selected;
        settingsChanged();
      }
    } catch (error) {
      showFileInfo(`Unable to choose download folder: ${error}`, true);
    }
  });
  const dropzone = $("aria2Dropzone");
  dropzone.setAttribute("role", "button");
  dropzone.tabIndex = 0;
  dropzone.addEventListener("keydown", event => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      dropzone.click();
    }
  });
  dropzone.addEventListener("animationend", event => {
    if (event.animationName === "dropZoneHype") dropzone.classList.remove("zone-hype");
  });
  const page = $("page-http-torrent");
  new MutationObserver(() => {
    if (!isHttpTorrentPageActive()) clearDropzoneFeedback();
    else syncPrefs(); // saved settings may have loaded after startup
  }).observe(page, { attributes: true, attributeFilter: ["class"] });
  dropzone.addEventListener("click", async () => {
    pulseDropzone();
    try {
      const selected = await open({
        multiple: false,
        directory: false,
        filters: [{
          name: "Torrent and magnet files",
          extensions: ["torrent", "magnet"]
        }]
      });
      if (typeof selected === "string" && selected) {
        await startDroppedPaths([selected]);
      }
    } catch (error) {
      showFileInfo(`Unable to open torrent file: ${error}`, true);
    }
  });
  dropzone.addEventListener("dragover", event => {
    event.preventDefault();
    dropzone.classList.add("drag-over");
  });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("drag-over"));
  dropzone.addEventListener("drop", event => {
    event.preventDefault();
    dropzone.classList.remove("drag-over");
    const droppedText = (event.dataTransfer.getData("text/uri-list")
      || event.dataTransfer.getData("text/plain")).trim();
    const magnet = droppedText.split(/\r?\n/).map(line => line.trim()).find(line => line.startsWith("magnet:?"));
    if (magnet) {
      pulseDropzone();
      startDownload(magnet);
    } else if (event.dataTransfer.files.length) {
      pulseDropzone();
      return;
    } else {
      showFileInfo("Drop a magnet link or a .torrent/.magnet file.", true);
    }
  });
  for (const id of [
    "aria2SpeedLimit",
    "aria2Split",
    "aria2MaxTries",
    "aria2RetryWait",
    "aria2MinSplitSize",
    "aria2UploadLimit",
    "aria2FileAllocation",
    "aria2CheckIntegrity",
    "aria2EnableDht",
    "aria2DisableIpv6"
  ]) {
    $(id).addEventListener("change", settingsChanged);
  }

  initPrefs();

  const autoPasteEnabled = document.getElementById("autoPaste")?.checked ?? false;
  if (autoPasteEnabled && !$("aria2Url").value.trim()) {
    pasteUrl();
  }
}

export function startAria2Download(source, outputName = "") {
  return startDownload(source, outputName);
}

export async function inspectMagnetInAria2(source) {
  if (!/^magnet:\?/i.test(source)) {
    throw new Error("The link is not a valid magnet URI.");
  }
  const input = $("aria2Url");
  if (!input) throw new Error("The aria2 URL field is not ready.");
  input.value = source;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await fetchFileInfo();
}
