import { invoke } from "./vendor/core.js";
import { listen } from "./vendor/event.js";
import { open } from "./vendor/plugin-dialog/dist-js/index.js";
import { settings } from "./state.js";

const videoFilters = [{
  name: "Video",
  extensions: ["mp4", "mkv", "webm", "mov", "avi", "m4v", "ts", "flv", "wmv", "3gp", "mpeg", "mpg"]
}];
const audioFilters = [{
  name: "Audio",
  extensions: ["mp3", "m4a", "wav", "aac", "opus", "ogg", "flac", "webm", "wma", "mp4", "mkv"]
}];
const audioEncoderFilters = [{
  name: "Audio and video",
  extensions: [...new Set([...audioFilters[0].extensions, ...videoFilters[0].extensions])]
}];
const subtitleFilters = [{
  name: "Subtitles",
  extensions: ["srt", "ass", "ssa", "vtt", "sub", "smi", "mpl", "ttml"]
}];
const $ = id => document.getElementById(id);
const paths = {
  mergerVideo: "",
  mergerAudioFiles: [],
  mergerSubtitleFiles: [],
  extractorVideo: "",
  encoderInput: "",
  encoderHasVideo: false
};
const metadataCache = new Map();
let activeTab = "merger";
let encodeType = "video";
let busy = false;
let outputUnlisten;

function baseName(path) {
  return String(path).split(/[\\/]/).pop() || path;
}

function parentPath(path) {
  const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return index < 0 ? "" : path.slice(0, index);
}

function stem(path) {
  return baseName(path).replace(/\.[^.]+$/, "");
}

function joinPath(directory, name) {
  if (!directory) return name;
  const separator = directory.includes("\\") ? "\\" : "/";
  return `${directory.replace(/[\\/]+$/, "")}${separator}${name}`;
}

function selectedMaps(groupId, type) {
  return [...$(groupId).querySelectorAll(`input[data-stream-type="${type}"]:checked`)]
    .map(input => input.value);
}

function renderStreams(container, entries, types, initiallyChecked = false) {
  container.replaceChildren();
  const matched = entries.filter(entry => types.includes(entry.stream.type));
  if (!matched.length) {
    container.hidden = false;
    const empty = document.createElement("p");
    empty.className = "processor-empty";
    empty.textContent = types.includes("audio")
      ? "No audio tracks detected in the selected files."
      : "No subtitle tracks detected in the selected files.";
    container.appendChild(empty);
    return;
  }
  container.hidden = false;
  for (const { inputIndex, stream, filePath } of matched) {
    const row = document.createElement("label");
    row.className = "processor-stream-row";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = `${inputIndex}:${stream.index}`;
    checkbox.dataset.streamType = stream.type;
    checkbox.checked = initiallyChecked;
    const details = document.createElement("span");
    const title = document.createElement("strong");
    const trackNumber = stream.type === "audio" ? `Audio ${stream.index}` : `Subtitle ${stream.index}`;
    title.textContent = stream.title || stream.language || trackNumber;
    const meta = document.createElement("small");
    const characteristics = [
      stream.codec,
      stream.type === "audio" && stream.channels ? `${stream.channels} ch` : "",
      stream.type === "video" && stream.width && stream.height ? `${stream.width}×${stream.height}` : "",
      baseName(filePath)
    ].filter(Boolean);
    meta.textContent = characteristics.join(" · ");
    details.append(title, meta);
    row.append(checkbox, details);
    container.appendChild(row);
  }
}

async function probe(path) {
  if (!metadataCache.has(path)) {
    const promise = invoke("probe_media", { path });
    metadataCache.set(path, promise);
  }
  try {
    return await metadataCache.get(path);
  } catch (error) {
    metadataCache.delete(path);
    throw error;
  }
}

async function probeEntries(videoPath, audioPaths, subtitlePaths) {
  const files = [videoPath, ...audioPaths, ...subtitlePaths].filter(Boolean);
  const entries = [];
  for (let inputIndex = 0; inputIndex < files.length; inputIndex += 1) {
    const metadata = await probe(files[inputIndex]);
    for (const stream of metadata.streams || []) {
      if (["audio", "subtitle", "video"].includes(stream.type)) {
        entries.push({ inputIndex, stream, filePath: files[inputIndex] });
      }
    }
  }
  return entries;
}

