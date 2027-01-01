import { escHtml } from "../utils.js";
import {
  lastFetchedFormats,
  setSelectedFormatId,
  currentVideoTitle,
  setCurrentVideoTitle
} from "../state.js";
import { updateVideoMetaFormatDetails } from "../fetch-formats.js";
import { enqueue, startDownload } from "../download-queue.js";

// ─────────────────────────────────────────────
// GENERIC EXTRACTOR — FORMAT TABLE
// ─────────────────────────────────────────────
// Generic sources don't provide resolution, filesize,
// fps, or bitrate — just ext, vcodec, acodec.

export function renderGenericFormats(data) {
  const panel = document.getElementById("qualityPanel");
  if (!panel) return;

  panel.innerHTML = "";
  panel.classList.add("visible");

  if (data && data._playlist && Array.isArray(data.playlist_entries) && data.playlist_entries.length) {
    renderPlaylistList(panel, data);
    return;
  }

  renderFormatTable(panel, data?.formats || []);
}

// ─────────────────────────────────────────────
// MULTI-VIDEO PAGE (playlist)
// ─────────────────────────────────────────────
// Shows one row per video on the page. Each row lists that video's formats;
// clicking a row selects the format for download. A "Download All" button
// queues the first format of every video.

function renderPlaylistList(panel, data) {
  const entries = data.playlist_entries;

  const header = document.createElement("div");
  header.className = "playlist-header";
  header.innerHTML = `
    <div class="playlist-title">${entries.length} ${entries.length === 1 ? "video" : "videos"} found on this page</div>
    <button type="button" class="playlist-download-all">Download All</button>
  `;
  panel.appendChild(header);

  const table = document.createElement("table");
  table.className = "generic-format-table";

  const thead = document.createElement("thead");
  thead.innerHTML = `
    <tr>
      <th>Video</th>
      <th>Ext</th>
      <th>Type</th>
      <th>Resolution</th>
      <th>Codec</th>
    </tr>
  `;
  table.appendChild(thead);

  const tbody = document.createElement("tbody");

  for (const entry of entries) {
    const label = entry.title || `Video ${entry.index}`;
    const rows = entry.formats;

    if (!rows.length) {
      const row = document.createElement("tr");
      row.className = "generic-format-row generic-empty-row";
      row.innerHTML = `
        <td>${escHtml(label)}</td>
        <td colspan="4" class="generic-empty-msg">No playable formats found</td>
      `;
      tbody.appendChild(row);
      continue;
    }

    rows.forEach((f) => {
      const ext = (f.ext || "").toUpperCase();
      const isVideo = classifyType(f) === "video";
      const type = isVideo ? "Video" : "Audio";
      const resolution = formatResolution(f, isVideo);
      const codec = isVideo
        ? ((f.vcodec || "").toUpperCase() || "Unknown")
        : ((f.acodec || "").toUpperCase() || "Unknown");

      const row = document.createElement("tr");
      row.className = "generic-format-row";
      row.dataset.formatId = f.format_id || "";
      row.innerHTML = `
        <td class="generic-video-label">${escHtml(label)}</td>
        <td class="generic-ext">${escHtml(ext)}</td>
        <td>${escHtml(type)}</td>
        <td>${escHtml(resolution)}</td>
        <td>${escHtml(codec)}</td>
      `;

      row.addEventListener("click", () => selectGenericFormat(row, f));
      tbody.appendChild(row);
    });
  }

  table.appendChild(tbody);
  panel.appendChild(table);

  const downloadAll = panel.querySelector(".playlist-download-all");
  downloadAll?.addEventListener("click", () => {
    const url = document.getElementById("url")?.value?.trim();
    if (!url) return;
    let queued = 0;
    for (const entry of entries) {
      const fmt = entry.formats?.[0];
      if (!fmt) continue;
      const fmtId = fmt.format_id || "";
      if (!fmtId) continue;
      enqueue(async () => {
        await startDownload(url, fmtId);
      });
      queued++;
    }
    if (queued > 0) {
      header.querySelector(".playlist-download-all").textContent = `${queued} added to queue`;
      header.querySelector(".playlist-download-all").disabled = true;
    }
  });
}

