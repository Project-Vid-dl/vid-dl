import { invoke } from "./vendor/core.js";
import {
  activeSource,
  sourceConfig,
  batchUrls, setBatchUrls,
  selectedBatchUrls, setSelectedBatchUrls,
  batchFormat, setBatchFormat,
  batchMode, setBatchMode,
  batchImportStats, setBatchImportStats,
  isBulkModeActive, setIsBulkModeActive,
  BULK_VIDEO_MAX_RES,
  currentVideoTitle, setCurrentVideoTitle,
  activeQueueCount, setActiveQueueCount,
  dropZone
} from "./state.js";
import { queueCount } from "./root.js";
import { escHtml, formatBatchBytes, getFormatBytes, mapWithConcurrency, yieldToMain, moveLiquidPill } from "./utils.js";

import {
  fetchFormats,
  getFetchCancellationEpoch,
  isFetchCancellationEpochCurrent,
  isFetchCancelledError
} from "./fetch-formats.js";
import { enqueue, startDownload } from "./download-queue.js";

// ─────────────────────────────────────────────
// DETECT PLATFORM
// ─────────────────────────────────────────────

export function detectPlatform(url) {
  if (url.includes("youtube.com") || url.includes("youtu.be")) {
    return "youtube";
  }
  if (url.includes("tiktok.com")) {
    return "other";
  }
  if (url.includes("facebook.com") || url.includes("fb.watch")) {
    return "other";
  }
  return null;
}

// ─────────────────────────────────────────────
// DROPPED FILE / URL FILE HANDLING
// ─────────────────────────────────────────────

export async function readDroppedFile(file) {
  const text = await file.text();
  const lines = text.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  return lines;
}

export function extractUrlsFromText(text) {
  const regex = /https?:\/\/[^\s<>"'`]+/gi;
  const matches = text.match(regex) || [];
  const cleaned = matches
    .map(url => url.replace(/[),.;]+$/g, ""))
    .filter(Boolean);
  return cleaned;
}

export async function handleUrlFile(event) {
  const file = event.target.files?.[0];
  if (!file) return;

  const allowed = [".txt", ".csv", ".xml", ".md"];
  const ext = "." + file.name.split(".").pop().toLowerCase();

  event.target.value = "";

  if (!allowed.includes(ext)) {
    alert("Supported files:\n\nTXT\nCSV\nXML\nMD");
    return;
  }

  const text = await file.text();
  if (!text.trim()) {
    alert("The selected file is empty.");
    return;
  }

  const urls = extractUrlsFromText(text);

  if (!urls.length) {
    alert("No URLs were found in that file.");
    return;
  }

  const rawLineCount = text.split(/\r?\n/).filter(l => l.trim() !== "").length;

  processBatchUrls(urls, { fileName: file.name, rawLineCount });
}

// ─────────────────────────────────────────────
// PROCESS BATCH URLS
// ─────────────────────────────────────────────

export function processBatchUrls(urls, importStats = {}) {
  const rawLineCount = importStats.rawLineCount;

  const config = sourceConfig[activeSource];

  const parsedUrls = [];
  let parseInvalidCount = 0;

  for (const raw of urls) {
    const url = (raw || "").trim();
    if (!url) continue;

    try {
      const u = new URL(url);
      if (u.protocol !== "http:" && u.protocol !== "https:") {
        parseInvalidCount++;
        continue;
      }
      parsedUrls.push(url);
    } catch {
      parseInvalidCount++;
      continue;
    }
  }

  const parsedCount = parsedUrls.length;

  const seen = new Set();
  const validUnique = [];
  let duplicateCount = 0;
  let unsupportedCount = 0;

  for (const url of parsedUrls) {
    if (!config.validate(url)) {
      unsupportedCount++;
      continue;
    }

    if (seen.has(url)) {
      duplicateCount++;
      continue;
    }

    seen.add(url);
    validUnique.push(url);
  }

  const validCount = validUnique.length;
  const invalidCount = parseInvalidCount + unsupportedCount;

  if (!validUnique.length) {
    alert(
      "No valid URLs were found.\n\n" +
      `Parsed: ${parsedCount}\nInvalid: ${invalidCount}\nDuplicates: ${duplicateCount}`
    );
    return;
  }

  if (validUnique.length < parsedUrls.length) {
    alert("Only URLs matching this platform were imported.");
  }

  setBatchImportStats({
    rawLineCount: rawLineCount,
    parsedCount,
    validCount,
    importedCount: validCount,
    duplicateCount,
    invalidCount,
    filteredOut: parsedCount - validCount - duplicateCount,
    ...importStats
  });

  setBatchUrls([...validUnique]);
  setSelectedBatchUrls([...validUnique]);
  setBatchMode(true);
  batchHome = activeSource;
  showBatchImportUI();
}

// ─────────────────────────────────────────────
// RESTORE BATCH INPUT UI
// ─────────────────────────────────────────────

export function restoreBatchInputUI(panel) {
  setBatchMode(false);
  setBatchUrls([]);
  setSelectedBatchUrls([]);
  panel?.remove();
  activeBatchPanel = null;
  batchHome = null;
  setIsBulkModeActive(false);

  const inputWrap = document.querySelector(".input-wrap");
  const controlsRow = document.querySelector(".controls-row");
  const dropEl = document.getElementById("dropZone");
  if (inputWrap) inputWrap.style.display = "";
  if (controlsRow) controlsRow.style.display = "";
  if (dropEl) {
    dropEl.style.display = "";
    dropEl.classList.remove("zone-hype");
  }

  const fBtn = document.getElementById("fetchBtn");
  if (fBtn) fBtn.style.display = "";
}