function refreshMergerPaths() {
  $("mergeVideoPath").textContent = paths.mergerVideo ? baseName(paths.mergerVideo) : "No video selected";
  $("mergeAudioPath").textContent = paths.mergerAudioFiles.length
    ? paths.mergerAudioFiles.map(baseName).join(", ")
    : "No audio files selected";
  $("mergeSubtitlePath").textContent = paths.mergerSubtitleFiles.length
    ? paths.mergerSubtitleFiles.map(baseName).join(", ")
    : "No subtitle files selected";
  if (!$("mergeOutputDirectory").value && paths.mergerVideo) {
    $("mergeOutputDirectory").value = parentPath(paths.mergerVideo);
  }
  if (paths.mergerVideo && !$("mergeOutputName").dataset.customized) {
    $("mergeOutputName").value = `${stem(paths.mergerVideo)}.merged.mkv`;
  }
  updateMergerStart();
}

function updateMergerStart() {
  const hasTrack = selectedMaps("mergeStreamChoices", "audio").length > 0
    || selectedMaps("mergeStreamChoices", "subtitle").length > 0;
  $("mergeStart").disabled = !paths.mergerVideo || !hasTrack || busy;
}

async function updateMergerStreams() {
  const container = $("mergeStreamChoices");
  if (!paths.mergerVideo) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  container.innerHTML = '<p class="processor-empty">Reading media tracks…</p>';
  container.hidden = false;
  try {
    const entries = await probeEntries(
      paths.mergerVideo,
      paths.mergerAudioFiles,
      paths.mergerSubtitleFiles
    );
    renderStreams(container, entries, ["audio", "subtitle"], true);
    updateMergerStart();
  } catch (error) {
    container.textContent = `Unable to read media tracks: ${error}`;
  }
}

function setOutputForSource(directoryInput, nameInput, sourcePath, defaultName) {
  if (!directoryInput.value) directoryInput.value = parentPath(sourcePath);
  if (sourcePath && !nameInput.dataset.customized) nameInput.value = defaultName;
}

async function updateExtractorStreams() {
  const container = $("extractStreamChoices");
  const path = paths.extractorVideo;
  if (!path) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  const action = $("extractAction").value;
  $("extractFrameOptions").hidden = action !== "frame";
  container.innerHTML = '<p class="processor-empty">Reading media tracks…</p>';
  container.hidden = false;
  try {
    const metadata = await probe(path);
    const all = (metadata.streams || []).map(stream => ({ inputIndex: 0, stream, filePath: path }));
    if (action === "cover") {
      const cover = all.find(entry => entry.stream.attachedPicture);
      container.replaceChildren();
      const message = document.createElement("p");
      message.className = "processor-empty";
      message.textContent = cover
        ? `Embedded cover image detected (stream ${cover.stream.index}, ${cover.stream.codec || "image"}).`
        : "No embedded cover image was found.";
      container.appendChild(message);
      container.dataset.coverStream = cover ? String(cover.stream.index) : "";
    } else {
      const choices = action === "audio"
        ? ["audio"]
        : action === "video-subtitles" || action === "subtitles"
          ? ["subtitle"]
          : [];
      if (choices.length) renderStreams(container, all, choices, true);
      else {
        container.hidden = true;
        container.replaceChildren();
      }
    }
  } catch (error) {
    container.textContent = `Unable to read media tracks: ${error}`;
  }
  const extension = {
    audio: "mka",
    video: "mkv",
    "video-subtitles": "mkv",
    subtitles: "srt",
    cover: "jpg",
    frame: "jpg"
  }[$("extractAction").value];
  setOutputForSource($("extractOutputDirectory"), $("extractOutputName"), path, `${stem(path)}.${extension}`);
}

function updateEncoderOptions() {
  const video = encodeType === "video";
  $("videoEncodeOptions").hidden = !video;
  $("audioEncodeOptions").hidden = video;
  $("encodeModeHint").textContent = video
    ? "The selected video codec and CRF are applied to video; the source audio is copied unchanged."
    : `${paths.encoderHasVideo ? "The source video is copied unchanged. " : ""}The selected audio codec and bitrate are applied to selected audio tracks. A bitrate of Encoder default leaves bitrate selection to FFmpeg.`;
  $("encodeStart").textContent = `Re-encode ${video ? "video" : "audio"}`;
  if (paths.encoderInput) updateEncoderStreams().catch(showError);
  updateEncoderDefaultName();
}

function updateEncoderDefaultName() {
  if (!paths.encoderInput || $("encodeOutputName").dataset.customized) return;
  const extension = encodeType === "video"
    ? $("videoContainer").value
    : paths.encoderHasVideo
      ? "mkv"
      : $("audioCodec").value === "libmp3lame"
        ? "mp3"
        : $("audioCodec").value === "libopus"
          ? "opus"
          : $("audioCodec").value === "flac"
            ? "flac"
            : "m4a";
  $("encodeOutputName").value = `${stem(paths.encoderInput)}.re-encoded.${extension}`;
}

