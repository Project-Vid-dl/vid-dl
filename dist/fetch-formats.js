import { invoke } from "./vendor/core.js";
import {
  lastFetchedFormats,
  setLastFetchedFormats,
  currentVideoTitle,
  setCurrentVideoTitle,
  currentVideoId,
  setCurrentVideoId,
  activeSource,
  sourceConfig,
  isBulkModeActive,
  setIsBulkModeActive,
  SINGLE_VIDEO_MAX_RES,
  setSelectedFormatId,
  settings,
  subtitleSelection,
  setSubtitleSelection,
  subtitlesOnlyMode,
  setSubtitlesOnlyMode,
  lastFetchedUrl,
  setLastFetchedUrl,
  fetchedFormatsByUrl,
  rememberFormatsForUrl
} from "./state.js";
import { formatYtdlpCommand, formatBatchBytes, escHtml, isAuthWallErrorText } from "./utils.js";
import { formatFileSizeLabel } from "./units.js";
import { noPlaylistToggle, ipv4Toggle, thumbnailToggle, subsToggle } from "./root.js";
import { getProxyValue, getSettingsFromUI } from "./settings-sidepanel.js";
import { getSocketTimeoutValue, getSourceAddressValue, getCookieArgs, getCookieTxtArgs, getNetrcArgs, getSponsorblockArgs, getSubtitleArgs } from "./settings-advanced.js";
import { getImpersonateArgValue } from "./impersonate.js";
import { showToast } from "./error-handling.js";

// ─────────────────────────────────────────────
// SMART AUTHENTICATION PASS
// ─────────────────────────────────────────────
// yt-dlp reports auth-walled content (age gates, private, members-only…)
// with an error telling us cookies would fix it. Instead of sending browser
// cookies with EVERY fetch, the first attempt runs clean; auth args are
// injected only when such an error comes back — gated by the master
// Authentication toggle in Advanced Settings > Auth & Extras.

const AUTH_REQUIRED_MESSAGE = "Pass authentication to access this video";
const activeFormatFetches = new Set();
const cancelledFormatFetches = new Set();
let formatFetchEpoch = 0;

export function isFetchCancelledError(error) {
  return error?.name === "FetchCancelledError" ||
    String(error?.message || error).includes("fetch_cancelled");
}

export function getFetchCancellationEpoch() {
  return formatFetchEpoch;
}

export function isFetchCancellationEpochCurrent(epoch) {
  return epoch === formatFetchEpoch;
}

function createFetchCancelledError() {
  const error = new Error("Fetch cancelled");
  error.name = "FetchCancelledError";
  return error;
}

export async function cancelPendingFetches() {
  formatFetchEpoch++;
  const requestIds = [...activeFormatFetches];
  requestIds.forEach(requestId => cancelledFormatFetches.add(requestId));

  await Promise.all(requestIds.map(async requestId => {
    try {
      await invoke("cancel_video_fetch", { requestId });
    } catch (error) {
      console.error("Failed to stop yt-dlp metadata fetch:", error);
      showToast("Could not stop a yt-dlp metadata fetch. Check the output log.", "error");
    }
  }));
}

function parseInvokeError(err) {
  // The backend rejects with a JSON string: {"message": friendly, "raw": raw}
  try {
    const parsed = JSON.parse(String(err));
    if (parsed && typeof parsed === "object") return parsed;
  } catch (_) { /* not JSON — use the value as-is */ }
  return { message: String(err), raw: String(err) };
}

/** Auth args for a smart retry, or null when the master toggle is off. */
function getSmartAuthArgs() {
  if (!(document.getElementById("authToggle")?.checked ?? false)) return null;
  const cookieArgs = [...getCookieArgs(), ...getCookieTxtArgs()];
  const netrcArgs = getNetrcArgs();
  if (!cookieArgs.length && !netrcArgs.length) return { empty: true };
  return { cookieArgs, netrcArgs };
}

// A batch of auth-walled URLs would fire this once per item — rate-limit it.
let _lastAuthHintAt = 0;
function toastSelectAuthMethod() {
  const now = Date.now();
  if (now - _lastAuthHintAt < 4000) return;
  _lastAuthHintAt = now;
  showToast("Select a authentication method to fetch and download this video");
}

// ─────────────────────────────────────────────
// UTILITY
// ─────────────────────────────────────────────

function isYoutubeUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.hostname.includes("youtube") || parsed.hostname.includes("youtu.be");
  } catch {
    return false;
  }
}

function getMergeOutputFormat(formatId, formats) {
  if (!formatId || !String(formatId).includes('+')) return null;
  const ids = String(formatId).split('+');
  const video = ids
    .map(fid => (formats || []).find(f => f.format_id === fid))
    .find(f => f && f.vcodec !== 'none');
  if (!video) return null;
  const ext = String(video.ext || '').toLowerCase();
  return ext === 'mp4' || ext === 'webm' ? ext : null;
}

function getAudioLanguagePreference(format) {
  const preference = format.language_preference;
  if (preference === null || preference === undefined || preference === "") {
    return Number.NEGATIVE_INFINITY;
  }
  const numericPreference = Number(preference);
  return Number.isFinite(numericPreference) ? numericPreference : Number.NEGATIVE_INFINITY;
}

function compareAudioFormats(a, b) {
  const aLanguagePreference = getAudioLanguagePreference(a);
  const bLanguagePreference = getAudioLanguagePreference(b);
  if (aLanguagePreference !== bLanguagePreference) {
    return bLanguagePreference - aLanguagePreference;
  }
  return Number(b.abr || 0) - Number(a.abr || 0);
}

// Pair a video-only format with the best available audio stream so DASH
// picks on ANY platform (YouTube, Facebook, TikTok, generic…) never
// download silently. Generic playlist ids (pl:N:…) only borrow audio from
// their own entry; a format that already carries audio is untouched.
function ensureVideoIncludesAudio(formatId, formats) {
  if (!formatId || String(formatId).includes('+')) return formatId;

  const raw = String(formatId);
  const plMatch = raw.match(/^pl:(\d+):(.+)$/);
  const plIndex = plMatch ? Number(plMatch[1]) : null;

  let pool = formats || [];
  if (plIndex) {
    pool = pool.filter(f => Number(f._playlist_index || 0) === plIndex);
  }

  const video = pool.find(f => f.format_id === raw);
  if (!video) return formatId;
  // Pure audio stream, or a stream that has (or may have) audio already.
  if (!video.vcodec || video.vcodec === 'none') return formatId;
  if (video.acodec !== 'none' && video.acodec) return formatId;

  const audio = pool
    .filter(f => (!f.vcodec || f.vcodec === 'none') && f.acodec && f.acodec !== 'none')
    .sort(compareAudioFormats)[0];

  if (!audio) return formatId;
  // Keep the pl:N: prefix on the FIRST id only — buildArgs() needs it for
  // --playlist-items, and the -f selector runs inside the entry anyway.
  const audioId = String(audio.format_id).replace(/^pl:\d+:/, '');
  return `${raw}+${audioId}`;
}

// Mirror yt-dlp's Windows filename sanitization (sanitize_filename,
// non-restricted): " * : < > ? | map to fullwidth counterparts, / \ to the
// big solidus glyphs, and timestamp groups (12:34:56) collapse colons to
// underscores first. Predictions must match what yt-dlp actually writes or
// duplicate detection never fires for special-character titles.
const YTDLP_WIN_FULLWIDTH = {
  '"': '＂', '*': '＊', ':': '：', '<': '＜',
  '>': '＞', '?': '？', '|': '｜', '/': '⧸', '\\': '⧹'
};
const IS_WINDOWS = /Windows/i.test(navigator.userAgent);