// ─────────────────────────────────────────────
// BATCH QUALITY OPTIONS
// ─────────────────────────────────────────────

const VIDEO_QUALITIES = [
  { label: "8K",    height: 4320 },
  { label: "4K",    height: 2160 },
  { label: "2K",    height: 1440 },
  { label: "1080p", height: 1080 },
  { label: "720p",  height: 720 },
  { label: "480p",  height: 480 },
  { label: "360p",  height: 360 }
];

const AUDIO_QUALITIES = [
  { label: "Max",     code: "0",   mode: "max" },
  { label: "192Kbps", code: "192", mode: "cap" },
  { label: "128Kbps", code: "128", mode: "cap" },
  { label: "Min",     code: "32",  mode: "min" }
];

let batchQuality = { video: "1080p", audio: "192Kbps" };

function currentVideoQuality() {
  return VIDEO_QUALITIES.find(q => q.label === batchQuality.video)
    || VIDEO_QUALITIES.find(q => q.height === BULK_VIDEO_MAX_RES)
    || VIDEO_QUALITIES[3];
}

function currentAudioQuality() {
  return AUDIO_QUALITIES.find(q => q.label === batchQuality.audio) || AUDIO_QUALITIES[1];
}

function selectVideoFormat(formats) {
  const target = currentVideoQuality().height;
  const list = (formats || [])
    .filter(f => f.vcodec !== "none" && Number(f.height || 0) > 0)
    .sort((a, b) => Number(b.height) - Number(a.height));
  if (!list.length) return null;
  return list.find(f => Number(f.height || 0) <= target) || list[list.length - 1];
}

function selectAudioFormat(formats) {
  const q = currentAudioQuality();
  const list = (formats || [])
    .filter(f => f.vcodec === "none" && f.acodec !== "none" && Number(f.abr || 0) > 0)
    .sort((a, b) => Number(b.abr) - Number(a.abr));
  if (!list.length) return null;
  if (q.mode === "min") return list[list.length - 1];
  if (q.mode === "max") return list[0];
  return list.find(f => Number(f.abr || 0) <= Number(q.code)) || list[list.length - 1];
}

// Thin wrapper over the universal liquid pill (utils.js) — horizontal axis
// for the batch Format / Quality segments.
function moveSegIndicator(seg, btn, animate = true) {
  moveLiquidPill(seg?.querySelector(".batch-seg-ind"), btn, { axis: "x", animate });
}

function renderQualityRow(animate) {
  const seg = document.getElementById("batchQualitySeg");
  if (!seg) return;

  seg.querySelectorAll(".batch-fmt-btn").forEach(b => b.remove());

  const list = batchFormat === "mp3" ? AUDIO_QUALITIES : VIDEO_QUALITIES;
  const current = batchFormat === "mp3" ? batchQuality.audio : batchQuality.video;

  list.forEach(q => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "batch-fmt-btn" + (q.label === current ? " active" : "");
    b.dataset.value = q.label;
    b.textContent = q.label;
    b.onclick = () => selectQuality(q.label);
    seg.appendChild(b);
  });

  if (animate) {
    seg.classList.remove("q-swap");
    void seg.offsetWidth;
    seg.classList.add("q-swap");
  }

  moveSegIndicator(seg, seg.querySelector(".batch-fmt-btn.active"), animate);
}

function selectQuality(label) {
  if (batchFormat === "mp3") batchQuality.audio = label;
  else batchQuality.video = label;

  const seg = document.getElementById("batchQualitySeg");
  seg?.querySelectorAll(".batch-fmt-btn").forEach(b => {
    b.classList.toggle("active", b.dataset.value === label);
  });
  moveSegIndicator(seg, seg?.querySelector(".batch-fmt-btn.active"), true);
}

function switchBatchFormat(fmt) {
  if (fmt === batchFormat) return;
  setBatchFormat(fmt);

  document.getElementById("batchFmtMp4")?.classList.toggle("active", fmt === "mp4");
  document.getElementById("batchFmtMp3")?.classList.toggle("active", fmt === "mp3");

  const fmtSeg = document.getElementById("batchFmtSeg");
  moveSegIndicator(fmtSeg, fmtSeg?.querySelector(".batch-fmt-btn.active"), true);
  renderQualityRow(true);
}

// ─────────────────────────────────────────────
// BATCH CHOICE
// ─────────────────────────────────────────────

function getBatchChoice(item) {
  const formats = item.formats || [];

  if (batchFormat === "mp3") {
    const best = selectAudioFormat(formats);
    const abr = best ? Math.round(Number(best.abr || 0)) : 192;
    const sizeBytes = getFormatBytes(best);

    return {
      quality: `${abr || 192} kbps MP3`,
      sizeBytes,
      sizeLabel: formatBatchBytes(sizeBytes)
    };
  }

  const bestVideo = selectVideoFormat(formats);
  const bestAudio = formats
    .filter(f => f.vcodec === "none" && f.acodec !== "none")
    .sort((a, b) => Number(b.abr || 0) - Number(a.abr || 0))[0];
  const videoBytes = getFormatBytes(bestVideo);
  const audioBytes = getFormatBytes(bestAudio);
  const sizeBytes = videoBytes || audioBytes ? videoBytes + audioBytes : 0;
  const height = bestVideo ? Number(bestVideo.height || 0) : 1080;

  return {
    quality: `${height || 1080}p MP4`,
    sizeBytes,
    sizeLabel: formatBatchBytes(sizeBytes)
  };
}