async function updateEncoderStreams() {
  const container = $("encodeStreamChoices");
  container.hidden = false;
  container.innerHTML = '<p class="processor-empty">Reading media tracks…</p>';
  try {
    const metadata = await probe(paths.encoderInput);
    const streams = metadata.streams || [];
    paths.encoderHasVideo = streams.some(stream => stream.type === "video");
    const audio = streams
      .filter(stream => stream.type === "audio")
      .map(stream => ({ inputIndex: 0, stream, filePath: paths.encoderInput }));
    if (encodeType === "audio") renderStreams(container, audio, ["audio"], true);
    else {
      container.replaceChildren();
      container.hidden = true;
    }
    $("encodeStart").disabled = busy || !streams.some(stream =>
      stream.type === (encodeType === "video" ? "video" : "audio")
    );
    $("encodeModeHint").textContent = encodeType === "video"
      ? "The selected video codec and CRF are applied to video; the source audio is copied unchanged."
      : `${paths.encoderHasVideo ? "The source video is copied unchanged. " : ""}The selected audio codec and bitrate are applied to selected audio tracks. A bitrate of Encoder default leaves bitrate selection to FFmpeg.`;
    updateEncoderDefaultName();
  } catch (error) {
    container.textContent = `Unable to read media tracks: ${error}`;
    $("encodeStart").disabled = true;
  }
}

function showError(error) {
  setStatus(`Unable to process media: ${error}`, "error");
}

function setStatus(message, state = "ready", percent = 0, detail = "") {
  const card = $("processorStatusCard");
  card.hidden = false;
  card.dataset.state = state;
  $("processorStatusText").textContent = message;
  $("processorPercent").textContent = `${Math.round(Math.max(0, Math.min(100, percent)))}%`;
  $("processorProgressFill").style.width = `${Math.max(0, Math.min(100, percent))}%`;
  $("processorStatusDetail").textContent = detail;
}

function setBusy(value) {
  busy = value;
  for (const button of document.querySelectorAll(".processor-primary")) button.disabled = value;
  if (!value) {
    refreshMergerPaths();
    $("extractStart").disabled = !paths.extractorVideo;
    $("encodeStart").disabled = !paths.encoderInput;
  }
}

