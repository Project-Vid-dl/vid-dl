// ─────────────────────────────────────────────
// FILE NAMING (per-type filename templates)
// ─────────────────────────────────────────────
// Advanced Settings → Download → File Naming. Separate yt-dlp output
// templates for video vs audio downloads, plus --restrict-filenames and
// --playlist-reverse toggles and a live example preview.

const VIDEO_DEFAULT_TEMPLATE = "%(title)s [%(id)s] [%(height)sp].%(ext)s";
const AUDIO_DEFAULT_TEMPLATE = "%(title)s [%(id)s] [%(abr)skbps].%(ext)s";

// Longest-pattern-first so %(height)sp beats %(height)s, %(abr)skbps beats
// %(abr)s, etc. %(ext)s is filled per media type at replacement time.
const PREVIEW_TOKENS = [
  ["%(title).200s", "Sample Video"],
  ["%(title)s", "Sample Video"],
  ["%(id)s", "dzX4vP9aQwE"],
  ["%(height)sp", "1080p"],
  ["%(height)s", "1080"],
  ["%(fps).0f", "30"],
  ["%(fps)s", "30"],
  ["%(abr)skbps", "320kbps"],
  ["%(abr)dk", "320k"],
  ["%(abr)d", "320"],
  ["%(abr)s", "320"],
  ["%(ext)s", null], // per-type
  ["%(uploader)s", "Channel Name"],
  ["%(playlist_index)s", "1"],
  ["%(playlist)s", "My Playlist"],
  ["%(artist)s", "Artist"],
  ["%(album)s", "Album"],
  ["%(track_number)s", "1"],
  ["%(track)s", "1"],
  ["%(channel)s", "Sample Channel"],
  ["%(upload_date)s", "20260101"],
  ["%(duration_string)s", "12:34"],
  ["%(view_count)s", "1284531"],
  ["%(webpage_url)s", "https://youtu.be/dzX4vP9aQwE"],
  ["%(resolution)s", "1920x1080"],
  ["%(chapter)s", "Intro"],
  ["%(series)s", "Sample Series"],
  ["%(season_number)s", "1"],
  ["%(episode_number)s", "3"]
];

export function previewFilename(template, isAudio) {
  let out = String(template || "");
  for (const [pat, val] of PREVIEW_TOKENS) {
    const replacement = pat === "%(ext)s" ? (isAudio ? "mp3" : "mp4") : val;
    out = out.split(pat).join(replacement);
  }
  // Strip any leftover field tokens (%(field)FLAGSx) so odd templates
  // still render something sensible.
  out = out.replace(/%\([^)]+\)[#0-9.+ -]*[a-zA-Z]/g, "");
  return out.replace(/\/+$/, "").replace(/\s{2,}/g, " ").trim();
}

let _onChange = () => {};
let _updateExample = null;

export function initFileNamingUI({ onChange } = {}) {
  _onChange = onChange || (() => {});

  const tabs = document.querySelectorAll(".fn-type-tab");
  if (!tabs.length) return;

  const videoPanel = document.getElementById("fnPanelVideo");
  const audioPanel = document.getElementById("fnPanelAudio");
  const videoPreset = document.getElementById("videoPresetSelect");
  const audioPreset = document.getElementById("audioPresetSelect");
  const videoInput = document.getElementById("videoTemplateInput");
  const audioInput = document.getElementById("audioTemplateInput");
  const exampleEl = document.getElementById("fnExampleOutput");

  const parts = (type) => type === "audio"
    ? { preset: audioPreset, input: audioInput, panel: audioPanel }
    : { preset: videoPreset, input: videoInput, panel: videoPanel };

  const activeType = () =>
    document.querySelector(".fn-type-tab.active")?.dataset.fnType || "video";

  function syncPresetState(type) {
    const { preset, input } = parts(type);
    if (!preset || !input) return;
    const isCustom = preset.value === "__custom__";
    input.disabled = !isCustom;
    input.closest(".setting-row")?.classList.toggle("setting-row--disabled", !isCustom);
    if (!isCustom && preset.value) input.value = preset.value;
  }

  function updateExample() {
    if (!exampleEl) return;
    const type = activeType();
    const { input } = parts(type);
    let sample = previewFilename((input?.value || "").trim(), type === "audio");
    if (document.getElementById("restrictFilenamesToggle")?.checked) {
      sample = sample.replace(/ /g, "_");
    }
    const code = exampleEl.querySelector("code");
    if (code) code.textContent = sample || "—";
  }
  _updateExample = updateExample;

  tabs.forEach(tab => {
    tab.addEventListener("click", () => {
      tabs.forEach(t => t.classList.toggle("active", t === tab));
      const type = tab.dataset.fnType;
      if (videoPanel) videoPanel.hidden = type !== "video";
      if (audioPanel) audioPanel.hidden = type !== "audio";
      window.CustomDropdown?.refresh(parts(type).preset);
      updateExample();
    });
  });

  [[videoPreset, "video"], [audioPreset, "audio"]].forEach(([sel, type]) => {
    sel?.addEventListener("change", () => {
      syncPresetState(type);
      _onChange();
      updateExample();
    });
  });

  [[videoInput, "video"], [audioInput, "audio"]].forEach(([inp, type]) => {
    inp?.addEventListener("input", () => {
      const { preset } = parts(type);
      if (preset && preset.value !== "__custom__" && inp.value.trim()) {
        preset.value = "__custom__";
        window.CustomDropdown?.refresh(preset);
        syncPresetState(type);
      }
      _onChange();
      updateExample();
    });
    inp?.addEventListener("change", _onChange);
  });

  document.getElementById("restrictFilenamesToggle")?.addEventListener("change", () => {
    _onChange();
    updateExample();
  });
  document.getElementById("playlistReverseToggle")?.addEventListener("change", _onChange);

  // First paint
  syncPresetState("video");
  syncPresetState("audio");
  updateExample();
}

function fillPreset(presetId, inputId, template) {
  const preset = document.getElementById(presetId);
  const input = document.getElementById(inputId);
  if (input) input.value = template;
  if (!preset) return;
  const isPresetValue = Array.from(preset.options).some(o => o.value === template);
  preset.value = isPresetValue ? template : "__custom__";
  window.CustomDropdown?.refresh(preset);
  if (input) {
    const isCustom = preset.value === "__custom__";
    input.disabled = !isCustom;
    input.closest(".setting-row")?.classList.toggle("setting-row--disabled", !isCustom);
  }
}

/** Populate the File Naming UI from saved settings (incl. legacy migration). */
export function applyFileNamingSettings(s) {
  const videoTpl = (s?.video_filename_template || "").trim();
  const audioTpl = (s?.audio_filename_template || "").trim();
  fillPreset("videoPresetSelect", "videoTemplateInput", videoTpl || VIDEO_DEFAULT_TEMPLATE);
  fillPreset("audioPresetSelect", "audioTemplateInput", audioTpl || AUDIO_DEFAULT_TEMPLATE);
  const rt = document.getElementById("restrictFilenamesToggle");
  if (rt) rt.checked = s?.restrict_filenames ?? false;
  const pt = document.getElementById("playlistReverseToggle");
  if (pt) pt.checked = s?.playlist_reverse ?? false;
  _updateExample?.();
}