// ─────────────────────────────────────────────
// ACTIVE BATCH PANEL (pinned to its home page)
// ─────────────────────────────────────────────

let activeBatchPanel = null;
// Page the current batch was opened on — panels only ever mount there and
// stay off every other page (alive off-DOM) until Abort / Clear.
let batchHome = null;

export function getActiveBatchPanel() {
  return activeBatchPanel;
}

// Append a batch panel only while its home page is the active one; when
// another page is showing, leave it detached — switchPage() reattaches it
// the moment the home page comes back.
function mountBatchPanel(panel) {
  panel.dataset.home = batchHome || activeSource;
  if (panel.dataset.home !== activeSource) return;
  const downloadBox = document.querySelector(".download-box");
  if (downloadBox) {
    downloadBox.appendChild(panel);
  } else {
    // fetchBtn lives inside .input-wrap now — anchor near .controls-row (or
    // after the pill) so the panel never lands inside the input bar.
    const controlsRow = document.querySelector(".controls-row");
    if (controlsRow?.parentElement) {
      controlsRow.parentElement.insertBefore(panel, controlsRow);
    } else {
      document.getElementById("fetchBtn")
        ?.closest(".input-wrap")
        ?.insertAdjacentElement("afterend", panel);
    }
  }
  const fetchBtnEl = document.getElementById("fetchBtn");
  if (fetchBtnEl) fetchBtnEl.style.display = "none";
}

// ─────────────────────────────────────────────
// BATCH IMPORT UI
// ─────────────────────────────────────────────

const DRAG_GRIP_SVG = `<svg width="11" height="15" viewBox="0 0 10 16" fill="currentColor" aria-hidden="true"><circle cx="3" cy="3" r="1.4"/><circle cx="7" cy="3" r="1.4"/><circle cx="3" cy="8" r="1.4"/><circle cx="7" cy="8" r="1.4"/><circle cx="3" cy="13" r="1.4"/><circle cx="7" cy="13" r="1.4"/></svg>`;

function batchUrlCardHtml(url, i) {
  return `
    <div class="batch-url-card" data-index="${i}">
      <span class="batch-drag-handle" draggable="true" aria-label="Drag to reorder">${DRAG_GRIP_SVG}</span>
      <label class="batch-url-select">
        <input type="checkbox" checked data-index="${i}" class="batch-check">
      </label>
      <span class="batch-url-index">${i + 1}</span>
      <span class="batch-url-text">${escHtml(url)}</span>
      <button type="button" class="batch-remove-btn" data-index="${i}" aria-label="Remove URL">✕</button>
    </div>
  `;
}

