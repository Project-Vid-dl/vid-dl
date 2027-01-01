import { invoke } from "../vendor/core.js";
import { readText } from "../vendor/plugin-clipboard-manager/dist-js/index.js";
import { getSettingsFromUI, getProxyValue } from "../settings-sidepanel.js";
import {
  getSocketTimeoutValue,
  getSourceAddressValue,
  getCookieArgs,
  getCookieTxtArgs,
  getNetrcArgs
} from "../settings-advanced.js";
import { getImpersonateArgValue } from "../impersonate.js";
import { buildArgs } from "../fetch-formats.js";
import {
  createPlaylistQueueGroup,
  queuePlaylistVideo
} from "../download-queue.js";
import { showToast } from "../error-handling.js";

const PREVIEW_LIMIT = 25;

function isDirectYouTubePlaylistUrl(raw) {
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    return ["http:", "https:"].includes(url.protocol) &&
      (host === "youtube.com" || host.endsWith(".youtube.com")) &&
      url.pathname.replace(/\/+$/, "") === "/playlist" &&
      Boolean(url.searchParams.get("list")?.trim());
  } catch {
    return false;
  }
}

function getPlaylistDateArgs(root) {
  const preset = root.querySelector("#playlistDatePreset").value;
  if (preset === "today") return ["--date", "today"];
  if (preset === "yesterday") return ["--date", "yesterday"];
  if (preset === "last7") return ["--dateafter", "today-7days"];
  if (preset === "last30") return ["--dateafter", "today-30days"];
  if (preset !== "custom") return [];

  const date = root.querySelector("#playlistDate").value;
  if (!date) throw new Error("Choose an upload date or turn off the custom date filter.");
  const ytdlpDate = date.replace(/-/g, "");
  const rule = root.querySelector("#playlistDateRule").value;
  const flag = rule === "before" ? "--datebefore" : rule === "after" ? "--dateafter" : "--date";
  return [flag, ytdlpDate];
}

function getPlaylistSizeArgs(root) {
  const values = [];
  for (const [prefix, flag] of [["Min", "--min-filesize"], ["Max", "--max-filesize"]]) {
    const raw = root.querySelector(`#playlist${prefix}Size`).value.trim();
    if (!raw) continue;
    const size = Number(raw);
    if (!Number.isFinite(size) || size <= 0) {
      throw new Error(`${prefix}imum file size must be a positive number or left blank.`);
    }
    const unit = root.querySelector(`#playlist${prefix}Unit`).value;
    values.push({ flag, argument: `${raw}${unit}`, bytes: size * ({ K: 1024, M: 1024 ** 2, G: 1024 ** 3 }[unit]) });
  }
  const minimum = values.find(value => value.flag === "--min-filesize");
  const maximum = values.find(value => value.flag === "--max-filesize");
  if (minimum && maximum && minimum.bytes > maximum.bytes) {
    throw new Error("Minimum file size cannot be greater than maximum file size.");
  }
  return values.flatMap(value => [value.flag, value.argument]);
}

export function buildPlaylistFilterArgs(root) {
  const args = [
    ...getPlaylistDateArgs(root),
    ...getPlaylistSizeArgs(root)
  ];
  const matchFilter = root.querySelector("#playlistMatchFilter").value.trim();
  const breakFilter = root.querySelector("#playlistBreakFilter").value.trim();
  if (matchFilter) args.push("--match-filters", matchFilter);
  if (breakFilter) args.push("--break-match-filters", breakFilter);
  return args;
}

function setStatus(status, message, isError = false) {
  status.textContent = message;
  status.classList.toggle("is-error", isError);
}

function renderPlaylist(root, playlist) {
  root.querySelector("#playlistTitle").textContent = playlist.title || "YouTube Playlist";
  root.querySelector("#playlistCount").textContent =
    `${Number(playlist.entryCount || playlist.entries.length).toLocaleString()} videos`;
  const list = root.querySelector("#playlistEntries");
  list.replaceChildren();
  for (const [index, entry] of playlist.entries.slice(0, PREVIEW_LIMIT).entries()) {
    const item = document.createElement("li");
    const number = document.createElement("span");
    number.className = "playlist-entry-number";
    number.textContent = `${index + 1}`.padStart(2, "0");
    const title = document.createElement("span");
    title.className = "playlist-entry-title";
    title.textContent = entry.title || entry.id || "Untitled video";
    item.append(number, title);
    list.appendChild(item);
  }
  const more = root.querySelector("#playlistEntriesMore");
  const remaining = Math.max(0, playlist.entries.length - PREVIEW_LIMIT);
  more.hidden = remaining === 0;
  more.textContent = remaining ? `and ${remaining.toLocaleString()} more videos` : "";
  root.querySelector("#playlistPreview").hidden = false;
}