function validOutputName(name) {
  return name.trim().length > 0
    && name.length <= 180
    && !/[<>:"/\\|?*\u0000-\u001f]/.test(name)
    && !name.endsWith(".")
    && !name.endsWith(" ");
}

function outputPath(directory, filename, source) {
  if (!validOutputName(filename)) throw new Error("Enter a valid output file name (without a folder path).");
  return joinPath(directory || parentPath(source), filename);
}

async function pickFile(options) {
  const selected = await open(options);
  if (!selected) return [];
  return Array.isArray(selected) ? selected : [selected];
}

async function pickDirectory(input) {
  const selected = await open({ directory: true, multiple: false });
  if (typeof selected === "string" && selected) input.value = selected;
}

async function runProcessor(request) {
  setBusy(true);
  setStatus("Processing…", "processing", 0, request.output);
  try {
    const result = await invoke("run_video_processor", request);
    setStatus("Completed", "completed", 100, `Saved to ${result}`);
  } catch (error) {
    setStatus("Processing failed", "error", 0, String(error));
  } finally {
    setBusy(false);
  }
}

function listenForProgress() {
  if (outputUnlisten) return;
  listen("video-processor-progress", event => {
    const progress = event.payload || {};
    if (progress.status === "processing") {
      setStatus("Processing…", "processing", progress.percent || 0, progress.output || "");
    } else if (progress.status === "completed") {
      setStatus("Completed", "completed", 100, `Saved to ${progress.output || ""}`);
    } else if (progress.status === "error") {
      setStatus("Processing failed", "error", 0, progress.output || "");
    }
  }).then(unlisten => {
    outputUnlisten = unlisten;
  }).catch(showError);
}

function setActiveTab(tab) {
  if (activeTab === tab) return;
  activeTab = tab;
  for (const button of document.querySelectorAll("[data-processor-tab]")) {
    const active = button.dataset.processorTab === tab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  }
  for (const panel of document.querySelectorAll("[data-processor-panel]")) {
    const active = panel.dataset.processorPanel === tab;
    panel.hidden = !active;
    panel.classList.toggle("active", active);
    panel.classList.remove("is-entering");
    if (active) {
      requestAnimationFrame(() => panel.classList.add("is-entering"));
    }
  }
}

function initMerger() {
  $("mergePickVideo").addEventListener("click", async () => {
    try {
      const [path] = await pickFile({ multiple: false, directory: false, filters: videoFilters });
      if (!path) return;
      paths.mergerVideo = path;
      $("mergeOutputDirectory").value = parentPath(path);
      $("mergeOutputName").dataset.customized = "";
      refreshMergerPaths();
      await updateMergerStreams();
      setStatus("Ready");
    } catch (error) {
      showError(error);
    }
  });
  $("mergePickAudio").addEventListener("click", async () => {
    try {
      paths.mergerAudioFiles = await pickFile({ multiple: true, directory: false, filters: audioFilters });
      refreshMergerPaths();
      await updateMergerStreams();
    } catch (error) {
      showError(error);
    }
  });
  $("mergePickSubtitles").addEventListener("click", async () => {
    try {
      paths.mergerSubtitleFiles = await pickFile({ multiple: true, directory: false, filters: subtitleFilters });
      refreshMergerPaths();
      await updateMergerStreams();
    } catch (error) {
      showError(error);
    }
  });
  $("mergePickOutput").addEventListener("click", () => pickDirectory($("mergeOutputDirectory")).catch(showError));
  $("mergeOutputName").addEventListener("input", event => { event.currentTarget.dataset.customized = "true"; });
  $("mergeStart").addEventListener("click", async () => {
    if (!paths.mergerVideo) return;
    try {
      const inputs = [
        paths.mergerVideo,
        ...paths.mergerAudioFiles,
        ...paths.mergerSubtitleFiles
      ];
      const output = outputPath($("mergeOutputDirectory").value, $("mergeOutputName").value, paths.mergerVideo);
      await runProcessor({
        operation: "merge",
        inputs,
        audioStreams: selectedMaps("mergeStreamChoices", "audio"),
        subtitleStreams: selectedMaps("mergeStreamChoices", "subtitle"),
        output,
        options: {}
      });
    } catch (error) {
      setStatus("Unable to start merge", "error", 0, String(error));
    }
  });
  $("mergeStreamChoices").addEventListener("change", updateMergerStart);
}

function initExtractor() {
  $("extractPickVideo").addEventListener("click", async () => {
    try {
      const [path] = await pickFile({ multiple: false, directory: false, filters: videoFilters });
      if (!path) return;
      paths.extractorVideo = path;
      $("extractVideoPath").textContent = baseName(path);
      $("extractOutputDirectory").value = parentPath(path);
      $("extractOutputName").dataset.customized = "";
      await updateExtractorStreams();
      $("extractStart").disabled = false;
    } catch (error) {
      showError(error);
    }
  });
  $("extractAction").addEventListener("change", () => {
    $("extractOutputName").dataset.customized = "";
    updateExtractorStreams().catch(showError);
  });
  $("extractOutputName").addEventListener("input", event => { event.currentTarget.dataset.customized = "true"; });
  $("extractPickOutput").addEventListener("click", () => pickDirectory($("extractOutputDirectory")).catch(showError));
  $("extractStart").addEventListener("click", async () => {
    if (!paths.extractorVideo) return;
    const action = $("extractAction").value;
    const operation = {
      audio: "extract-audio",
      video: "extract-video",
      "video-subtitles": "extract-video-subtitles",
      subtitles: "extract-subtitles",
      cover: "extract-cover",
      frame: "extract-frame"
    }[action];
    try {
      const metadata = await probe(paths.extractorVideo);
      const options = action === "cover"
        ? { coverStream: metadata.streams?.find(stream => stream.attachedPicture)?.index }
        : action === "frame"
          ? { frameTime: $("extractFrameTime").value.trim() }
          : {};
      const audioStreams = action === "audio" ? selectedMaps("extractStreamChoices", "audio") : [];
      const subtitleStreams = ["video-subtitles", "subtitles"].includes(action)
        ? selectedMaps("extractStreamChoices", "subtitle")
        : [];
      if (action === "subtitles") {
        if (!subtitleStreams.length) throw new Error("Select at least one subtitle track.");
        const directory = $("extractOutputDirectory").value || parentPath(paths.extractorVideo);
        const filename = $("extractOutputName").value;
        if (!validOutputName(filename)) throw new Error("Enter a valid output file name.");
        const base = stem(filename).replace(/\.track-\d+$/, "");
        setBusy(true);
        try {
          for (let index = 0; index < subtitleStreams.length; index += 1) {
            const output = joinPath(directory, `${base}.track-${index + 1}.srt`);
            setStatus(`Extracting subtitle ${index + 1} of ${subtitleStreams.length}…`, "processing", 0, output);
            try {
              const result = await invoke("run_video_processor", {
                operation,
                inputs: [paths.extractorVideo],
                audioStreams: [],
                subtitleStreams: [subtitleStreams[index]],
                output,
                options
              });
              setStatus(`Subtitle ${index + 1} of ${subtitleStreams.length} saved`, "processing",
                ((index + 1) / subtitleStreams.length) * 100, result);
            } catch (error) {
              setStatus("Subtitle extraction failed", "error", 0, String(error));
              return;
            }
          }
          setStatus("Subtitles extracted", "completed", 100, directory);
        } finally {
          setBusy(false);
        }
        return;
      }
      const output = outputPath($("extractOutputDirectory").value, $("extractOutputName").value, paths.extractorVideo);
      await runProcessor({
        operation,
        inputs: [paths.extractorVideo],
        audioStreams,
        subtitleStreams,
        output,
        options
      });
    } catch (error) {
      if (busy) setBusy(false);
      setStatus("Unable to start extraction", "error", 0, String(error));
    }
  });
  $("extractStreamChoices").addEventListener("change", () => {
    const action = $("extractAction").value;
    if (action === "audio") {
      $("extractStart").disabled = selectedMaps("extractStreamChoices", "audio").length === 0 || busy;
    } else if (action === "video-subtitles") {
      $("extractStart").disabled = selectedMaps("extractStreamChoices", "subtitle").length === 0 || busy;
    }
  });
}

function initReencoder() {
  for (const button of document.querySelectorAll("[data-encode-type]")) {
    button.addEventListener("click", () => {
      encodeType = button.dataset.encodeType;
      for (const option of document.querySelectorAll("[data-encode-type]")) {
        const active = option.dataset.encodeType === encodeType;
        option.classList.toggle("active", active);
        option.setAttribute("aria-pressed", String(active));
      }
      updateEncoderOptions();
    });
  }
  $("encodePickInput").addEventListener("click", async () => {
    try {
      const filters = encodeType === "video" ? videoFilters : audioEncoderFilters;
      const [path] = await pickFile({ multiple: false, directory: false, filters });
      if (!path) return;
      paths.encoderInput = path;
      paths.encoderHasVideo = false;
      $("encodeInputPath").textContent = baseName(path);
      $("encodeOutputDirectory").value = parentPath(path);
      $("encodeOutputName").dataset.customized = "";
      updateEncoderDefaultName();
      await updateEncoderStreams();
    } catch (error) {
      showError(error);
    }
  });
  $("encodePickOutput").addEventListener("click", () => pickDirectory($("encodeOutputDirectory")).catch(showError));
  $("encodeOutputName").addEventListener("input", event => { event.currentTarget.dataset.customized = "true"; });
  for (const selector of ["videoCodec", "videoContainer", "audioCodec"]) {
    $(selector).addEventListener("change", () => {
      $("encodeOutputName").dataset.customized = "";
      updateEncoderDefaultName();
    });
  }
  $("encodeStart").addEventListener("click", async () => {
    if (!paths.encoderInput) return;
    try {
      const video = encodeType === "video";
      const output = outputPath(
        $("encodeOutputDirectory").value,
        $("encodeOutputName").value,
        paths.encoderInput
      );
      await runProcessor({
        operation: video ? "reencode-video" : "reencode-audio",
        inputs: [paths.encoderInput],
        audioStreams: video ? [] : selectedMaps("encodeStreamChoices", "audio"),
        subtitleStreams: [],
        output,
        options: video
          ? {
            videoCodec: $("videoCodec").value,
            quality: Number($("videoQuality").value),
            height: $("videoHeight").value ? Number($("videoHeight").value) : null,
            hardwareAcceleration: settings?.hardware_acceleration ?? false
          }
          : {
            audioCodec: $("audioCodec").value,
            bitrate: $("audioBitrate").value
          }
      });
    } catch (error) {
      setStatus("Unable to start re-encoding", "error", 0, String(error));
    }
  });
}

export function initVideoProcessor() {
  listenForProgress();
  for (const button of document.querySelectorAll("[data-processor-tab]")) {
    button.addEventListener("click", () => setActiveTab(button.dataset.processorTab));
  }
  initMerger();
  initExtractor();
  initReencoder();
}