function showBatchImportUI(options = {}) {
  const keepQuality = options.keepQuality === true;
  setIsBulkModeActive(true);

  const inputWrap = document.querySelector(".input-wrap");
  const controlsRow = document.querySelector(".controls-row");
  if (inputWrap) inputWrap.style.display = "none";
  if (controlsRow) controlsRow.style.display = "none";

  // Hide the drop zone once a file is imported. restoreBatchInputUI() re-shows
  // it when the user cancels / clears & resets (e.g. after the download).
  const dropZoneEl = document.getElementById("dropZone");
  if (dropZoneEl) dropZoneEl.style.display = "none";

  document.getElementById("batchImportPanel")?.remove();
  document.getElementById("batchResultsPanel")?.remove();
  document.getElementById("batchContainer")?.remove();

  const stats = batchImportStats || {};
  const panel = document.createElement("div");
  panel.id = "batchImportPanel";
  panel.className = "batch-panel";

  panel.innerHTML = `
    <div class="batch-panel-head">
      <div>
        <div class="batch-panel-title">Imported URLs</div>
        <div class="batch-panel-subtitle">Review, remove unwanted links, then fetch metadata.</div>
      </div>
      <div class="batch-status-pill">${batchUrls.length} ready</div>
    </div>
    <div class="batch-toolbar">
      <button type="button" class="batch-tool-btn" id="batchSelectAllBtn">Select all</button>
      <button type="button" class="batch-tool-btn" id="batchDeselectAllBtn">Deselect all</button>
      <span class="batch-toolbar-divider"></span>
      <span class="batch-toolbar-stat">Parsed <strong>${stats.parsedCount ?? stats.rawLineCount ?? batchUrls.length}</strong></span>
      <span class="batch-toolbar-stat">Valid <strong>${stats.validCount ?? batchUrls.length}</strong></span>
      <span class="batch-toolbar-stat">Duplicates <strong>${stats.duplicateCount ?? 0}</strong></span>
      <span class="batch-toolbar-stat">Invalid <strong>${stats.invalidCount ?? 0}</strong></span>
    </div>
    <div class="batch-summary batch-import-summary">
      <div class="batch-summary-card">
        <span>Total URLs</span>
        <strong>${batchUrls.length}</strong>
      </div>
      <div class="batch-summary-card">
        <span>Selected</span>
        <strong id="batchSelectedCount">${batchUrls.length}</strong>
      </div>
    </div>
    <div class="batch-list" id="batchImportList">
      ${batchUrls.map((url, i) => batchUrlCardHtml(url, i)).join("")}
    </div>
    <div class="batch-format-selector">
      <span>Format:</span>
      <div class="batch-seg" id="batchFmtSeg">
        <span class="liquid-pill batch-seg-ind" id="batchFmtInd"></span>
        <button id="batchFmtMp4" class="batch-fmt-btn active">MP4</button>
        <button id="batchFmtMp3" class="batch-fmt-btn">MP3</button>
      </div>
    </div>
    <div class="batch-quality-selector">
      <span>Quality:<b class="batch-q-info tt-right" data-tooltip="If the selected quality isn't available, the closest lower quality is used automatically.">!</b></span>
      <div class="batch-seg" id="batchQualitySeg">
        <span class="liquid-pill batch-seg-ind" id="batchQualityInd"></span>
      </div>
    </div>
    <div class="batch-actions">
      <button id="batchFetchBtn" class="batch-primary-btn">Fetch Selected</button>
      <button id="batchCancelBtn" class="batch-cancel-btn">Cancel</button>
    </div>
  `;

  mountBatchPanel(panel);

  setSelectedBatchUrls([...batchUrls]);
  activeBatchPanel = panel;

  function refreshBatchSelection() {
    const selected = batchUrls.filter((_, idx) => {
      const box = panel.querySelector(`.batch-check[data-index="${idx}"]`);
      return box?.checked;
    });
    setSelectedBatchUrls(selected);
    const countEl = document.getElementById("batchSelectedCount");
    if (countEl) countEl.textContent = selected.length;
  }

  function removeBatchUrl(index) {
    const finish = () => {
      const updated = [...batchUrls];
      updated.splice(index, 1);
      setBatchUrls(updated);
      if (!updated.length) {
        restoreBatchInputUI(panel);
        return;
      }
      showBatchImportUI({ keepQuality: true });
    };

    // Exit layout animation — same pattern as anime.js createLayout()
    // leaveTo (https://animejs.com/documentation/layout/usage/exit-layout-animation),
    // reimplemented with WAAPI so no library is bundled: the card fades/slides
    // out while its slot collapses, remaining rows slide up via the live flex
    // reflow, then the state update + re-render swap in a layout that already
    // matches what the user sees.
    const card = panel.querySelector(`.batch-url-card[data-index="${index}"]`);
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    if (!card || !card.animate || reduceMotion) {
      finish();
      return;
    }

    // One exit at a time — a mid-flight re-render would leave other
    // animations holding stale indexes.
    if (card.parentElement?.querySelector(".batch-url-card[data-exiting]")) return;
    card.dataset.exiting = "1";

    // Flex `gap` isn't animatable and a 0-height flex item still reserves
    // one gap; switch to per-card margins for the collapse so the slot's
    // spacing animates away with it (reset by the post-animation re-render).
    const listEl = card.parentElement;
    const gapPx = parseFloat(getComputedStyle(listEl).rowGap) || 8;
    const cards = Array.from(listEl.children).filter(el => el.classList.contains("batch-url-card"));
    listEl.style.gap = "0px";
    cards.forEach((el, i) => {
      el.style.marginBottom = i < cards.length - 1 ? `${gapPx}px` : "0px";
    });

    const cs = getComputedStyle(card);
    const anim = card.animate([
      {
        height: `${card.offsetHeight}px`,
        marginBottom: card.style.marginBottom || "0px",
        paddingTop: cs.paddingTop,
        paddingBottom: cs.paddingBottom,
        borderWidth: cs.borderTopWidth,
        opacity: 1,
        transform: "translateX(0) scale(1)"
      },
      {
        height: "0px",
        marginBottom: "0px",
        paddingTop: "0px",
        paddingBottom: "0px",
        borderWidth: "0px",
        opacity: 0,
        transform: "translateX(20px) scale(0.97)"
      }
    ], {
      duration: 280,
      easing: "cubic-bezier(0.2, 0.8, 0.3, 1)",
      fill: "forwards"
    });

    anim.onfinish = finish;
    anim.oncancel = finish;
  }

  // Delegated on the panel so the listeners survive every list re-render
  // (removes / reorder) — the checkboxes in the DOM stay the source of truth.
  panel.addEventListener("change", (e) => {
    if (e.target.classList?.contains("batch-check")) refreshBatchSelection();
  });

  panel.addEventListener("click", (e) => {
    const rm = e.target.closest?.(".batch-remove-btn");
    if (rm && panel.contains(rm)) removeBatchUrl(parseInt(rm.dataset.index, 10));
  });

  document.getElementById("batchSelectAllBtn")?.addEventListener("click", () => {
    panel.querySelectorAll(".batch-check").forEach(cb => { cb.checked = true; });
    refreshBatchSelection();
  });

  document.getElementById("batchDeselectAllBtn")?.addEventListener("click", () => {
    panel.querySelectorAll(".batch-check").forEach(cb => { cb.checked = false; });
    refreshBatchSelection();
  });

  // ── Drag to reorder — starts only from the grip handle, so the URL text
  //    stays selectable and checkbox clicks never trigger a drag. ──
  const list = panel.querySelector("#batchImportList");
  let dragCard = null;
  let dropCard = null;
  let dropAfter = false;

  function clearDropHint() {
    dropCard?.classList.remove("drag-before", "drag-after");
    dropCard = null;
  }

  list?.addEventListener("dragstart", (e) => {
    const handle = e.target.closest?.(".batch-drag-handle");
    const card = handle?.closest(".batch-url-card");
    if (!card) { e.preventDefault(); return; }
    dragCard = card;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", card.dataset.index || "");
    card.classList.add("dragging");
  });

  list?.addEventListener("dragover", (e) => {
    if (!dragCard) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const over = e.target.closest?.(".batch-url-card");
    if (!over || over === dragCard) { clearDropHint(); return; }
    const rect = over.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    if (dropCard !== over || dropAfter !== after) {
      clearDropHint();
      dropCard = over;
      dropAfter = after;
      over.classList.add(after ? "drag-after" : "drag-before");
    }
  });

  list?.addEventListener("drop", (e) => {
    if (!dragCard) return;
    e.preventDefault();
    const from = parseInt(dragCard.dataset.index, 10);
    const target = dropCard;
    const after = dropAfter;
    clearDropHint();
    dragCard.classList.remove("dragging");
    dragCard = null;
    if (!target || isNaN(from)) return;
    const to = parseInt(target.dataset.index, 10);
    if (isNaN(to)) return;

    const checkedSet = new Set(
      [...panel.querySelectorAll(".batch-check:checked")]
        .map(cb => batchUrls[parseInt(cb.dataset.index, 10)])
        .filter(Boolean)
    );
    reorderBatchUrls(from, to, after, checkedSet);
  });

  list?.addEventListener("dragend", () => {
    clearDropHint();
    dragCard?.classList.remove("dragging");
    dragCard = null;
  });

  if (!keepQuality) {
    setBatchFormat("mp4");
    batchQuality = { video: "1080p", audio: "192Kbps" };
  }

  const fmtMp4 = document.getElementById("batchFmtMp4");
  const fmtMp3 = document.getElementById("batchFmtMp3");
  fmtMp4?.classList.toggle("active", batchFormat === "mp4");
  fmtMp3?.classList.toggle("active", batchFormat === "mp3");
  fmtMp4.onclick = () => switchBatchFormat("mp4");
  fmtMp3.onclick = () => switchBatchFormat("mp3");

  moveSegIndicator(
    document.getElementById("batchFmtSeg"),
    document.querySelector("#batchFmtSeg .batch-fmt-btn.active"),
    false
  );
  renderQualityRow(false);

  document.getElementById("batchFetchBtn").onclick = () => fetchSelectedBatch();
  document.getElementById("batchCancelBtn").onclick = () => restoreBatchInputUI(panel);
}