function sanitizeTitleLikeYtdlp(title) {
  let s = String(title || '');
  if (IS_WINDOWS) {
    s = s.replace(/[0-9]+(?::[0-9]+)+/g, m => m.replace(/:/g, '_'));
    s = s.replace(/["*:<>?|/\\]/g, ch => YTDLP_WIN_FULLWIDTH[ch]);
  } else {
    s = s.replace(/[\/\u0000-\u001f]/g, '_');
  }
  if (s.startsWith('-')) s = `_${s.slice(1)}`;
  return s;
}

const VIDEO_FALLBACK_TEMPLATE = "%(title)s [%(id)s] [%(height)sp].%(ext)s";
const AUDIO_FALLBACK_TEMPLATE = "%(title)s [%(id)s] [%(abr)skbps].%(ext)s";

/** True when the chosen format resolves to audio-only streams (mp3 presets,
 *  single audio format ids like 140/251, or audio-only combos). */
export function isAudioOnlyFormat(formatId, formatsList) {
  const raw = String(formatId || "");
  if (raw.startsWith("mp3-")) return true;
  const m = raw.match(/^pl:\d+:(.+)$/);
  const target = m ? m[1] : raw;
  const ids = target.split("+").filter(Boolean);
  let sawStream = false;
  let allAudio = true;
  for (const fid of ids) {
    const f = (formatsList || []).find(x => x.format_id === fid);
    if (!f) continue;
    sawStream = true;
    if (f.vcodec && f.vcodec !== "none") allAudio = false;
  }
  return sawStream && allAudio;
}

/**
 * The effective yt-dlp output template for a download: the per-type template
 * (video_filename_template / audio_filename_template) when set, else the
 * legacy single output_template, else the built-in per-type default.
 */
export function resolveFilenameTemplate(settings, format, formatsList) {
  const isAudio = isAudioOnlyFormat(format, formatsList ?? lastFetchedFormats);
  const tpl = (isAudio
    ? (settings?.audio_filename_template || "")
    : (settings?.video_filename_template || "")).trim();
  if (tpl) return tpl;
  const legacy = (settings?.output_template || "").trim();
  if (legacy) return legacy;
  return isAudio ? AUDIO_FALLBACK_TEMPLATE : VIDEO_FALLBACK_TEMPLATE;
}

function resolveOutputPath(format, settings, title, id, formatsList, templateOverride) {
  const outDir = settings.output_dir || '';
  const tpl = templateOverride || `${outDir}/${resolveFilenameTemplate(settings, format, formatsList)}`;

  let ext = 'mp4';
  let height = '';
  let fps = '';
  let abr = '';

  try {
    if (formatsList && format) {
      const m = String(format).match(/^pl:\d+:(.+)$/);
      const ids = (m ? m[1] : String(format)).split('+');
      for (const fid of ids) {
        const f = formatsList.find(x => x.format_id === fid);
        if (f) {
          if (f.ext) ext = f.ext;
          if (f.height) height = String(f.height);
          if (f.fps) fps = String(Math.round(Number(f.fps || 0)));
          if (f.abr) abr = String(Math.round(Number(f.abr || 0)));
        }
      }
    }
  } catch (e) {
    // ignore
  }

  const safeTitle = sanitizeTitleLikeYtdlp(title).trim() || 'video';

  let out = tpl
    .replace(/%\(title\)(?:\.\d+)?s/g, safeTitle)
    .replace(/%\(id\)s/g, String(id || 'id'))
    .replace(/%\(height\)sp/g, height ? `${height}p` : '')
    .replace(/%\(height\)s/g, height || '')
    .replace(/%\(fps\)\.\d+f/g, fps || '')
    .replace(/%\(fps\)s/g, fps || '')
    .replace(/%\(abr\)skbps/g, abr || '')
    .replace(/%\(abr\)dk/g, abr ? `${abr}k` : '')
    .replace(/%\(abr\)d/g, abr || '')
    .replace(/%\(abr\)s/g, abr || '')
    .replace(/%\(ext\)s/g, ext || 'mp4');

  // Any remaining field tokens (uploader, playlist, …) drop out so the
  // predicted path stays close to what yt-dlp actually writes.
  out = out.replace(/%\([^)]+\)[#0-9.+\- ]*[a-zA-Z]/g, '');
  // Drop empty placeholder groups left by missing fields: "[]" "()" "-()"
  out = out.replace(/[\s_-]*[\(\[]\s*[\)\]]/g, '');
  out = out.replace(/\s{2,}/g, ' ').trim();
  return out.replace(/\\+/g, '/');
}

export { isYoutubeUrl, getMergeOutputFormat, ensureVideoIncludesAudio, resolveOutputPath };

// ─────────────────────────────────────────────
// SET SINGLE DOWNLOAD UI VISIBLE
// ─────────────────────────────────────────────

export function setSingleDownloadUIVisible(visible) {
  const inputWrap = document.querySelector(".input-wrap");
  const controlsRow = document.querySelector(".controls-row");
  const dropEl = document.getElementById("dropZone");
  const display = visible ? "" : "none";

  if (inputWrap) inputWrap.style.display = display;
  if (controlsRow) controlsRow.style.display = display;
  if (dropEl && !visible) dropEl.style.display = "none";
  else if (dropEl && visible) {
    dropEl.style.display = "";
    dropEl.classList.remove("zone-hype");
  }
}

// ─────────────────────────────────────────────
// RESET FETCH UI
// ─────────────────────────────────────────────

export function resetFetchUI() {
  const panel = document.getElementById("qualityPanel");
  const fetchBtn = document.getElementById("fetchBtn");
  const downloadBtn = document.getElementById("downloadBtn");
  const meta = document.getElementById("videoMeta");

  panel.innerHTML = "";
  panel.classList.remove("visible");
  downloadBtn.classList.remove("visible");
  setSingleDownloadUIVisible(true);
  setIsBulkModeActive(false);
  fetchBtn.style.display = "";
  setSelectedFormatId(null);

  if (meta) {
    meta.remove();
  }

  removeSubtitlePanel();
  setSubtitleSelection(new Set());
  setSubtitlesOnlyMode(false);
  setLastFetchedUrl(null);
}

// ─────────────────────────────────────────────
// FETCH FORMATS
// ─────────────────────────────────────────────

export async function fetchFormats(url, generic = false, forceNoPlaylist = false) {
  const requestId = crypto.randomUUID();
  const proxy = getProxyValue();
  // Generic pages can hold multiple videos — always discover every one of
  // them, so skip --no-playlist for the generic extractor. Bulk/batch items
  // are always single-video URLs, so force it there regardless of the toggle.
  const noPlaylist = forceNoPlaylist || (!generic && (noPlaylistToggle?.checked ?? true));
  const socketTimeout = getSocketTimeoutValue();
  const sourceAddress = getSourceAddressValue();
  const impersonate = getImpersonateArgValue();
  const displayArgs = buildFetchDisplayArgs(url, generic, proxy, noPlaylist, socketTimeout, sourceAddress, impersonate);
  console.log("[ytdlp] fetch formats command:", formatYtdlpCommand(displayArgs));

  const sponsorblockArgs = getSponsorblockArgs();
  activeFormatFetches.add(requestId);

  const invokeFormats = (cookieArgs, netrcArgs) => invoke("get_video_formats", {
    requestId,
    url,
    generic,
    ipv4: ipv4Toggle?.checked ?? true,
    proxy,
    noPlaylist,
    socketTimeout,
    sourceAddress,
    impersonate,
    cookieArgs: cookieArgs.length ? cookieArgs : null,
    netrcArgs: netrcArgs.length ? netrcArgs : null,
    sponsorblockArgs: sponsorblockArgs.length ? sponsorblockArgs : null
  });

  // Smart auth: the first attempt runs WITHOUT cookie/netrc args so public
  // videos never touch stored credentials; they are injected only when
  // yt-dlp reports an auth-walled error (age gate, private, members-only…).
  try {
    let raw;
    try {
      raw = await invokeFormats([], []);
    } catch (err) {
      if (cancelledFormatFetches.has(requestId) || isFetchCancelledError(err)) {
        throw createFetchCancelledError();
      }
      const parsed = parseInvokeError(err);
      if (!isAuthWallErrorText(parsed.raw || parsed.message)) throw err;
      const auth = getSmartAuthArgs();
      if (!auth || auth.empty) {
        if (auth?.empty) toastSelectAuthMethod();
        throw new Error(AUTH_REQUIRED_MESSAGE);
      }
      console.warn("[auth] Content needs sign-in — retrying fetch with your selected authentication method");
      raw = await invokeFormats(auth.cookieArgs, auth.netrcArgs);
    }
    if (cancelledFormatFetches.has(requestId)) throw createFetchCancelledError();
    let data = JSON.parse(raw);
    if (generic && data && data._type === "playlist" && Array.isArray(data.entries)) {
      data = flattenGenericPlaylist(data);
    }
    setLastFetchedFormats(data.formats || null);
    setCurrentVideoId(data.id || null);

    try {
      const currentSettings = getSettingsFromUI();
      if (currentSettings && currentSettings.preset === "choose") {
        augmentFormatsWithEstimates(data.formats || [], data.duration || null);
        setLastFetchedFormats(data.formats || null);
      }
    } catch (e) {
      console.warn('Failed to augment format size estimates', e);
    }

    rememberFormatsForUrl(url, data.formats || null);

    return data;
  } catch (error) {
    if (cancelledFormatFetches.has(requestId) || isFetchCancelledError(error)) {
      throw createFetchCancelledError();
    }
    throw error;
  } finally {
    activeFormatFetches.delete(requestId);
    cancelledFormatFetches.delete(requestId);
  }
}

// Generic pages often embed MULTIPLE videos (an unorganised site can have any
// number of <video> tags). yt-dlp returns such pages as a playlist object
// ("_type": "playlist") where each entry holds its own "formats" array. We
// flatten every entry's formats into one list so the generic tab can show and
// download each video individually. Format IDs are prefixed "pl:<index>:" so
// the download step can target the right entry via --playlist-items.
function flattenGenericPlaylist(data) {
  const flat = [];
  const entries = data.entries || [];

  entries.forEach((entry, idx) => {
    const n = idx + 1;
    const title = entry.title || `Video ${n}`;
    (entry.formats || []).forEach(f => {
      flat.push({
        ...f,
        format_id: `pl:${n}:${f.format_id}`,
        _playlist_index: n,
        _entry_title: title
      });
    });
  });

  data.formats = flat;
  data._playlist = true;
  data._entry_count = entries.length;
  data.playlist_entries = entries.map((entry, idx) => {
    const n = idx + 1;
    const title = entry.title || `Video ${n}`;
    return {
      index: n,
      title,
      thumbnail: entry.thumbnail || null,
      uploader: entry.uploader || null,
      duration: entry.duration || null,
      formats: flat.filter(f => f._playlist_index === n)
    };
  });
  return data;
}

function buildFetchDisplayArgs(url, generic, proxy, noPlaylist, socketTimeout, sourceAddress, impersonate) {
  const args = [];
  if (generic) args.push("--force-generic-extractor");
  if (noPlaylist) args.push("--no-playlist");
  args.push("--no-warnings");
  if (proxy !== null && proxy !== undefined) args.push("--proxy", proxy);
  if (socketTimeout) args.push("--socket-timeout", String(socketTimeout));
  if (sourceAddress) args.push("--source-address", sourceAddress);
  if (impersonate) args.push("--impersonate", impersonate);
  args.push("-J", url);
  return args;
}

export function buildArgs(url, format, currentSettings, overrideOutput = null, opts = {}) {
  // Prefer the formats cached for THIS url — the global may already point at
  // a different video (tab switch / batch / history re-download), which used
  // to break audio pairing and --merge-output-format detection.
  const formatsPool = (url && fetchedFormatsByUrl.get(url)) || lastFetchedFormats || [];
  const args = [];

  if (currentSettings.ffmpeg_path) {
    args.push("--ffmpeg-location", currentSettings.ffmpeg_path);
  }
  if (currentSettings.aria2c_ytdlp_enabled) {
    args.push("--downloader", "aria2c");
  }

  if (sourceConfig[activeSource]?.generic) {
    args.push("--force-generic-extractor");
  }

  const proxyVal = getProxyValue();
  if (proxyVal !== null) args.push("--proxy", proxyVal);

  // Bulk/batch items are always single-video URLs — never expand a
  // playlist, even when the No Playlist toggle is off.
  if (!opts.forcePlaylist && (opts.bulk || opts.forceNoPlaylist || noPlaylistToggle?.checked)) {
    args.push("--no-playlist");
  }
  if (opts.forcePlaylist) {
    args.push("--yes-playlist");
  }

  if (currentSettings.ipv4_enabled) {
    args.push("--force-ipv4");
  }

  const socketTimeout = getSocketTimeoutValue();
  if (socketTimeout) {
    args.push("--socket-timeout", String(socketTimeout));
  }

  const sourceAddress = getSourceAddressValue();
  if (sourceAddress) {
    args.push("--source-address", sourceAddress);
  }

  const impersonate = getImpersonateArgValue();
  if (impersonate) {
    args.push("--impersonate", impersonate);
  }

  const cookieArgs = getCookieArgs();
  if (cookieArgs.length) {
    args.push(...cookieArgs);
  }

  const cookieTxtArgs = getCookieTxtArgs();
  if (cookieTxtArgs.length) {
    args.push(...cookieTxtArgs);
  }

  const netrcArgs = getNetrcArgs();
  if (netrcArgs.length) {
    args.push(...netrcArgs);
  }

  const sponsorblockArgs = getSponsorblockArgs();
  if (sponsorblockArgs.length) {
    args.push(...sponsorblockArgs);
  }

  if (currentSettings.restrict_filenames) {
    args.push("--restrict-filenames");
  }
  if (currentSettings.playlist_reverse) {
    args.push("--playlist-reverse");
  }

  if (currentSettings.thumbnail) {
    args.push("--embed-thumbnail");
  }

  // Subtitles: per-video track selection (from the Fetch page panel) wins
  // over the Advanced defaults, but only for the video that panel belongs
  // to — batch items and history re-downloads fall back to settings.
  const subApplies = !opts.forcePlaylist && url === lastFetchedUrl;
  const hasSubtitleSnapshot = typeof opts.subtitleOnly === "boolean";
  const selectedSubtitleKeys = hasSubtitleSnapshot
    ? (Array.isArray(opts.subtitleSelection) ? opts.subtitleSelection : [])
    : (subApplies ? [...subtitleSelection] : []);
  const subSelection = selectedSubtitleKeys.length
    ? selectedSubtitleKeys.map(key => {
        const i = key.indexOf("|");
        return { lang: key.slice(0, i), auto: key.slice(i + 1) === "auto" };
      })
    : null;
  const subsOnly = hasSubtitleSnapshot
    ? opts.subtitleOnly
    : subApplies && subtitlesOnlyMode;
  const subArgs = getSubtitleArgs(currentSettings, { selection: subSelection, subsOnly });
  if (subArgs.length) {
    args.push(...subArgs);
  }
  if (subsOnly) {
    args.push("--skip-download");
  }

  if (currentSettings.metadata) {
    args.push("--embed-metadata");
  }

  const speedLimit = currentSettings.speed_limit;
  if (speedLimit && Number(speedLimit) > 0) {
    args.push("--limit-rate", `${speedLimit}M`);
  }

  // User-configured output template (yt-dlp -o), resolved per media type —
  // video downloads use the Video tab's template, audio/mp3 downloads use
  // the Audio tab's. When the user sets a custom output dir it's joined with
  // the template; otherwise the template is left for the backend to place
  // inside its per-download temp folder.
  const outputTemplate = resolveFilenameTemplate(currentSettings, format);
  const isMp3Format = String(format).startsWith("mp3-");
  const template = outputTemplate ||
    (isMp3Format
      ? "%(title)s [%(id)s] [%(abr)skbps].%(ext)s"
      : "%(title)s [%(id)s] [%(height)sp].%(ext)s");

  if (isMp3Format) {
    args.push("-x", "--audio-format", "mp3");
    // Compound batch form "mp3-<code>+<format_id>" extracts the chosen audio
    // stream at the requested bitrate; a bare "mp3-<code>" keeps the original
    // best-available extraction behavior.
    const mp3Match = String(format).match(/^mp3-(\d+)(?:\+(.+))?$/);
    if (mp3Match && mp3Match[2]) {
      args.push("-f", mp3Match[2]);
      args.push("--audio-quality", mp3Match[1] === "0" ? "0" : `${mp3Match[1]}K`);
    } else {
      args.push("--audio-quality", "0");
    }
    if (currentSettings.output_dir) {
      args.push("-o", `${currentSettings.output_dir}/${template}`);
    }
  } else {
    // A playlist format id ("pl:<index>:<format>") targets a specific video
    // inside a multi-video generic page. yt-dlp needs --playlist-items <index>
    // so -f only applies to that entry, not every video on the page.
    const playlistMatch = String(format).match(/^pl:(\d+):(.+)$/);
    let formatArg = format;
    if (playlistMatch) {
      args.push("--playlist-items", playlistMatch[1]);
      formatArg = playlistMatch[2];
    }
    args.push("-f", formatArg);

    const mergeFormat = getMergeOutputFormat(format, formatsPool);
    if (mergeFormat) {
      args.push("--merge-output-format", mergeFormat);
    }

    if (currentSettings.output_dir) {
      args.push("-o", `${currentSettings.output_dir}/${template}`);
    }
  }

  if (overrideOutput) {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '-o') {
        args[i + 1] = overrideOutput;
        break;
      }
    }
  }

  args.push(url);

  if (!opts.suppressLog) {
    console.log("[ytdlp] download command:", formatYtdlpCommand(args));
    console.log("[ytdlp] config used:", getSettingsFromUI());
  }

  return args;
}

// ─────────────────────────────────────────────
// FORMAT SELECTION
// ─────────────────────────────────────────────

export function selectFormat(formatId, btn) {
  if (!formatId) return;
  document.querySelectorAll(".format-card, .quality-btn")
    .forEach(b => b.classList.remove("selected"));
  if (btn) btn.classList.add("selected");
  setSelectedFormatId(formatId);
  updateVideoMetaFormatDetails(formatId, lastFetchedFormats);
}

export function rebindQualityButtons() {
  document.querySelectorAll(".format-card[data-format-id], .quality-btn[data-format-id]")
    .forEach(btn => {
      btn.onclick = () => selectFormat(btn.dataset.formatId, btn);
    });
}

// ─────────────────────────────────────────────
// SUBTITLE TRACK PANEL
// ─────────────────────────────────────────────
// Rendered from the fetch JSON's "subtitles" (manual) and
// "automatic_captions" (auto) maps — no extra yt-dlp call. Lives OUTSIDE
// #qualityPanel because renderFormats wipes that panel's innerHTML and
// preset auto-select hides it entirely.

const SUB_LANG_NAMES = {
  en: "English", es: "Spanish", fr: "French", de: "German", it: "Italian",
  pt: "Portuguese", ja: "Japanese", ko: "Korean", zh: "Chinese", ru: "Russian",
  ar: "Arabic", hi: "Hindi", nl: "Dutch", pl: "Polish", tr: "Turkish",
  vi: "Vietnamese", th: "Thai", id: "Indonesian", sv: "Swedish", da: "Danish",
  fi: "Finnish", no: "Norwegian", he: "Hebrew", uk: "Ukrainian", cs: "Czech",
  el: "Greek", ro: "Romanian", hu: "Hungarian"
};

function langDisplayName(track) {
  if (track.name) return track.name;
  const base = String(track.lang || "").split("-")[0].toLowerCase();
  return SUB_LANG_NAMES[base] || track.lang;
}

function subTrackKey(track) {
  return `${track.lang}|${track.auto ? "auto" : "manual"}`;
}

function collectSubtitleTracks(data) {
  const tracks = [];
  const seen = new Set();
  const add = (map, auto) => {
    if (!map || typeof map !== "object") return;
    for (const [lang, fmts] of Object.entries(map)) {
      if (!lang || lang === "live_chat") continue;
      const key = `${lang}|${auto ? "auto" : "manual"}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = (Array.isArray(fmts) && fmts.find(f => f && f.name)) || null;
      tracks.push({ lang, auto, name: entry ? entry.name : "" });
    }
  };
  add(data?.subtitles, false);
  add(data?.automatic_captions, true);
  tracks.sort((a, b) => {
    if (a.auto !== b.auto) return a.auto ? 1 : -1;
    return langDisplayName(a).localeCompare(langDisplayName(b));
  });
  return tracks;
}

export function removeSubtitlePanel() {
  document.getElementById("subPanel")?.remove();
}

function buildSubtitlePanelHTML(tracks) {
  if (!tracks.length) {
    return `
      <div class="sub-panel-header">
        <h3>Subtitles</h3>
      </div>
      <div class="sub-empty">No subtitles available for this video.</div>`;
  }

  const rows = tracks.map(t => {
    const key = subTrackKey(t);
    const checked = subtitleSelection.has(key) ? "checked" : "";
    return `
      <label class="sub-row" data-sub-auto="${t.auto ? "1" : "0"}" data-sub-lang="${escHtml(t.lang.toLowerCase())}">
        <input type="checkbox" data-sub-key="${escHtml(key)}" ${checked}>
        <span class="sub-lang">${escHtml(langDisplayName(t))}</span>
        <code class="sub-code">${escHtml(t.lang)}</code>
        <span class="sub-tag${t.auto ? " sub-tag-auto" : ""}">${t.auto ? "Auto" : "Manual"}</span>
      </label>`;
  }).join("");

  return `
    <div class="sub-panel-header">
      <h3>Subtitles</h3>
      <label class="sub-only">
        <input type="checkbox" id="subOnlyCheck">
        <span>Download subtitles only</span>
      </label>
    </div>
    <div class="sub-toolbar">
      <input type="text" id="subSearch" class="sub-search" placeholder="Search languages…" autocomplete="off">
      <button type="button" class="sub-btn" id="subSelectAll">Select all</button>
      <button type="button" class="sub-btn" id="subSelectRecommended">Recommended</button>
      <button type="button" class="sub-btn" id="subClear">Clear</button>
    </div>
    <div class="sub-filters">
      <button type="button" class="sub-filter active" data-sub-filter="all">All</button>
      <button type="button" class="sub-filter" data-sub-filter="manual">Manual</button>
      <button type="button" class="sub-filter" data-sub-filter="auto">Auto-generated</button>
    </div>
    <div class="sub-list" id="subList">${rows}</div>
    <div class="sub-count" id="subCount"></div>`;
}

let _subtitleTracks = [];
let _subFilter = "all";

export function renderSubtitlePanel(data, url = null) {
  ensureSubtitleDelegation();
  removeSubtitlePanel();
  _subtitleTracks = collectSubtitleTracks(data);
  _subFilter = "all";
  setSubtitleSelection(new Set());
  setSubtitlesOnlyMode(false);
  setLastFetchedUrl(url);

  const box = document.querySelector(".download-box");
  if (!box) return;
  const el = document.createElement("div");
  el.id = "subPanel";
  el.className = "sub-panel";
  el.innerHTML = buildSubtitlePanelHTML(_subtitleTracks);
  box.appendChild(el);
  updateSubCount();
}

// Snapshot for page-switch caching — tracks + selection + subsOnly + the
// URL they belong to, so a restored panel can re-apply everything that
// innerHTML cannot serialize (checked properties, filter state).
export function getSubtitlePanelState() {
  return {
    url: lastFetchedUrl,
    tracks: _subtitleTracks.slice(),
    selection: [...subtitleSelection],
    subsOnly: subtitlesOnlyMode,
    filter: _subFilter
  };
}

export function restoreSubtitlePanelState(saved) {
  const panel = document.getElementById("subPanel");
  if (!panel) return;
  ensureSubtitleDelegation();
  if (saved) {
    if (Array.isArray(saved.tracks)) _subtitleTracks = saved.tracks;
    setSubtitleSelection(new Set(Array.isArray(saved.selection) ? saved.selection : []));
    setSubtitlesOnlyMode(!!saved.subsOnly);
    _subFilter = saved.filter || "all";
    setLastFetchedUrl(saved.url || null);
  }
  const onlyCheck = document.getElementById("subOnlyCheck");
  if (onlyCheck) onlyCheck.checked = subtitlesOnlyMode;
  document.querySelectorAll("#subPanel [data-sub-filter]").forEach(b => {
    b.classList.toggle("active", b.dataset.subFilter === _subFilter);
  });
  syncSubCheckboxes();
  refreshSubListVisibility();
  updateSubCount();
}

function syncSubCheckboxes() {
  document.querySelectorAll("#subList input[type='checkbox'][data-sub-key]").forEach(cb => {
    cb.checked = subtitleSelection.has(cb.dataset.subKey);
  });
}

function updateSubCount() {
  const el = document.getElementById("subCount");
  if (!el) return;
  const n = subtitleSelection.size;
  el.textContent = n === 0
    ? "No tracks selected — your Subtitles defaults will be used"
    : `${n} subtitle track${n === 1 ? "" : "s"} selected`;
}

function refreshSubListVisibility() {
  const q = (document.getElementById("subSearch")?.value || "").trim().toLowerCase();
  document.querySelectorAll("#subList .sub-row").forEach(row => {
    const auto = row.dataset.subAuto === "1";
    let show = true;
    if (_subFilter === "manual" && auto) show = false;
    if (_subFilter === "auto" && !auto) show = false;
    if (show && q) {
      const name = row.querySelector(".sub-lang")?.textContent || "";
      show = `${row.dataset.subLang || ""} ${name}`.toLowerCase().includes(q);
    }
    row.hidden = !show;
  });
}

function visibleSubtitleTracks() {
  return _subtitleTracks.filter(t => {
    if (_subFilter === "manual" && t.auto) return false;
    if (_subFilter === "auto" && !t.auto) return false;
    return true;
  });
}

function selectRecommendedTracks() {
  subtitleSelection.clear();
  const currentSettings = getSettingsFromUI();
  if (currentSettings.subs) {
    const source = currentSettings.sub_source || "auto";
    const pref = currentSettings.sub_lang_pref || "en";
    const extra = String(currentSettings.sub_langs_custom || "")
      .split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
    _subtitleTracks.forEach(t => {
      const sourceOk = source === "both" ||
        (source === "auto" && t.auto) ||
        (source === "manual" && !t.auto);
      if (!sourceOk) return;
      const base = t.lang.toLowerCase();
      let langOk;
      if (pref === "all") langOk = true;
      else if (pref === "en_selected") langOk = base.startsWith("en") || extra.includes(base);
      else langOk = base.startsWith("en");
      if (langOk) subtitleSelection.add(subTrackKey(t));
    });
  }
  syncSubCheckboxes();
  updateSubCount();
}

// Document-level delegation, bound once — survives the panel's HTML being
// cached and restored by saveCurrentSourceState / restoreSourceState.
let _subDelegationBound = false;
function ensureSubtitleDelegation() {
  if (_subDelegationBound) return;
  _subDelegationBound = true;

  document.addEventListener("change", (e) => {
    const t = e.target;
    if (!(t instanceof HTMLElement)) return;
    if (t.matches("#subList input[type='checkbox'][data-sub-key]")) {
      const key = t.dataset.subKey;
      if (t.checked) subtitleSelection.add(key);
      else subtitleSelection.delete(key);
      updateSubCount();
      return;
    }
    if (t.id === "subOnlyCheck") {
      setSubtitlesOnlyMode(t.checked);
    }
  });

  document.addEventListener("input", (e) => {
    const t = e.target;
    if (t instanceof HTMLElement && t.id === "subSearch") {
      refreshSubListVisibility();
    }
  });

  document.addEventListener("click", (e) => {
    const t = e.target;
    if (!(t instanceof HTMLElement) || !t.closest("#subPanel")) return;

    const filterBtn = t.closest("[data-sub-filter]");
    if (filterBtn) {
      _subFilter = filterBtn.dataset.subFilter;
      document.querySelectorAll("#subPanel [data-sub-filter]").forEach(b => {
        b.classList.toggle("active", b === filterBtn);
      });
      refreshSubListVisibility();
      return;
    }
    if (t.closest("#subSelectAll")) {
      visibleSubtitleTracks().forEach(track => subtitleSelection.add(subTrackKey(track)));
      syncSubCheckboxes();
      updateSubCount();
      return;
    }
    if (t.closest("#subSelectRecommended")) {
      selectRecommendedTracks();
      return;
    }
    if (t.closest("#subClear")) {
      subtitleSelection.clear();
      syncSubCheckboxes();
      updateSubCount();
    }
  });
}

ensureSubtitleDelegation();

export function getSelectedFormatDetails(formatId, formats) {
  if (!formatId || !formats?.length) return null;
  const ids = String(formatId).split("+");
  const resolved = ids
    .map(id => formats.find(f => f.format_id === id))
    .filter(Boolean);
  if (!resolved.length) return null;

  let videoFormat = resolved.find(f => Number(f.height || 0) > 0);
  let audioFormat = resolved.find(
    f => Number(f.abr || 0) > 0 && (!videoFormat || f.format_id !== videoFormat.format_id)
  );

  // Auto-pair best audio for display (codec/bitrate info) when only a video format is selected
  if (videoFormat && !audioFormat) {
    audioFormat = findBestAudioFormat(formats);
  }

  const sizeBytes = resolved.reduce((sum, f) => sum + Number(f.filesize || f.filesize_approx || f._estimated_filesize || 0), 0);
  const explicitAudio = ids.length > 1;
  let audioSizeBytes = 0;
  // Video-only selection: add the auto-paired best-audio size so the
  // displayed total is the final muxed file (video + audio). Explicit
  // "video+audio" IDs already include audio in sizeBytes, and progressive
  // single formats already contain their own audio.
  const videoOnlySelected = videoFormat && (videoFormat.acodec === "none" || !videoFormat.acodec);
  if (videoOnlySelected && !explicitAudio && audioFormat) {
    audioSizeBytes = Number(audioFormat.filesize || audioFormat.filesize_approx || audioFormat._estimated_filesize || 0);
  }
  const totalSizeBytes = sizeBytes + audioSizeBytes;
  const sizeLabel = totalSizeBytes ? formatFileSizeLabel(totalSizeBytes) : "";
  let qualityLabel = "";
  let codecLabel = "";
  let formatLabel = "";

  if (videoFormat) {
    qualityLabel = `${videoFormat.height || ""}p`.trim();
    codecLabel = videoFormat.vcodec ? videoFormat.vcodec.toUpperCase() : "";
    formatLabel = videoFormat.ext ? videoFormat.ext.toUpperCase() : "";
  }

  if (audioFormat) {
    const audioCodec = audioFormat.acodec ? audioFormat.acodec.toUpperCase() : "";
    const audioAbr = Math.round(Number(audioFormat.abr || 0));
    codecLabel = codecLabel
      ? `${codecLabel} + ${audioCodec}${audioAbr > 0 ? ` (${audioAbr} kbps)` : ""}`
      : `${audioCodec}${audioAbr > 0 ? ` (${audioAbr} kbps)` : ""}`;
    if (!formatLabel) {
      formatLabel = audioFormat.ext ? audioFormat.ext.toUpperCase() : "";
    }
    if (!qualityLabel) {
      qualityLabel = audioAbr > 0 ? `${audioAbr} kbps` : "";
    }
  }

  if (!qualityLabel && resolved[0]) {
    qualityLabel = resolved[0].format || "";
  }

  if (!codecLabel && resolved[0]) {
    codecLabel = resolved[0].format ? resolved[0].format.toUpperCase() : "";
  }

  return { qualityLabel, sizeLabel, codecLabel, formatLabel, sizeBytes: totalSizeBytes, hasAudio: !!audioFormat };
}

export function updateVideoMetaFormatDetails(formatId, formats) {
  const meta = document.getElementById("videoMeta");
  if (!meta) return;

  let details = meta.querySelector(".video-meta-details");
  if (!details) {
    details = document.createElement("div");
    details.className = "video-meta-details";
    const info = meta.querySelector(".video-info");
    if (info) {
      info.appendChild(details);
    } else {
      meta.appendChild(details);
    }
  }

  if (!formatId) {
    details.textContent = "";
    details.style.display = "none";
    return;
  }

  let selected = getSelectedFormatDetails(formatId, formats || lastFetchedFormats || []);
  if (!selected || (!selected.qualityLabel && !selected.sizeLabel && !selected.codecLabel)) {
    details.textContent = "";
    details.style.display = "none";
    return;
  }

  // sizeLabel already contains the final (video+audio) size — see
  // getSelectedFormatDetails.

  const parts = [
    { value: selected.qualityLabel },
    { value: selected.codecLabel },
    { value: selected.sizeLabel, estimatedSize: true }
  ].filter(part => part.value);
  details.replaceChildren();
  parts.forEach((part, index) => {
    if (index) details.appendChild(document.createTextNode(" \u2022 "));
    const value = document.createElement("span");
    value.textContent = part.value;
    if (part.estimatedSize) {
      value.className = "video-meta-estimated-size";
      const info = document.createElement("span");
      info.className = "size-estimate-tooltip";
      info.dataset.tooltip = ESTIMATED_TOTAL_SIZE_TOOLTIP;
      info.setAttribute("aria-label", ESTIMATED_TOTAL_SIZE_TOOLTIP);
      info.tabIndex = 0;
      info.textContent = "i";
      value.appendChild(info);
    }
    details.appendChild(value);
  });
  details.style.display = "block";
}

function findBestAudioFormat(formats) {
  // Prefer yt-dlp's default-language track, then the highest bitrate.
  const audioFormats = formats.filter(f =>
    (f.vcodec === "none" || !f.vcodec) &&
    f.acodec && f.acodec !== "none" &&
    Number(f.abr || 0) > 0
  );
  if (!audioFormats.length) return null;
  audioFormats.sort(compareAudioFormats);
  return audioFormats[0];
}

// Attempt to augment formats with estimated filesize metadata when the
// original response lacks filesize information. Estimates are based on any
// available filesize, abr (kbps) and duration. For video-only streams we
// prefer pairing with a best-fit audio stream (≈192 kbps) and summing sizes.
function augmentFormatsWithEstimates(formats, durationSeconds) {
  if (!formats || !formats.length) return;
  const dur = Number(durationSeconds || 0);

  for (const f of formats) {
    try {
      const hasSize = Number(f.filesize || f.filesize_approx || 0) > 0;
      if (hasSize) continue;

      let est = 0;

      // If this is an audio-only format, try estimate from abr and duration
      if ((f.vcodec === "none" || !f.vcodec) && f.acodec && Number(f.abr || 0) > 0 && dur > 0) {
        est = Math.round(dur * Number(f.abr || 0) * 125); // kbps -> bytes/sec: kbps*125
      }

      // If video has tbr (total bitrate) and duration, estimate
      if (est === 0 && dur > 0 && (f.tbr || f.bitrate)) {
        const tbr = Number(f.tbr || f.bitrate || 0);
        if (tbr > 0) est = Math.round(dur * tbr * 125);
      }

      // For video-only streams, try pairing with a good audio stream
      if ((f.vcodec && f.vcodec !== "none") && (f.acodec === "none" || !f.acodec)) {
        const audio = findBestAudioFormat(formats);
        if (audio) {
          let audioBytes = Number(audio.filesize || audio.filesize_approx || 0);
          if (!audioBytes && dur > 0 && Number(audio.abr || 0) > 0) {
            audioBytes = Math.round(dur * Number(audio.abr || 0) * 125);
          }
          if (audioBytes > 0) est = (est || 0) + audioBytes;
        }
      }

      if (est > 0) {
        f._estimated_filesize = est;
      }
    } catch (e) {
      // non-fatal; continue
      console.warn('estimate failed for format', f.format_id, e);
    }
  }
}

// ─────────────────────────────────────────────
// PRESETS
// ─────────────────────────────────────────────

export function getPresetDescription(preset, customPresets = []) {
  const builtIn = {
    best_mp4: 'Downloads the highest available MP4 video up to 8K with the best compatible audio.',
    best_audio: 'Downloads the highest-quality audio available and converts it if required.',
    smallest: 'Downloads the lowest available video and audio to minimize file size.'
  };
  if (!preset || preset === 'choose') {
    return 'Choose a preset to see a full description.';
  }
  if (builtIn[preset]) {
    return builtIn[preset];
  }
  if (preset.startsWith('custom:')) {
    const key = preset.substring('custom:'.length);
    const cp = customPresets.find(p => p.key === key);
    if (!cp) return 'Custom preset not found.';
    const details = [];
    if (cp.format) details.push(cp.format.toUpperCase());
    if (cp.quality) details.push(cp.quality);
    if (cp.bitrate) details.push(cp.bitrate === 'Max' ? 'Max bitrate' : `${cp.bitrate} kbps`);
    return `Custom preset: ${details.filter(Boolean).join(' \u2022 ')}.`;
  }
  return 'Choose a preset to see a full description.';
}

export function chooseFormatForPreset(formats, preset, customPresets = []) {
  if (!preset || preset === "choose") return null;

  const byId = new Map((formats || []).map(f => [f.format_id, f]));

  const pickBestAudio = (maxAbr = Infinity) => {
    const audioOnly = formats.filter(f => (f.vcodec === "none" || !f.height) && Number(f.abr || 0) > 0);
    const candidates = maxAbr === Infinity ? audioOnly : audioOnly.filter(f => Number(f.abr || 0) <= maxAbr);
    const sorted = (candidates.length ? candidates : audioOnly).sort(compareAudioFormats);
    return sorted[0];
  };

  const pickBestVideoMp4 = (maxHeight = Infinity) => {
    const vids = formats.filter(f => (f.height || 0) > 0 && f.ext === "mp4").sort((a, b) => Number(b.height || 0) - Number(a.height || 0));
    if (!vids.length) return null;
    const under = vids.filter(f => Number(f.height || 0) <= maxHeight);
    if (under.length) return under[0];
    return vids[0];
  };

  const pickSmallestCombined = () => {
    const both = formats.filter(f => (f.vcodec && f.vcodec !== "none") && (f.acodec && f.acodec !== "none") && (Number(f.filesize || f.filesize_approx || 0) > 0));
    if (both.length) return both.sort((a, b) => Number(a.filesize || a.filesize_approx || 0) - Number(b.filesize || b.filesize_approx || 0))[0];
    const any = formats.filter(f => Number(f.filesize || f.filesize_approx || 0) > 0);
    if (any.length) return any.sort((a, b) => Number(a.filesize || a.filesize_approx || 0) - Number(b.filesize || b.filesize_approx || 0))[0];
    return null;
  };

  if (preset === "best_mp4") {
    const v = pickBestVideoMp4();
    const a = pickBestAudio();
    if (v && a) return `${v.format_id}+${a.format_id}`;
    if (v) return v.format_id;
    return "best[ext=mp4]";
  }

  if (preset === "best_audio") {
    const a = pickBestAudio();
    if (a) return a.format_id;
    return "bestaudio";
  }

  if (preset === "smallest") {
    const s = pickSmallestCombined();
    if (s) return s.format_id;
    return "worst";
  }

  if (preset && preset.startsWith("custom:")) {
    const key = preset.substring("custom:".length);
    const cp = customPresets.find(p => p.key === key);
    if (!cp) return null;
    const fmt = (cp.format || "MP4").toLowerCase();
    if (fmt === "mp3" || fmt === "m4a") {
      const maxAbr = Number(cp.bitrate) || Infinity;
      const a = pickBestAudio(maxAbr);
      if (a) return a.format_id;
      return "bestaudio";
    }
    if (fmt === "mp4" || fmt === "webm") {
      const maxH = cp.quality === "8k" ? 4320 : (cp.quality === "4k" ? 2160 : (cp.quality === "2k" ? 1440 : (cp.quality === "1080p" ? 1080 : (cp.quality === "720p" ? 720 : (cp.quality === "lowest" ? 0 : Infinity)))));
      const v = formats.filter(f => (f.height || 0) > 0 && f.ext === fmt).sort((a, b) => Number(b.height || 0) - Number(a.height || 0)).find(f => Number(f.height || 0) <= Math.max(1, maxH));
      const a = pickBestAudio(Number(cp.bitrate) || Infinity);
      if (v && a) return `${v.format_id}+${a.format_id}`;
      if (v) return v.format_id;
      return `best[ext=${fmt}]`;
    }
  }

  return null;
}

// ─────────────────────────────────────────────
// RENDER FORMATS
// ─────────────────────────────────────────────

export function renderFormats(formats) {
  const panel = document.getElementById("qualityPanel");
  panel.innerHTML = "";
  panel.classList.add("visible");

  const mp4Formats = formats.filter(f =>
    f.ext === "mp4" &&
    f.vcodec !== "none" &&
    Number(f.height || 0) > 0 &&
    Number(f.height || 0) <= SINGLE_VIDEO_MAX_RES
  );

  const webmFormats = formats.filter(f =>
    f.ext === "webm" &&
    f.vcodec !== "none" &&
    Number(f.height || 0) > 0 &&
    Number(f.height || 0) <= SINGLE_VIDEO_MAX_RES
  );

  const audioFormats = formats.filter(f =>
    f.vcodec === "none" &&
    f.acodec !== "none" &&
    Number(f.abr || 0) > 0
  );

  createFormatGroup("MP4", mp4Formats);
  createFormatGroup("WEBM", webmFormats);
  createAudioFormatGroup("Audio", audioFormats);

  const defaultBtn = panel.querySelector(
    '.quality-btn[data-format-id]:not(.disabled)[data-height="1080"], .quality-btn[data-format-id]:not(.disabled)'
  );
  if (defaultBtn?.dataset.formatId) {
    selectFormat(defaultBtn.dataset.formatId, defaultBtn);
  }
}

function createFormatGroup(title, formats) {
  if (!formats.length) return;
  const panel = document.getElementById("qualityPanel");
  const group = document.createElement("div");
  group.className = "quality-group";
  group.innerHTML = `<h3>${title}</h3>`;

  const buttons = document.createElement("div");
  buttons.className = "quality-group-buttons";

  const formatsByHeight = new Map();
  formats.forEach(format => {
    const height = Number(format.height || 0);
    const current = formatsByHeight.get(height);
    const currentSize = Number(current?.filesize || current?.filesize_approx || current?._estimated_filesize || 0);
    const candidateSize = Number(format.filesize || format.filesize_approx || format._estimated_filesize || 0);
    if (!current || candidateSize > currentSize) formatsByHeight.set(height, format);
  });

  [...formatsByHeight.entries()]
    .sort(([heightA], [heightB]) => heightB - heightA)
    .forEach(([height, found]) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "quality-btn";
      btn.dataset.formatId = found.format_id || "";
      btn.dataset.height = String(height);

      const size = Number(found.filesize || found.filesize_approx || found._estimated_filesize || 0);
      const sizeLabel = size ? formatBatchBytes(size) : "";
      const qualityLabel = `${height}p`;
      btn.innerHTML = sizeLabel
        ? `<span class="quality-btn-label">${qualityLabel}</span><span class="quality-btn-delimiter"> </span><span class="quality-btn-size">${escHtml(sizeLabel)}</span>`
        : qualityLabel;
      btn.setAttribute("aria-label", `${qualityLabel}${sizeLabel ? `, ${sizeLabel}. Estimated download size; not the final file size.` : ""}`);
      btn.onclick = () => selectFormat(found.format_id, btn);
      buttons.appendChild(btn);
    });

  group.appendChild(buttons);
  panel.appendChild(group);
}

function createAudioFormatGroup(title, formats) {
  if (!formats.length) return;
  const panel = document.getElementById("qualityPanel");
  const group = document.createElement("div");
  group.className = "quality-group";
  group.innerHTML = `<h3>${title}</h3>`;

  const buttons = document.createElement("div");
  buttons.className = "quality-group-buttons";

  const formatsByBitrate = new Map();
  formats.forEach(format => {
    const bitrate = Math.round(Number(format.abr || 0));
    if (!(bitrate > 0)) return;
    const current = formatsByBitrate.get(bitrate);
    const currentSize = Number(current?.filesize || current?.filesize_approx || current?._estimated_filesize || 0);
    const candidateSize = Number(format.filesize || format.filesize_approx || format._estimated_filesize || 0);
    const preference = current ? compareAudioFormats(format, current) : -1;
    if (!current || preference < 0 || (preference === 0 && candidateSize > currentSize)) {
      formatsByBitrate.set(bitrate, format);
    }
  });

  let lastDisplayedBitrate = Infinity;
  [...formatsByBitrate.entries()]
    .sort(([bitrateA], [bitrateB]) => bitrateB - bitrateA)
    .forEach(([bitrate, found]) => {
      if (lastDisplayedBitrate - bitrate < 5) return;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "quality-btn";
      btn.dataset.formatId = found.format_id;
      const bitrateLabel = `${bitrate} kbps`;
      const size = Number(found.filesize || found.filesize_approx || found._estimated_filesize || 0);
      const sizeLabel = size ? formatBatchBytes(size) : "";
      btn.innerHTML = sizeLabel
        ? `<span class="quality-btn-label">${bitrateLabel}</span><span class="quality-btn-delimiter"> </span><span class="quality-btn-size">${escHtml(sizeLabel)}</span>`
        : bitrateLabel;
      btn.setAttribute("aria-label", `${bitrateLabel}${sizeLabel ? `, ${sizeLabel}. Estimated download size; not the final file size.` : ""}`);
      btn.onclick = () => selectFormat(found.format_id, btn);
      buttons.appendChild(btn);
      lastDisplayedBitrate = bitrate;
    });

  if (!buttons.children.length) return;
  group.appendChild(buttons);
  panel.appendChild(group);
}

// ─────────────────────────────────────────────
// VIDEO META
// ─────────────────────────────────────────────

const ESTIMATED_TOTAL_SIZE_TOOLTIP = "Estimated total for the selected video and audio streams; the final file size may differ.";

export function showVideoMetaSkeleton() {
  let meta = document.getElementById("videoMeta");
  if (!meta) {
    meta = document.createElement("div");
    meta.id = "videoMeta";
    document.querySelector(".download-box")?.prepend(meta);
  }

  meta.className = "video-meta video-meta-skeleton";
  meta.setAttribute("role", "status");
  meta.setAttribute("aria-label", "Loading video metadata");
  meta.setAttribute("aria-busy", "true");
  meta.innerHTML = `
    <div class="video-meta-summary">
      <div class="video-meta-skeleton-block video-meta-skeleton-thumb"></div>
      <div class="video-info">
        <div class="video-meta-skeleton-block video-meta-skeleton-title"></div>
        <div class="video-meta-skeleton-block video-meta-skeleton-author"></div>
        <div class="video-meta-skeleton-block video-meta-skeleton-details"></div>
      </div>
    </div>
  `;
}

export function clearVideoMetaSkeleton() {
  const meta = document.getElementById("videoMeta");
  if (meta?.classList.contains("video-meta-skeleton")) meta.remove();
}

function formatMetadataCount(value) {
  if (value == null || value === "") return "";
  const count = Number(value);
  if (!Number.isFinite(count) || count < 0) return "";
  return new Intl.NumberFormat(undefined, {
    notation: "compact",
    maximumFractionDigits: 1
  }).format(count);
}

function formatMetadataDuration(data) {
  if (data.duration_string) return String(data.duration_string);
  if (data.duration == null || data.duration === "") return "";
  const seconds = Number(data.duration);
  if (!Number.isFinite(seconds) || seconds < 0) return "";

  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainder = total % 60;
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`
    : `${minutes}:${String(remainder).padStart(2, "0")}`;
}

function getSafeMetadataUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}

function formatChapterTime(value) {
  const total = Math.floor(value);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours
    ? `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function getVideoChapters(data) {
  if (!Array.isArray(data.chapters)) return [];
  const duration = Number(data.duration);
  const chapters = data.chapters
    .map((chapter, index) => ({
      start: chapter?.start_time == null || chapter.start_time === "" ? NaN : Number(chapter.start_time),
      end: chapter?.end_time == null || chapter.end_time === "" ? NaN : Number(chapter.end_time),
      title: typeof chapter?.title === "string" && chapter.title.trim()
        ? chapter.title.trim()
        : `Chapter ${index + 1}`
    }))
    .filter(chapter => Number.isFinite(chapter.start) && chapter.start >= 0)
    .sort((a, b) => a.start - b.start);

  return chapters.map((chapter, index) => {
    const nextStart = chapters.slice(index + 1).find(next => next.start > chapter.start)?.start;
    const end = Number.isFinite(chapter.end) && chapter.end > chapter.start
      ? chapter.end
      : Number.isFinite(nextStart)
        ? nextStart
        : Number.isFinite(duration) && duration > chapter.start
          ? duration
          : null;
    return { ...chapter, end };
  });
}

function getVideoMetadataText(meta) {
  const lines = [];
  const title = meta.querySelector(".video-title")?.textContent?.trim();
  if (title) lines.push(`Title: ${title}`);

  meta.querySelectorAll(".video-meta-fact").forEach(row => {
    const label = row.querySelector(".video-meta-fact-label")?.textContent?.trim();
    const value = row.querySelector(".video-meta-fact-value")?.textContent?.trim();
    if (label && value) lines.push(`${label}: ${value}`);
  });

  meta.querySelectorAll(".video-meta-stat").forEach(stat => {
    const label = stat.querySelector(".video-meta-stat-label")?.textContent?.trim();
    const value = stat.querySelector("strong")?.textContent?.trim();
    if (label && value) lines.push(`${label}: ${value}`);
  });

  const description = meta.querySelector(".video-meta-description-text")?.textContent?.trim();
  if (description) lines.push("", "Description:", description);
  const chapters = [...meta.querySelectorAll(".video-meta-chapter")].map(chapter => {
    const range = chapter.querySelector(".video-meta-chapter-time")?.textContent?.trim();
    const title = chapter.querySelector(".video-meta-chapter-title")?.textContent?.trim();
    return title ? `${range ? `${range} ` : ""}${title}` : "";
  }).filter(Boolean);
  if (chapters.length) lines.push("", "Chapters:", ...chapters);
  return `${lines.join("\n").trimEnd()}\n`;
}

document.addEventListener("click", event => {
  const target = event.target instanceof Element ? event.target : null;
  const exportButton = target?.closest(".video-meta-save-btn");
  if (exportButton) {
    event.preventDefault();
    const meta = exportButton.closest(".video-meta");
    if (!meta) return;
    const suggestedName = meta.querySelector(".video-title")?.textContent?.trim() || "video-metadata";
    invoke("save_video_metadata_text", {
      suggestedName,
      content: getVideoMetadataText(meta)
    }).then(saved => {
      if (saved) showToast("Video metadata saved as TXT.");
    }).catch(error => {
      console.error("Could not save video metadata:", error);
      showToast(`Could not save video metadata: ${error?.message || String(error)}`, "error");
    });
    return;
  }

  const toggle = target?.closest(".video-meta-toggle");
  if (toggle) {
    const meta = toggle.closest(".video-meta");
    const expanded = meta?.querySelector(".video-meta-expanded");
    if (!meta || !expanded) return;
    const isExpanded = !expanded.hidden;
    expanded.hidden = isExpanded;
    meta.classList.toggle("expanded", !isExpanded);
    toggle.setAttribute("aria-expanded", String(!isExpanded));
    toggle.setAttribute("aria-label", isExpanded ? "Show video metadata" : "Hide video metadata");
    return;
  }

  const link = target?.closest(".video-meta-link");
  if (link) {
    event.preventDefault();
    invoke("open_url", { url: link.href }).catch(error => {
      console.error("Could not open video link:", error);
      showToast("Could not open the video link.", "error");
    });
  }
});

export function renderVideoMeta(data) {
  let meta = document.getElementById("videoMeta");

  if (!meta) {
    meta = document.createElement("div");
    meta.id = "videoMeta";
    meta.className = "video-meta";
    document.querySelector(".download-box")?.prepend(meta);
  }
  meta.className = "video-meta";
  meta.removeAttribute("role");
  meta.removeAttribute("aria-label");
  meta.removeAttribute("aria-busy");

  const title = data.title || "Unknown Title";
  const thumb = getSafeMetadataUrl(data.thumbnail || "");
  const uploader = data.uploader || data.channel || data.creator || "";
  const webpageUrl = getSafeMetadataUrl(data.webpage_url || data.original_url || "");

  setCurrentVideoTitle(title);

  const summary = document.createElement("div");
  summary.className = "video-meta-summary";
  if (thumb) {
    const image = document.createElement("img");
    image.src = thumb;
    image.alt = "";
    image.className = "video-thumb";
    summary.appendChild(image);
  }

  const info = document.createElement("div");
  info.className = "video-info";
  const titleEl = document.createElement("div");
  titleEl.className = "video-title";
  titleEl.textContent = title;
  info.appendChild(titleEl);
  if (uploader) {
    const authorEl = document.createElement("div");
    authorEl.className = "video-author";
    authorEl.textContent = uploader;
    info.appendChild(authorEl);
  }
  summary.appendChild(info);

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "video-meta-toggle";
  toggle.setAttribute("aria-label", "Show video metadata");
  toggle.setAttribute("aria-expanded", "false");
  toggle.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 7 5 5 5-5"/></svg>';
  summary.appendChild(toggle);

  const expanded = document.createElement("div");
  expanded.className = "video-meta-expanded";
  expanded.hidden = true;

  const appendFact = (label, value) => {
    if (!value) return;
    const row = document.createElement("div");
    row.className = "video-meta-fact";
    const name = document.createElement("span");
    name.className = "video-meta-fact-label";
    name.textContent = label;
    const content = document.createElement("span");
    content.className = "video-meta-fact-value";
    content.textContent = value;
    row.append(name, content);
    expanded.appendChild(row);
  };

  appendFact("Uploader", uploader);
  appendFact("Extractor", data.extractor_key || data.extractor || "");
  if (webpageUrl) {
    const row = document.createElement("div");
    row.className = "video-meta-fact";
    const name = document.createElement("span");
    name.className = "video-meta-fact-label";
    name.textContent = "Link";
    const link = document.createElement("a");
    link.className = "video-meta-fact-value video-meta-link";
    link.href = webpageUrl;
    link.textContent = webpageUrl;
    row.append(name, link);
    expanded.appendChild(row);
  }

  const stats = [
    ["Views", formatMetadataCount(data.view_count), "views.svg"],
    ["Likes", formatMetadataCount(data.like_count), "likes.svg"],
    ["Comments", formatMetadataCount(data.comment_count), "comment.svg"],
    ["Duration", formatMetadataDuration(data), "duration.svg"]
  ].filter(([, value]) => value);
  if (stats.length) {
    const statGrid = document.createElement("div");
    statGrid.className = "video-meta-stats";
    stats.forEach(([label, value, iconName]) => {
      const stat = document.createElement("div");
      stat.className = "video-meta-stat";
      const statLabel = document.createElement("span");
      statLabel.className = "video-meta-stat-label";
      statLabel.textContent = label;
      const statValue = document.createElement("strong");
      statValue.textContent = value;
      const valueRow = document.createElement("span");
      valueRow.className = "video-meta-stat-value";
      const icon = document.createElement("img");
      icon.className = "video-meta-stat-icon";
      icon.src = `./icons/${iconName}`;
      icon.alt = "";
      icon.setAttribute("aria-hidden", "true");
      valueRow.append(icon, statValue);
      stat.append(statLabel, valueRow);
      statGrid.appendChild(stat);
    });
    expanded.appendChild(statGrid);
  }

  if (data.description) {
    const description = document.createElement("div");
    description.className = "video-meta-description";
    const descriptionLabel = document.createElement("span");
    descriptionLabel.className = "video-meta-fact-label";
    descriptionLabel.textContent = "Description";
    const descriptionText = document.createElement("div");
    descriptionText.className = "video-meta-description-text";
    descriptionText.textContent = data.description;
    description.append(descriptionLabel, descriptionText);
    expanded.appendChild(description);
  }

  const chapters = getVideoChapters(data);
  if (chapters.length) {
    const section = document.createElement("section");
    section.className = "video-meta-chapters";
    section.setAttribute("aria-label", "Video chapters");

    const header = document.createElement("div");
    header.className = "video-meta-chapters-header";
    const heading = document.createElement("span");
    heading.textContent = "Chapters";
    const count = document.createElement("span");
    count.className = "video-meta-chapters-count";
    count.textContent = String(chapters.length);
    header.append(heading, count);
    section.appendChild(header);

    const scroll = document.createElement("div");
    scroll.className = "video-meta-chapters-scroll";
    const track = document.createElement("div");
    track.className = "video-meta-chapters-track";

    chapters.forEach(chapter => {
      const item = document.createElement("div");
      item.className = "video-meta-chapter";
      const duration = chapter.end == null ? null : chapter.end - chapter.start;
      const textWidth = 72 + chapter.title.length * 5.2;
      const timeWidth = duration == null ? 120 : duration * 2.1;
      const width = Math.round(Math.max(120, Math.min(280, Math.max(textWidth, timeWidth))));
      item.style.setProperty("--chapter-width", `${width}px`);

      const time = document.createElement("span");
      time.className = "video-meta-chapter-time";
      time.textContent = chapter.end == null
        ? formatChapterTime(chapter.start)
        : `${formatChapterTime(chapter.start)} - ${formatChapterTime(chapter.end)}`;

      const marker = document.createElement("span");
      marker.className = "video-meta-chapter-marker";
      marker.setAttribute("aria-hidden", "true");

      const chip = document.createElement("div");
      chip.className = "video-meta-chapter-chip";
      const chapterTitle = document.createElement("span");
      chapterTitle.className = "video-meta-chapter-title";
      chapterTitle.textContent = chapter.title;
      chip.appendChild(chapterTitle);
      if (duration != null) {
        const chapterDuration = document.createElement("span");
        chapterDuration.className = "video-meta-chapter-duration";
        chapterDuration.textContent = formatChapterTime(duration);
        chip.appendChild(chapterDuration);
      }

      item.append(time, marker, chip);
      track.appendChild(item);
    });

    scroll.appendChild(track);
    section.append(header, scroll);
    expanded.appendChild(section);
  }

  if (expanded.childElementCount > 0) {
    const actions = document.createElement("div");
    actions.className = "video-meta-actions";
    const saveButton = document.createElement("button");
    saveButton.type = "button";
    saveButton.className = "video-meta-save-btn";
    saveButton.textContent = "Save as TXT";
    saveButton.setAttribute("aria-label", "Save video metadata and description as a text file");
    actions.appendChild(saveButton);
    expanded.prepend(actions);
  }

  toggle.hidden = expanded.childElementCount === 0;
  meta.classList.remove("expanded");
  meta.replaceChildren(summary, expanded);

  updateVideoMetaFormatDetails(window.selectedFormatId, data.formats || []);
}