// ─────────────────────────────────────────────
// SINGLE VIDEO — plain table
// ─────────────────────────────────────────────

function renderFormatTable(panel, formats) {
  const table = document.createElement("table");
  table.className = "generic-format-table";

  const thead = document.createElement("thead");
  thead.innerHTML = `
    <tr>
      <th>Ext</th>
      <th>Type</th>
      <th>Resolution</th>
      <th>Codec</th>
    </tr>
  `;
  table.appendChild(thead);

  const tbody = document.createElement("tbody");

  const sorted = [...formats].sort((a, b) => {
    const aIsVideo = classifyType(a) === "video";
    const bIsVideo = classifyType(b) === "video";
    if (aIsVideo && !bIsVideo) return -1;
    if (!aIsVideo && bIsVideo) return 1;
    return (a.ext || "").localeCompare(b.ext || "");
  });

  for (const f of sorted) {
    const ext = (f.ext || "").toUpperCase();
    const isVideo = classifyType(f) === "video";
    const type = isVideo ? "Video" : "Audio";
    const resolution = formatResolution(f, isVideo);
    const codec = isVideo
      ? ((f.vcodec || "").toUpperCase() || "Unknown")
      : ((f.acodec || "").toUpperCase() || "Unknown");

    const row = document.createElement("tr");
    row.className = "generic-format-row";
    row.dataset.formatId = f.format_id || `${ext}_${type}_${codec}`;
    row.innerHTML = `
      <td class="generic-ext">${escHtml(ext)}</td>
      <td>${escHtml(type)}</td>
      <td>${escHtml(resolution)}</td>
      <td>${escHtml(codec)}</td>
    `;

    row.addEventListener("click", () => selectGenericFormat(row, f));
    tbody.appendChild(row);
  }

  table.appendChild(tbody);
  panel.appendChild(table);
}

function selectGenericFormat(row, format) {
  document.querySelectorAll(".generic-format-row").forEach(r => r.classList.remove("selected"));
  row.classList.add("selected");
  const fmtId = format.format_id || `${format.ext}_video_${format.vcodec || "unknown"}`;
  setSelectedFormatId(fmtId);

  const entryTitle = format._entry_title;
  if (entryTitle && currentVideoTitle !== entryTitle) {
    setCurrentVideoTitle(entryTitle);
    const titleEl = document.querySelector("#videoMeta .video-title");
    if (titleEl) titleEl.textContent = entryTitle;
  }

  updateVideoMetaFormatDetails(fmtId, lastFetchedFormats);
}

// Generic sources usually do report height/resolution even though they skip
// filesize/fps/bitrate, so prefer them over a hardcoded "Unknown".
function formatResolution(f, isVideo) {
  if (!isVideo) return "Audio Only";
  if (f.height) return `${f.height}p`;
  const res = (f.resolution || "").toLowerCase();
  if (res && res !== "unknown" && res !== "audio only") return f.resolution;
  return "Unknown";
}

// Generic extractors often report unknown/absent codecs, so the extension is
// a far more reliable signal for whether a stream is a video or audio file.
// Unknown extensions default to video, since normal websites usually serve a
// combined video+audio file (unlike YouTube which streams them separately).
function classifyType(f) {
  const ext = (f.ext || "").toLowerCase();
  if (["mp3", "m4a", "aac", "opus", "ogg", "oga", "wav", "flac", "wma"].includes(ext)) {
    return "audio";
  }
  if (["mp4", "m4v", "webm", "mkv", "ogv", "flv", "avi", "mov", "ts", "mpg", "mpeg", "3gp", "wmv", "mxf"].includes(ext)) {
    return "video";
  }
  if (f.vcodec && f.vcodec !== "none") return "video";
  if (f.acodec && f.acodec !== "none") return "audio";
  return "video";
}