export { showBatchImportUI };

// Reorder batchUrls and re-render the import list. Checked URLs are carried
// over through checkedSet (URL strings, so they survive the index shuffle).
function reorderBatchUrls(from, to, after, checkedSet) {
  let insertAt = after ? to + 1 : to;
  if (from < insertAt) insertAt -= 1;
  if (insertAt === from) return;

  const oldList = document.querySelector("#batchImportPanel #batchImportList");
  const oldPositions = captureReorderPositions(oldList, card =>
    parseInt(card.dataset.index, 10)
  );
  const entries = batchUrls.map((url, originalIndex) => ({ url, originalIndex }));
  const [moved] = entries.splice(from, 1);
  entries.splice(insertAt, 0, moved);
  const arr = entries.map(entry => entry.url);
  setBatchUrls(arr);
  showBatchImportUI({ keepQuality: true });

  const newPanel = document.getElementById("batchImportPanel");
  if (!newPanel) return;
  const newList = newPanel.querySelector("#batchImportList");
  animateReorderedCards(newList, oldPositions, card =>
    entries[parseInt(card.dataset.index, 10)]?.originalIndex
  );
  newPanel.querySelectorAll(".batch-check").forEach(cb => {
    const url = arr[parseInt(cb.dataset.index, 10)];
    cb.checked = checkedSet.has(url);
  });
  const selected = arr.filter(u => checkedSet.has(u));
  setSelectedBatchUrls(selected);
  const countEl = document.getElementById("batchSelectedCount");
  if (countEl) countEl.textContent = selected.length;
}

// ─────────────────────────────────────────────
// FETCH SELECTED BATCH
// ─────────────────────────────────────────────