export async function initPlaylistPage() {
  const root = document.getElementById("playlistPage");
  if (!root || root.dataset.initialized === "true") return;
  root.dataset.initialized = "true";

  window.CustomDropdown?.init(root);

  const urlInput = root.querySelector("#playlistUrl");
  const pasteButton = root.querySelector("#playlistPasteBtn");
  const fetchButton = root.querySelector("#playlistFetchBtn");
  const downloadButton = root.querySelector("#playlistDownloadBtn");
  const status = root.querySelector("#playlistStatus");
  const preview = root.querySelector("#playlistPreview");
  const customDateFields = root.querySelector("#playlistCustomDateFields");
  let fetchedUrl = "";
  let fetchedPlaylist = null;
  let activeRequestId = null;
  let fetchGeneration = 0;
  pasteButton.closest(".input-wrap")?.classList.add("paste-go");

  root.querySelector("#playlistDatePreset").addEventListener("change", event => {
    customDateFields.hidden = event.target.value !== "custom";
  });

  pasteButton.addEventListener("click", async () => {
    try {
      const text = (await readText())?.trim();
      if (!text) return;
      urlInput.value = text;
      urlInput.dispatchEvent(new Event("input", { bubbles: true }));
      fetchButton.click();
    } catch (error) {
      console.error("Could not paste a YouTube playlist URL:", error);
      showToast("Clipboard access failed. Please paste the URL manually by Ctrl+V.", "error");
    }
  });

  urlInput.addEventListener("input", () => {
    fetchGeneration++;
    if (activeRequestId) {
      const requestId = activeRequestId;
      activeRequestId = null;
      invoke("cancel_video_fetch", { requestId }).catch(error =>
        console.error("Could not stop playlist metadata fetch:", error)
      );
      fetchButton.disabled = false;
    }
    if (urlInput.value.trim() !== fetchedUrl) {
      fetchedUrl = "";
      fetchedPlaylist = null;
      downloadButton.disabled = true;
      preview.hidden = true;
      setStatus(status, "");
    }
  });

  urlInput.addEventListener("paste", () => {
    setTimeout(() => fetchButton.click(), 0);
  });

  async function fetchPlaylist() {
    if (fetchButton.disabled) return;
    const url = urlInput.value.trim();
    if (!isDirectYouTubePlaylistUrl(url)) {
      setStatus(status, "Enter a direct YouTube playlist URL.", true);
      showToast("Only direct YouTube playlist URLs are supported here.", "error");
      return;
    }

    const requestId = crypto.randomUUID();
    const requestGeneration = ++fetchGeneration;
    activeRequestId = requestId;
    fetchButton.disabled = true;
    downloadButton.disabled = true;
    preview.hidden = true;
    fetchedPlaylist = null;
    setStatus(status, "Fetching playlist…");
    try {
      const currentSettings = getSettingsFromUI();
      const playlist = await invoke("fetch_youtube_playlist", {
        requestId,
        url,
        ipv4: Boolean(currentSettings.ipv4_enabled),
        proxy: getProxyValue(),
        socketTimeout: getSocketTimeoutValue(),
        sourceAddress: getSourceAddressValue(),
        impersonate: getImpersonateArgValue(),
        cookieArgs: [...getCookieArgs(), ...getCookieTxtArgs()],
        netrcArgs: getNetrcArgs()
      });
      if (requestGeneration !== fetchGeneration || urlInput.value.trim() !== url) return;
      fetchedUrl = url;
      fetchedPlaylist = playlist;
      renderPlaylist(root, playlist);
      downloadButton.disabled = false;
      setStatus(status, "Playlist ready.");
    } catch (error) {
      if (String(error?.message || error).includes("fetch_cancelled") ||
          requestGeneration !== fetchGeneration) return;
      console.error("Could not fetch YouTube playlist:", error);
      setStatus(status, error?.message || String(error), true);
      showToast(error?.message || "Could not fetch the playlist.", "error");
    } finally {
      if (activeRequestId === requestId) {
        activeRequestId = null;
        fetchButton.disabled = false;
      }
    }
  }

  fetchButton.addEventListener("click", fetchPlaylist);
  urlInput.addEventListener("keydown", event => {
    if (event.key === "Enter") fetchPlaylist();
  });

  downloadButton.addEventListener("click", async () => {
    if (!fetchedUrl || !fetchedPlaylist || !isDirectYouTubePlaylistUrl(fetchedUrl)) return;
    downloadButton.disabled = true;
    try {
      const currentSettings = getSettingsFromUI();
      const format = root.querySelector("#playlistQuality").value;
      const filterArgs = buildPlaylistFilterArgs(root);
      const entries = fetchedPlaylist.entries;
      const group = createPlaylistQueueGroup(
        fetchedPlaylist.title,
        fetchedUrl,
        entries.length
      );
      const qualityLabel =
        root.querySelector("#playlistQuality").selectedOptions[0]?.textContent
        || "Best available";
      const addSleep = root.querySelector("#playlistSleepToggle").checked;

      for (const entry of entries) {
        const args = buildArgs(entry.url, format, currentSettings, null, {
          forceNoPlaylist: true,
          suppressLog: true
        });
        args.splice(args.length - 1, 0, ...filterArgs);
        if (addSleep) args.splice(args.length - 1, 0, "-t", "sleep");

        queuePlaylistVideo(entry.url, format, {
          commandArgs: args,
          title: entry.title || entry.id || "Untitled video",
          formatLabel: "YouTube Video",
          qualityLabel,
          playlistGroup: group
        });
      }

      setStatus(status, `${entries.length} playlist videos added to the download queue.`);
      showToast(`${entries.length} playlist videos added to the download queue.`, "success");
    } catch (error) {
      console.error("Could not start playlist download:", error);
      setStatus(status, error?.message || String(error), true);
      showToast(error?.message || "Could not start the playlist download.", "error");
    } finally {
      downloadButton.disabled = false;
    }
  });
}