async function fetchSelectedBatch() {
  // The checkboxes in the live import panel are the source of truth for what
  // is selected — state alone can drift after edits/reorders on the page.
  const importPanel = document.getElementById("batchImportPanel");
  const urls = importPanel
    ? [...importPanel.querySelectorAll(".batch-check:checked")]
        .map(cb => batchUrls[parseInt(cb.dataset.index, 10)])
        .filter(Boolean)
    : [...selectedBatchUrls];

  if (!urls.length) {
    alert("Select at least one URL.");
    return;
  }
  setSelectedBatchUrls(urls);

  const fetchBtnEl = document.getElementById("batchFetchBtn");
  if (fetchBtnEl) {
    fetchBtnEl.disabled = true;
    fetchBtnEl.textContent = "Fetching\u2026";
  }

  const isGeneric = activeSource === "generic";
  const total = urls.length;
  const fetchEpoch = getFetchCancellationEpoch();
  const loadingPanel = showBatchLoadingPanel(total);

  let completed = 0;
  const results = await mapWithConcurrency(urls, 3, async (url) => {
    if (!isFetchCancellationEpochCurrent(fetchEpoch)) {
      return { url, _cancelled: true };
    }

    let item;
    try {
      const data = await fetchFormats(url, isGeneric, true);
      item = { url, ...data };
    } catch (err) {
      if (isFetchCancelledError(err) || !isFetchCancellationEpochCurrent(fetchEpoch)) {
        return { url, _cancelled: true };
      }
      console.error("Batch fetch failed for:", url, err);
      item = { url, title: url, thumbnail: "", uploader: "", formats: [], _error: true };
    }
    completed++;
    updateBatchLoadingProgress(completed, total, item);
    return item;
  });

  if (!isFetchCancellationEpochCurrent(fetchEpoch) || results.some(item => item?._cancelled)) {
    if (activeBatchPanel === loadingPanel) restoreBatchInputUI(loadingPanel);
    return;
  }
  showBatchResultsPanel(results);
}

export { fetchSelectedBatch };

// ─────────────────────────────────────────────
// BATCH LOADING / RESULTS UI
// ─────────────────────────────────────────────

function showBatchLoadingPanel(count) {
  document.getElementById("batchImportPanel")?.remove();
  document.getElementById("batchResultsPanel")?.remove();

  const panel = document.createElement("div");
  panel.id = "batchResultsPanel";
  panel.className = "batch-panel batch-loading-panel";

  panel.innerHTML = `
    <div class="batch-panel-head">
      <div>
        <div class="batch-panel-title">Fetching metadata</div>
        <div class="batch-panel-subtitle">Preparing ${count} selected ${count === 1 ? "video" : "videos"}</div>
      </div>
      <div class="batch-status-pill">yt-dlp</div>
    </div>
    <div class="batch-results-list" id="batchLoadingList">
      ${Array.from({ length: Math.min(count, 5) }).map(() => `
        <div class="batch-result-card batch-skeleton-card">
          <div class="batch-skeleton-thumb"></div>
          <div class="batch-skeleton-info">
            <div class="batch-skeleton-line wide"></div>
            <div class="batch-skeleton-line medium"></div>
            <div class="batch-skeleton-metrics">
              <span></span>
              <span></span>
            </div>
          </div>
        </div>
      `).join("")}
    </div>
  `;

  activeBatchPanel = panel;
  mountBatchPanel(panel);
  return panel;
}

export { showBatchLoadingPanel };

function batchLiveCardHtml(item) {
  const thumb    = item.thumbnail || "";
  const title    = escHtml(item.title || item.url);
  const uploader = escHtml(item.uploader || "");
  const errNote  = item._error ? `<div class="batch-err-note">Failed to fetch</div>` : "";
  const choice   = item._error ? { quality: "Unavailable", sizeLabel: "Unknown" } : getBatchChoice(item);

  return `
    <div class="batch-result-card batch-live-card${item._error ? " batch-card-error" : ""}">
      <div class="batch-thumb-wrap">
        ${thumb ? `<img src="${thumb}" class="batch-video-thumb" alt="">` : `<div class="batch-thumb-placeholder">No preview</div>`}
      </div>
      <div class="batch-result-info">
        <div class="batch-video-title">${title}</div>
        <div class="batch-video-channel">${uploader || "Unknown channel"}</div>
        <div class="batch-video-metrics">
          <span>Quality: <strong>${escHtml(choice.quality)}</strong></span>
          <span>File Size: <strong>${escHtml(choice.sizeLabel)}</strong></span>
        </div>
        ${errNote}
      </div>
    </div>
  `;
}

function batchResultCardHtml(item, i, checkedSet) {
  const thumb    = item.thumbnail || "";
  const title    = escHtml(item.title || item.url);
  const uploader = escHtml(item.uploader || "");
  const errNote  = item._error ? `<div class="batch-err-note">Failed to fetch</div>` : "";
  const choice   = item._error ? { quality: "Unavailable", sizeLabel: "Unknown" } : getBatchChoice(item);
  const checked  = checkedSet ? checkedSet.has(item) : !item._error;

  return `
    <div class="batch-result-card ${item._error ? "batch-card-error" : ""}" data-result-index="${i}" style="--card-index: ${i}">
      <label class="batch-result-select">
        <input type="checkbox" ${checked ? "checked" : ""} data-result-index="${i}" class="batch-result-check" ${item._error ? "disabled" : ""}>
      </label>
      <div class="batch-thumb-wrap">
        ${thumb ? `<img src="${thumb}" class="batch-video-thumb" alt="">` : `<div class="batch-thumb-placeholder">No preview</div>`}
      </div>
      <div class="batch-result-info">
        <div class="batch-video-title">${title}</div>
        <div class="batch-video-channel">${uploader || "Unknown channel"}</div>
        <div class="batch-video-metrics">
          <span>Quality: <strong>${escHtml(choice.quality)}</strong></span>
          <span>File Size: <strong>${escHtml(choice.sizeLabel)}</strong></span>
        </div>
        ${errNote}
      </div>
    </div>
  `;
}

// ── Drag to reorder the fetched list — grabbing anywhere in the left
//    checkbox gutter (no dedicated handle) lifts the WHOLE card as the drag
//    ghost, so it visibly travels over the other rows. Presses anywhere
//    else leave the card non-draggable, keeping titles selectable and
//    checkbox clicks untouched.
function wireResultListDrag(panel, results) {
  const list = panel.querySelector(".batch-results-list");
  if (!list) return;

  let dragCard = null;
  let dropCard = null;
  let dropAfter = false;
  let zoneOk = false;
  let offX = 0;
  let offY = 0;

  function clearDropHint() {
    dropCard?.classList.remove("drag-before", "drag-after");
    dropCard = null;
  }

  list.addEventListener("mousedown", (e) => {
    const card = e.target.closest?.(".batch-result-card");
    if (!card) { zoneOk = false; return; }
    const thumb = card.querySelector(".batch-thumb-wrap");
    zoneOk =
      !!e.target.closest(".batch-result-select") ||
      (thumb ? e.clientX < thumb.getBoundingClientRect().left : true);
    card.draggable = zoneOk;
    if (zoneOk) {
      const rect = card.getBoundingClientRect();
      offX = e.clientX - rect.left;
      offY = e.clientY - rect.top;
    }
  });

  list.addEventListener("dragstart", (e) => {
    const card = e.target.closest?.(".batch-result-card");
    if (!card || !zoneOk) { e.preventDefault(); return; }
    dragCard = card;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", card.dataset.resultIndex || "");
    // The whole card is the ghost, grabbed at the press point — a true
    // "card floating over the others" drag.
    e.dataTransfer.setDragImage(card, offX, offY);
    card.classList.add("dragging");
  });

  list.addEventListener("dragover", (e) => {
    if (!dragCard) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const over = e.target.closest?.(".batch-result-card");
    if (!over || over === dragCard) { clearDropHint(); return; }
    const rect = over.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    if (dropCard !== over || dropAfter !== after) {
      clearDropHint();
      dropCard = over;
      dropAfter = after;
      over.classList.add(after ? "drag-after" : "drag-before");
    }
  });

  list.addEventListener("drop", (e) => {
    if (!dragCard) return;
    e.preventDefault();
    const from = parseInt(dragCard.dataset.resultIndex, 10);
    const target = dropCard;
    const after = dropAfter;
    clearDropHint();
    dragCard.classList.remove("dragging");
    dragCard = null;
    if (!target || isNaN(from)) return;
    const to = parseInt(target.dataset.resultIndex, 10);
    if (isNaN(to)) return;
    reorderResults(from, to, after);
  });

  list.addEventListener("dragend", () => {
    clearDropHint();
    dragCard?.classList.remove("dragging");
    dragCard = null;
  });

  // Reorder in place (the same array is shared with the Download All
  // handler), then rebuild the list preserving checkbox selection by item.
  function reorderResults(from, to, after) {
    let insertAt = after ? to + 1 : to;
    if (from < insertAt) insertAt -= 1;
    if (insertAt === from) return;

    const oldPositions = captureReorderPositions(list, card =>
      results[parseInt(card.dataset.resultIndex, 10)]
    );
    const checkedSet = new Set(
      [...list.querySelectorAll(".batch-result-check:checked")]
        .map(cb => results[parseInt(cb.dataset.resultIndex, 10)])
        .filter(Boolean)
    );

    const [moved] = results.splice(from, 1);
    results.splice(insertAt, 0, moved);
    list.innerHTML = results.map((item, i) => batchResultCardHtml(item, i, checkedSet)).join("");
    animateReorderedCards(list, oldPositions, card =>
      results[parseInt(card.dataset.resultIndex, 10)]
    );
    updateBatchResultSummary(panel, results);
  }
}

function captureReorderPositions(list, getKey) {
  const positions = new Map();
  if (!list) return positions;
  for (const card of list.children) {
    positions.set(getKey(card), card.getBoundingClientRect());
  }
  return positions;
}

function animateReorderedCards(list, oldPositions, getKey) {
  if (!list || window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) return;

  for (const card of list.children) {
    if (typeof card.animate !== "function") continue;
    const previous = oldPositions.get(getKey(card));
    if (!previous) continue;

    const current = card.getBoundingClientRect();
    const x = previous.left - current.left;
    const y = previous.top - current.top;
    if (Math.abs(x) < 1 && Math.abs(y) < 1) continue;

    card.animate(
      [
        { transform: `translate(${x}px, ${y}px)` },
        { transform: "translate(0, 0)" }
      ],
      { duration: 200, easing: "cubic-bezier(.2, .8, .3, 1)" }
    );
  }
}

function updateBatchLoadingProgress(completed, total, item) {
  // Resolve through the live reference, not getElementById: the loading
  // panel may be detached (its home page isn't the one on screen) while
  // the fetch keeps running.
  const panel = activeBatchPanel;
  if (!panel?.classList.contains("batch-loading-panel")) return;

  const subtitle = panel.querySelector(".batch-panel-subtitle");
  if (subtitle) {
    subtitle.textContent = `Fetched ${completed} of ${total} videos`;
  }

  const pill = panel.querySelector(".batch-status-pill");
  if (pill) {
    pill.textContent = `${Math.round((completed / total) * 100)}%`;
  }

  // Progressive reveal: each finished video replaces the topmost skeleton
  // in place, so results fill from the top down in fetch order (removing the
  // skeleton but appending the card to the bottom pushed new cards below the
  // remaining skeletons and read as bottom-up filling).
  if (item) {
    const list = panel.querySelector("#batchLoadingList");
    if (list) {
      const skeleton = list.querySelector(".batch-skeleton-card");
      if (skeleton) {
        skeleton.outerHTML = batchLiveCardHtml(item);
      } else {
        // More results than pre-rendered skeletons (list shows at most 5) —
        // overflow still appends below.
        list.insertAdjacentHTML("beforeend", batchLiveCardHtml(item));
      }
    }
  }
}

export { updateBatchLoadingProgress };

function updateBatchResultSummary(panel, results) {
  const checked = [...panel.querySelectorAll(".batch-result-check:checked")];
  const totalBytes = checked.reduce((sum, cb) => {
    const idx = parseInt(cb.dataset.resultIndex, 10);
    const item = results[idx];
    if (!item || item._error) return sum;
    return sum + getBatchChoice(item).sizeBytes;
  }, 0);

  const countEl = panel.querySelector("#batchResultSelectedCount");
  const sizeEl = panel.querySelector("#batchResultTotalSize");
  const actionEl = panel.querySelector("#batchDownloadBtn");

  if (countEl) countEl.textContent = checked.length;
  if (sizeEl) sizeEl.textContent = formatBatchBytes(totalBytes);
  if (actionEl) actionEl.disabled = checked.length === 0;
}

export { updateBatchResultSummary };

function showBatchResultsPanel(results) {
  document.getElementById("batchResultsPanel")?.remove();
  document.getElementById("batchImportPanel")?.remove();

  const panel = document.createElement("div");
  panel.id = "batchResultsPanel";
  panel.className = "batch-panel";

  const cardsHtml = results.map((item, i) => batchResultCardHtml(item, i)).join("");

  const successfulCount = results.filter(item => !item._error).length;
  const totalSize = results.reduce((sum, item) => {
    if (item._error) return sum;
    return sum + getBatchChoice(item).sizeBytes;
  }, 0);

  panel.innerHTML = `
    <div class="batch-panel-head">
      <div>
        <div class="batch-panel-title">Fetched Videos</div>
        <div class="batch-panel-subtitle">Review the prepared files before adding them to the queue.</div>
      </div>
      <div class="batch-status-pill">${batchFormat.toUpperCase()} · ${batchFormat === "mp3" ? batchQuality.audio : batchQuality.video}</div>
    </div>
    <div class="batch-summary">
      <div class="batch-summary-card">
        <span>Selected Videos</span>
        <strong id="batchResultSelectedCount">${successfulCount}</strong>
      </div>
      <div class="batch-summary-card">
        <span>Estimated Size</span>
        <strong id="batchResultTotalSize">${formatBatchBytes(totalSize)}</strong>
      </div>
    </div>
    <div class="batch-results-list">${cardsHtml}</div>
    <div class="batch-actions">
      <button id="batchDownloadBtn" class="batch-primary-btn batch-download-all-btn">Download All</button>
    </div>
  `;

  activeBatchPanel = panel;
  mountBatchPanel(panel);

  // Delegated on the panel so it survives list re-renders (drag reorders).
  panel.addEventListener("change", (e) => {
    if (e.target.classList?.contains("batch-result-check")) {
      updateBatchResultSummary(panel, results);
    }
  });

  wireResultListDrag(panel, results);

  panel.querySelector("#batchDownloadBtn").onclick = () => {
    const checked = [...panel.querySelectorAll(".batch-result-check:checked")];
    if (!checked.length) {
      alert("Select at least one URL.");
      return;
    }

    checked.forEach(cb => {
      const idx  = parseInt(cb.dataset.resultIndex, 10);
      const item = results[idx];
      if (!item || item._error) return;

      let formatId;

      if (batchFormat === "mp3") {
        const best = selectAudioFormat(item.formats || []);
        const code = currentAudioQuality().code;
        formatId = best ? `mp3-${code}+${best.format_id}` : `mp3-${code}`;
      } else {
        const best = selectVideoFormat(item.formats || []);
        const target = currentVideoQuality().height;
        formatId = best ? `${best.format_id}+bestaudio` : `bestvideo[height<=${target}]+bestaudio`;
      }

      setActiveQueueCount(activeQueueCount + 1);
      queueCount.textContent = String(activeQueueCount);

      enqueue(async () => {
        try {
          setCurrentVideoTitle(item.title || item.url);
          await startDownload(item.url, formatId, { bulk: true });
        } finally {
          setActiveQueueCount(activeQueueCount - 1);
          if (activeQueueCount < 0) setActiveQueueCount(0);
          queueCount.textContent = String(activeQueueCount);
        }
      });
    });

    const actions = panel.querySelector(".batch-actions");
    actions.innerHTML = `<button id="batchClearBtn" class="batch-cancel-btn" style="width:100%">Clear and Reset</button>`;
    actions.querySelector("#batchClearBtn").onclick = () => restoreBatchInputUI(panel);
  };

  panel.querySelector(".batch-panel-head").insertAdjacentHTML('beforeend', '<button class="clear-btn" id="batchAbort">Abort</button>');
  panel.querySelector("#batchAbort").onclick = () => restoreBatchInputUI(panel);
}

export { showBatchResultsPanel };
