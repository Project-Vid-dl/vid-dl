import { invoke } from "./vendor/core.js";
import { confirm } from "./vendor/plugin-dialog/dist-js/index.js";
import { showToast } from "./error-handling.js";
import {
  downloadRecords,
  activeTasks,
  MAX_CONCURRENT,
  running, setRunning,
  queue,
  queuePaused, setQueuePaused,
  activeQueueCount, setActiveQueueCount,
  currentVideoTitle, currentVideoId,
  lastFetchedUrl,
  lastFetchedFormats,
  fetchedFormatsByUrl,
  settings, setOutputDir
} from "./state.js";
import { queueEl, queueCount, emptyQueue } from "./root.js";
import { escHtml, formatYtdlpCommand, extractTitle, getFormatBytes } from "./utils.js";
import { formatFileSizeLabel, formatSpeedToBits } from "./units.js";
import { getSettingsFromUI } from "./settings-sidepanel.js";
import { getSocketTimeoutValue, getSourceAddressValue } from "./settings-advanced.js";
import { getSelectedFormatDetails, ensureVideoIncludesAudio, isAudioOnlyFormat, buildArgs, resolveFilenameTemplate } from "./fetch-formats.js";
import {
  addHistory, addPendingHistory, addSessionDuplicateHistory, getPausedResumeHistory,
  removePendingHistory, updatePendingHistoryStatus
} from "./history.js";
import {
  notifyQueueAdded, notifyMilestone, notifyDownloadComplete, notifyDone,
  notifyError, notifyQueueDone, notifyPlaylistDone, isNotificationCategoryEnabled
} from "./notification.js";
import { recordNetSpeed, clearNetSpeed } from "./net-monitor.js";

const SUBTITLE_FILE_EXTENSIONS = new Set(["ass", "lrc", "srt", "ssa", "srv1", "srv2", "srv3", "ttml", "vtt"]);
const DUPLICATE_FILE_ERROR_PREFIX = "Download aborted — file already exists: ";
const DUPLICATE_FILE_MESSAGE = "Duplicate File detected - you have already download this video";

function getUserFacingDownloadError(error, fallback = "") {
  const message = String(error?.message || error || fallback);
  return message.startsWith(DUPLICATE_FILE_ERROR_PREFIX)
    ? DUPLICATE_FILE_MESSAGE
    : message;
}

function isSubtitleOutputFile(fileName) {
  const extension = String(fileName).split(".").pop()?.toLowerCase() || "";
  return SUBTITLE_FILE_EXTENSIONS.has(extension);
}

// ─────────────────────────────────────────────
// DOWNLOAD
// ─────────────────────────────────────────────

export async function startDownload(url, format, opts = {}) {
  // Audio pairing must use the formats belonging to THIS url — the global
  // may have been overwritten by another fetch (silent video-only downloads
  // were the symptom on Facebook/TikTok DASH formats).
  const formatsPool = (url && fetchedFormatsByUrl.get(url))
    || (lastFetchedUrl === url ? lastFetchedFormats : null)
    || [];
  const requestedFormat = opts.commandArgs ? format : ensureVideoIncludesAudio(format, formatsPool);

  const currentSettings = getSettingsFromUI();
  const args = Array.isArray(opts.commandArgs)
    ? [...opts.commandArgs]
    : buildArgs(url, requestedFormat, currentSettings, currentSettings._override_output, opts);
  const subtitleOnly = args.includes("--skip-download") &&
    args.some(arg => arg === "--write-subs" || arg === "--write-auto-subs");

  // The backend resolves duplicate names at finalization so supplied arguments,
  // scheduled downloads, and concurrent queue items use the same safe policy.
  const dupMode = opts.duplicateMode || currentSettings.duplicate_handling || "rename";
  const outputTemplate = opts.outputTemplate
    || (opts.extensionRequestId ? null : resolveFilenameTemplate(currentSettings, format));

  const item = opts.queueItem || createItem(url, opts.title, {
    playlistGroup: opts.playlistGroup
  });
  item.dataset.authenticationEnabled = currentSettings.auth_enabled ? "1" : "0";
  item.dataset.url = url;
  item.dataset.format = format || "";
  item.dataset.videoTitle = opts.title || "";
  item.dataset.subtitleOnly = subtitleOnly ? "1" : "0";
  if (subtitleOnly) {
    item.querySelector(".queue-file-info")?.classList.add("subtitle-only");
    const totalLabel = item.querySelector(".queue-file-stat-total .queue-file-label");
    if (totalLabel) totalLabel.textContent = "Subtitle";
  }

  // Estimate sizes for the selected format (video / audio / overall) using
  // the last fetched formats. This lets the UI show expected file sizes
  // before the actual download begins.
  try {
    let videoBytes = 0;
    let audioBytes = 0;
    let overallBytes = 0;
    let hasVideoStream = false;
    let hasAudioStream = false;
    const formats = formatsPool || [];
    // Estimate from the format actually being downloaded — requestedFormat
    // is the audio-paired "video+audio" selector for YouTube video-only picks.
    const sizeFormat = requestedFormat || format;
    if (!subtitleOnly && sizeFormat && formats && formats.length) {
      if (String(sizeFormat).includes('+')) {
        const ids = String(sizeFormat).split('+');
        for (const fid of ids) {
          const f = formats.find(x => x.format_id === fid);
          if (f) {
            hasVideoStream ||= Boolean(f.vcodec && f.vcodec !== "none");
            hasAudioStream ||= Boolean(f.acodec && f.acodec !== "none");
            const b = getFormatBytes(f) || 0;
            if (f.vcodec !== 'none' && (f.acodec === 'none' || !f.acodec)) videoBytes += b;
            else if (f.vcodec === 'none' && f.acodec !== 'none') audioBytes += b;
            else overallBytes += b;
          }
        }
      } else {
        const f = formats.find(x => x.format_id === String(sizeFormat));
        if (f) {
          hasVideoStream = Boolean(f.vcodec && f.vcodec !== "none");
          hasAudioStream = Boolean(f.acodec && f.acodec !== "none");
          overallBytes = getFormatBytes(f) || 0;
          if (f.vcodec !== 'none' && (f.acodec === 'none' || !f.acodec)) videoBytes = overallBytes;
          else if (f.vcodec === 'none' && f.acodec !== 'none') audioBytes = overallBytes;
        }
      }
    }

    const totalBytes = subtitleOnly
      ? Number(opts.filesize) || 0
      : (videoBytes + audioBytes) || overallBytes || Number(opts.filesize) || 0;
    if (totalBytes > 0 && !videoBytes && !audioBytes && !overallBytes) overallBytes = totalBytes;

    item.dataset.videoBytes = String(videoBytes);
    item.dataset.audioBytes = String(audioBytes);
    item.dataset.totalBytes = String(totalBytes);

    item.dataset.progressKind = subtitleOnly
      ? "subtitle"
      : hasVideoStream && hasAudioStream
        ? "video-audio"
      : isAudioOnlyFormat(sizeFormat, formats) || hasAudioStream
        ? "audio"
        : hasVideoStream
          ? "video"
          : videoBytes > 0 && audioBytes === 0
            ? "video"
            : audioBytes > 0 && videoBytes === 0
              ? "audio"
              : "video-audio";
    const videoSize = item.querySelector(".queue-video-size");
    const audioSize = item.querySelector(".queue-audio-size");
    if (videoSize && videoBytes > 0) videoSize.textContent = formatFileSizeLabel(videoBytes);
    if (audioSize && audioBytes > 0) audioSize.textContent = formatFileSizeLabel(audioBytes);
    if (videoSize && isAudioOnlyFormat(sizeFormat, formats)) videoSize.textContent = "--";
    if (audioSize && hasVideoStream && !hasAudioStream) audioSize.textContent = "--";
    const totalSize = item.querySelector(".queue-total-size");
    if (totalSize && totalBytes > 0) totalSize.textContent = formatFileSizeLabel(totalBytes);

    // Show the estimated size before the first backend progress update.
    const sizeEl = item.querySelector('.queue-size');
    if (sizeEl) {
      sizeEl.textContent = totalBytes > 0
        ? `0 B / ${formatFileSizeLabel(totalBytes)}`
        : "--";
    }

  } catch (e) {
    console.warn('Size estimation failed', e);
  }

  notifyQueueAdded(url);

  const idHolder = opts.idHolder || { id: null, cancelledBeforeStart: false };
  if (!opts.queueItem) wireQueueItemButtons(item, idHolder);

  // The item now exists in the queue list. Lets the caller (Download button
  // feedback) confirm the real queue entry; it never affects the download.
  try { opts.onQueued?.(item); } catch (e) { console.warn("onQueued callback failed", e); }

  try {
    const id = await invoke("run_ytdlp_args", {
      args,
      outputTemplate,
      duplicateMode: dupMode,
      resumeId: opts.resumeId || null
    });

    idHolder.id = id;
    item.dataset.downloadId = id;
    const selectedDetails = subtitleOnly ? {} : getSelectedFormatDetails(format, formatsPool) || {};
    const record = {
      id,
      url,
      format,
      args,
      item,
      title: opts.title || currentVideoTitle || url,
      historyFormat: subtitleOnly ? "Subtitle" : opts.formatLabel || selectedDetails.formatLabel || "",
      historyQuality: subtitleOnly ? "" : opts.qualityLabel || selectedDetails.qualityLabel || "",
      subtitleOnly,
      resumeData: {
        engine: "ytdlp",
        args,
        outputTemplate: outputTemplate || "",
        duplicateMode: dupMode,
        format: format || "",
        title: opts.title || currentVideoTitle || url,
        historyFormat: subtitleOnly ? "Subtitle" : opts.formatLabel || selectedDetails.formatLabel || "",
        historyQuality: subtitleOnly ? "" : opts.qualityLabel || selectedDetails.qualityLabel || "",
        progress: opts.resumeProgress || null
      },
      lastStatus: opts.resumeProgress || null,
      extensionRequestId: opts.extensionRequestId || "",
      scheduledJobId: opts.scheduledJobId || ""
    };
    await addPendingHistory({
      url,
      download_id: id,
      title: record.title,
      file_name: opts.outputName || "",
      format_id: format || "",
      platform: extractTitle(url),
      format: record.historyFormat,
      quality: record.historyQuality,
      resume_data: { ...record.resumeData, downloadId: id }
    }).catch(error => console.error("Could not save the download start to history:", error));

    if (opts.scheduledJobId) {
      try {
        await invoke("set_scheduled_download_process", {
          id: opts.scheduledJobId,
          downloadId: id
        });
      } catch (error) {
        console.error("Could not link the scheduled download to its queue process:", error);
      }
    }

    if (idHolder.cancelledBeforeStart) {
      await invoke("cancel_download", { id, deleteFiles: true }).catch(() => {});
      await updateDownloadHistoryStatus(id, "cancelled");
      setItemState(item, "cancelled");
      setTimeout(() => { item.remove(); updateQueueEmptyState(); }, 250);
      return;
    }

    activeTasks.set(id, item);
    downloadRecords.set(id, record);

    if (opts.extensionRequestId) {
      await publishExtensionDownloadStatus(opts.extensionRequestId, {
        status: "starting",
        percent: 0,
        downloadedBytes: 0,
        totalBytes: Number(opts.filesize) || 0,
        downloadedLocation: opts.outputDirectory || currentSettings.output_dir || ""
      });
    }
    await runDownloadPollLoop(id, item, url, opts.extensionRequestId, opts.scheduledJobId);

  } catch (err) {
    console.error(err);
    const failedStatus = idHolder.cancelledBeforeStart ? "cancelled" : "failed";
    if (!idHolder.id) {
      const failedId = `start_${crypto.randomUUID()}`;
      await addPendingHistory({
        url,
        download_id: failedId,
        title: opts.title || currentVideoTitle || url,
        file_name: opts.outputName || "",
        platform: extractTitle(url)
      }).catch(error => console.error("Could not save the failed download to history:", error));
      await updateDownloadHistoryStatus(failedId, failedStatus);
    } else {
      await updateDownloadHistoryStatus(idHolder.id, failedStatus);
    }
    if (opts.extensionRequestId) {
      await publishExtensionDownloadStatus(opts.extensionRequestId, {
        status: "error",
        error: err?.message || "Failed to start download."
      });
    }
    finishItem(item, {
      status: "failed",
      error: getUserFacingDownloadError(err, "Failed to start download. Please try again.")
    });
    if (opts.scheduledJobId) {
      await updateScheduledDownloadResult(opts.scheduledJobId, "failed", err?.message || String(err));
    }
  }
}

export function createPlaylistQueueGroup(title, url, videoCount) {
  const group = document.createElement("section");
  group.className = "queue-playlist-group";
  group.dataset.totalVideos = String(Math.max(0, Number(videoCount) || 0));
  group.dataset.removedSuccessful = "0";
  group.innerHTML = `
    <header class="queue-playlist-header">
      <div class="queue-playlist-heading">
        <strong class="queue-playlist-title">${escHtml(title || "YouTube Playlist")}</strong>
        <span class="queue-playlist-url" title="${escHtml(url)}">${escHtml(url)}</span>
      </div>
      <span class="queue-playlist-count">0 / ${videoCount} videos finished</span>
    </header>
    <div class="queue-playlist-items"></div>
  `;
  queueEl.appendChild(group);
  return group;
}

export function queuePlaylistVideo(url, format, opts = {}) {
  const item = createItem(url, opts.title, { playlistGroup: opts.playlistGroup });
  const idHolder = { id: null, cancelledBeforeStart: false };
  wireQueueItemButtons(item, idHolder);

  setActiveQueueCount(activeQueueCount + 1);
  queueCount.textContent = String(activeQueueCount);
  let counted = true;
  const releaseCount = () => {
    if (!counted) return;
    counted = false;
    setActiveQueueCount(Math.max(0, activeQueueCount - 1));
    queueCount.textContent = String(activeQueueCount);
  };

  enqueue(async () => {
    try {
      if (idHolder.cancelledBeforeStart) {
        item.remove();
        updateQueueEmptyState();
        return;
      }
      await startDownload(url, format, {
        ...opts,
        queueItem: item,
        idHolder
      });
    } finally {
      releaseCount();
    }
  });

  return item;
}

async function updateScheduledDownloadResult(id, status, result = "") {
  try {
    await invoke("set_scheduled_download_result", { id, status, result });
    window.dispatchEvent(new Event("scheduled-download-status-changed"));
  } catch (error) {
    console.error("Could not save scheduled-download status:", error);
  }
}

async function updateDownloadHistoryStatus(id, status, resumeData = null) {
  try {
    await updatePendingHistoryStatus(id, status, resumeData);
  } catch (error) {
    console.error(`Could not save the ${status} download status to history:`, error);
  }
}

async function publishExtensionDownloadStatus(extensionRequestId, status) {
  try {
    await invoke("update_extension_download_status", {
      extensionRequestId,
      status
    });
  } catch (error) {
    console.error("Unable to report extension download status:", error);
  }
}

export function runDownloadPollLoop(id, item, url, extensionRequestId = "", scheduledJobId = "") {
  return new Promise(resolve => {
    let polling = false;
    let consecutiveErrors = 0;

    const poll = setInterval(async () => {
      if (polling) return;
      polling = true;

      try {
        if (!item.isConnected || item.dataset.cancelRequested === "1") {
          clearInterval(poll);
          clearNetSpeed(id);
          resolve();
          return;
        }

        const status = await invoke("check_download_status", { id });
        consecutiveErrors = 0;
        const record = downloadRecords.get(id);
        if (record) record.lastStatus = status;

        updateItem(item, status);
        recordNetSpeed(id, status.speed);
        if (extensionRequestId && status.status !== "done" && status.status !== "failed") {
          await publishExtensionDownloadStatus(extensionRequestId, {
            status: status.status === "queued" ? "queued" : "downloading",
            percent: Number(status.percent) || 0,
            downloadedBytes: Number(status.bytes_downloaded) || 0,
            totalBytes: Number(status.total_bytes) || 0,
            downloadedLocation: status.output_path || ""
          });
        }

        if (status.status === "paused") {
          clearInterval(poll);
          clearNetSpeed(id);
          setItemState(item, "paused");
          const pausedRecord = downloadRecords.get(id);
          if (pausedRecord) {
            pausedRecord.resumeData.progress = pausedRecord.lastStatus || null;
            await updateDownloadHistoryStatus(id, "paused", {
              ...pausedRecord.resumeData,
              downloadId: id
            });
          }
          if (extensionRequestId) {
            await publishExtensionDownloadStatus(extensionRequestId, {
              status: "paused",
              percent: Number(status.percent) || 0,
              downloadedBytes: Number(status.bytes_downloaded) || 0,
              totalBytes: Number(status.total_bytes) || 0,
              downloadedLocation: status.output_path || ""
            });
          }
          resolve();
          return;
        }

        if (status.status === "cancelled") {
          clearInterval(poll);
          clearNetSpeed(id);
          setItemState(item, "cancelled");
          await updateDownloadHistoryStatus(id, "cancelled");
          if (scheduledJobId) {
            await updateScheduledDownloadResult(scheduledJobId, "cancelled", "The download was cancelled.");
          }
          if (extensionRequestId) {
            await publishExtensionDownloadStatus(extensionRequestId, {
              status: "error",
              error: "Download was cancelled in Vid-dl."
            });
          }
          resolve();
          return;
        }

          updateQueueEta();

          if (status.status === "done" || status.status === "failed") {
            clearInterval(poll);
            clearNetSpeed(id);
            finishItem(item, status);

            if (status.status === "done") {
              const record = downloadRecords.get(id) || {};
              if (
                Number(status.bytes_downloaded) >= 50 * 1024 * 1024
                && !item.dataset.dlComplete
              ) {
                item.dataset.dlComplete = "1";
                notifyDownloadComplete(record.title || url);
              }
              const title = record?.title || url;
              if (isNotificationCategoryEnabled("done")) {
                notifyDone(title);
              } else {
                showToast(`✓ ${title} downloaded successfully`);
              }
            }
            if (status.status === "failed") {
              notifyError(status.error || "Download failed");
            }

          if (status.status === "done") {
            console.log("[download-queue] done status:", {
              bytes_downloaded: status.bytes_downloaded,
              total_bytes: status.total_bytes,
              video_bytes: status.video?.bytes,
              audio_bytes: status.audio?.bytes,
              filesize_str: status.filesize
            });
            const record = downloadRecords.get(id) || {};
            const recordFormats = fetchedFormatsByUrl.get(record.url)
              || (lastFetchedUrl === record.url ? lastFetchedFormats : null)
              || [];
            const selectedDetails = getSelectedFormatDetails(record.format, recordFormats) || {};
            const completedFiles = Array.isArray(status.completed_files) && status.completed_files.length
              ? status.completed_files
              : [{
                output_path: status.output_path,
                output_filename: status.output_filename,
                bytes: status.bytes_downloaded
              }];
            if (completedFiles.length > 1) {
              await removePendingHistory(id).catch(error =>
                console.error("Could not remove the temporary playlist history entry:", error)
              );
            }
            let fileSizeBytes = 0;
            let historyFailures = 0;

            for (const [index, completedFile] of completedFiles.entries()) {
              const outputPath = String(completedFile.output_path || "");
              let fileBytes = Number(completedFile.bytes) || (index === 0 ? Number(status.bytes_downloaded) : 0);
              if (outputPath) {
                try {
                  const metadata = await invoke("get_file_metadata", { path: outputPath });
                  if (Number(metadata?.size) > 0) fileBytes = Number(metadata.size);
                } catch (error) {
                  console.warn("Could not verify completed download metadata:", error);
                }
              }
              fileSizeBytes += fileBytes;

              if (!outputPath || fileBytes <= 0) {
                console.error("A completed download output could not be recorded because its file details were unavailable.");
                historyFailures += 1;
                continue;
              }

              try {
                const fileName = completedFile.output_filename
                  || outputPath.split(/[\\/]/).pop()
                  || "";
                const subtitleOutput = record.subtitleOnly || isSubtitleOutputFile(fileName);
                const fileExtension = fileName.split(".").pop()?.toUpperCase() || "";
                await addHistory({
                  url,
                  download_id: completedFiles.length > 1 ? `${id}:${index}:${fileName}` : id,
                  file_path: outputPath,
                  file_name: fileName,
                  format_id: record.format || "",
                  title: record.title || currentVideoTitle || url,
                  platform: extractTitle(url),
                  format: subtitleOutput
                    ? fileExtension || "Subtitle"
                    : record.historyFormat || selectedDetails.formatLabel || "",
                  quality: subtitleOutput
                    ? "Subtitle"
                    : record.historyQuality || selectedDetails.qualityLabel || "",
                  filesize: fileBytes,
                });
              } catch (error) {
                console.error("Download completed, but history could not be updated:", error);
                historyFailures += 1;
              }
            }

            if (historyFailures) {
              showToast(
                historyFailures === completedFiles.length
                  ? "Download completed, but its history could not be updated."
                  : `${historyFailures} completed file(s) could not be added to history.`,
                "error"
              );
            }
            if (extensionRequestId) {
              await publishExtensionDownloadStatus(extensionRequestId, {
                status: "completed",
                percent: 100,
                downloadedBytes: fileSizeBytes,
                totalBytes: Number(status.total_bytes) || fileSizeBytes,
                downloadedLocation: status.output_path || ""
              });
            }
          } else {
            const record = downloadRecords.get(id) || {};
            if (String(status.error || "").startsWith(DUPLICATE_FILE_ERROR_PREFIX)) {
              const duplicatePath = status.output_path || String(status.error).slice(DUPLICATE_FILE_ERROR_PREFIX.length);
              try {
                const exists = duplicatePath && await invoke("path_exists", { path: duplicatePath });
                if (exists) {
                  let filesize = 0;
                  try {
                    filesize = Number((await invoke("get_file_metadata", { path: duplicatePath }))?.size) || 0;
                  } catch (error) {
                    console.warn("Could not read the existing duplicate file size:", error);
                  }
                  await addSessionDuplicateHistory({
                    url,
                    download_id: id,
                    file_path: duplicatePath,
                    file_name: duplicatePath.split(/[\\/]/).pop() || "",
                    format_id: record.format || "",
                    title: record.title || currentVideoTitle || url,
                    platform: extractTitle(url),
                    format: record.historyFormat || "",
                    quality: record.historyQuality || "",
                    filesize
                  });
                } else {
                  await updateDownloadHistoryStatus(id, "failed");
                }
              } catch (error) {
                console.error("Could not add the duplicate file to session history:", error);
                await updateDownloadHistoryStatus(id, "failed");
              }
            } else {
              await updateDownloadHistoryStatus(id, "failed");
            }
            if (extensionRequestId) {
              await publishExtensionDownloadStatus(extensionRequestId, {
                status: "error",
                error: status.error || "Download failed."
              });
            }
          }

          if (scheduledJobId) {
            await updateScheduledDownloadResult(
              scheduledJobId,
              status.status === "done" ? "completed" : "failed",
              status.status === "failed" ? status.error || "Download failed." : ""
            );
          }

          downloadRecords.delete(id);
          activeTasks.delete(id);

          resolve();
        }

      } catch (err) {
        if (!item.isConnected || item.dataset.cancelRequested === "1") {
          clearInterval(poll);
          clearNetSpeed(id);
          resolve();
          return;
        }
        const errorMessage = err?.message || String(err);
        if (!/not_found/i.test(errorMessage) && ++consecutiveErrors < 5) {
          console.warn("Temporary download-status polling failure; retrying:", err);
          return;
        }
        clearInterval(poll);
        clearNetSpeed(id);
        console.error(err);
        finishItem(item, {
          status: "failed",
          error: errorMessage || "Lost connection to download process."
        });
        await updateDownloadHistoryStatus(id, "failed");
        if (scheduledJobId) {
          await updateScheduledDownloadResult(scheduledJobId, "failed", errorMessage);
        }
        if (extensionRequestId) {
          await publishExtensionDownloadStatus(extensionRequestId, {
            status: "error",
            error: errorMessage
          });
        }
        activeTasks.delete(id);
        downloadRecords.delete(id);
        resolve();
      } finally {
        polling = false;
      }
    }, 700);
  });
}

// ─────────────────────────────────────────────
// QUEUE ENGINE
// ─────────────────────────────────────────────

export function enqueue(task) {
  queue.push(task);
  processQueue();
  // `waiting` is true when the task is parked (queue paused or every slot busy)
  // instead of already running. Existing callers can ignore the return value.
  return { waiting: queue.includes(task) };
}

export function processQueue() {
  if (queuePaused) return;
  if (running >= MAX_CONCURRENT) return;
  if (!queue.length) return;

  const task = queue.shift();
  setRunning(running + 1);

  Promise.resolve()
    .then(task)
    .catch(error => {
      console.error("A download queue task failed unexpectedly:", error);
    })
    .finally(() => {
      setRunning(Math.max(0, running - 1));
      const nextRunning = running;
      if (nextRunning === 0 && queue.length === 0) {
        notifyQueueDone();
      }
      processQueue();
    });
}

// ─────────────────────────────────────────────
// PER-ITEM PAUSE / RESUME / CANCEL
// ─────────────────────────────────────────────

function wireQueueItemButtons(item, idHolder) {
  const pauseBtn  = item.querySelector(".item-pause-btn");
  const resumeBtn = item.querySelector(".item-resume-btn");
  const cancelBtn = item.querySelector(".item-cancel-btn");
  const retryBtn  = item.querySelector(".item-retry-btn");
  const closeBtn  = item.querySelector(".item-close-btn");

  pauseBtn?.addEventListener("click", () => {
    if (!idHolder.id) return;
    pauseDownloadItem(idHolder.id, item);
  });

  resumeBtn?.addEventListener("click", () => {
    if (!idHolder.id) return;
    resumeDownloadItem(idHolder.id, item);
  });

  cancelBtn?.addEventListener("click", () => {
    if (!idHolder.id) {
      idHolder.cancelledBeforeStart = true;
      setItemState(item, "cancelled");
      const cancelBtnEl = item.querySelector(".item-cancel-btn");
      if (cancelBtnEl) cancelBtnEl.disabled = true;
      return;
    }
    cancelDownloadItem(idHolder.id, item);
  });

  retryBtn?.addEventListener("click", () => {
    retryDownloadItem(item);
  });

  closeBtn?.addEventListener("click", () => {
    removeQueueItem(item, idHolder);
  });

  // Double-click to show yt-dlp terminal output
  item.addEventListener("dblclick", (e) => {
    if (e.target.closest("button") || e.target.closest(".progress-bar")) return;
    showDownloadLog(idHolder.id, item);
  });
}

export { wireQueueItemButtons };

async function pauseDownloadItem(id, item) {
  try {
    await invoke("pause_download", { id });
    const record = downloadRecords.get(id);
    if (record?.resumeData) {
      record.resumeData.progress = record.lastStatus || {
        status: "paused",
        overall_progress: Number(item.dataset.percent) || 0,
        progress_known: Number(item.dataset.percent) > 0,
        bytes_downloaded: Number(item.dataset.bytesDownloaded) || 0,
        total_bytes: Number(item.dataset.totalBytes) || 0
      };
      await updateDownloadHistoryStatus(id, "paused", {
        ...record.resumeData,
        downloadId: id
      });
    }
    const pauseBtn = item.querySelector(".item-pause-btn");
    if (pauseBtn) pauseBtn.disabled = true;
  } catch (err) {
    console.error("Pause failed:", err);
    alert("Could not pause this download: " + (err?.message || String(err)));
  }
}

export { pauseDownloadItem };

async function resumeDownloadItem(id, item) {
  const record = downloadRecords.get(id);
  if (!record) {
    console.error("No record found to resume id:", id);
    return;
  }

  setItemState(item, "queued");

  setActiveQueueCount(activeQueueCount + 1);
  queueCount.textContent = String(activeQueueCount);

  enqueue(async () => {
    try {
      if (record.resumeAfterRestart) {
        await startDownload(record.url, record.format, {
          queueItem: item,
          idHolder: record.idHolder,
          commandArgs: record.args,
          outputTemplate: record.resumeData.outputTemplate,
          duplicateMode: record.resumeData.duplicateMode,
          resumeId: id,
          resumeProgress: record.resumeData.progress,
          title: record.title,
          formatLabel: record.historyFormat,
          qualityLabel: record.historyQuality
        });
        return;
      }
      setItemState(item, "downloading");

      await invoke("resume_download", { id });

      await runDownloadPollLoop(
        id,
        item,
        record.url,
        record.extensionRequestId || "",
        record.scheduledJobId || ""
      );

    } catch (err) {
      console.error("Resume failed:", err);
      finishItem(item, { status: "failed", error: String(err?.message || err) });
      await updateDownloadHistoryStatus(id, "failed");
    } finally {
      setActiveQueueCount(activeQueueCount - 1);
      if (activeQueueCount < 0) setActiveQueueCount(0);
      queueCount.textContent = String(activeQueueCount);
    }
  });
}

export { resumeDownloadItem };

export async function restorePausedDownloads() {
  const entries = await getPausedResumeHistory();
  for (const entry of entries) {
    const resumeData = entry.resume_data;
    if (resumeData.engine !== "ytdlp" || !Array.isArray(resumeData.args)) continue;
    const item = createItem(entry.url, entry.title || entry.file_name);
    item.dataset.url = entry.url || "";
    item.dataset.downloadId = entry.download_id;
    item.dataset.videoTitle = entry.title || "";
    const progress = resumeData.progress || {};
    updateItem(item, {
      ...progress,
      status: "downloading",
      overall_progress: Number(progress.overall_progress) || 0,
      progress_known: progress.progress_known === true,
      bytes_downloaded: Number(progress.bytes_downloaded) || 0,
      total_bytes: Number(progress.total_bytes) || 0
    });
    setItemState(item, "paused");
    const idHolder = { id: entry.download_id, cancelledBeforeStart: false };
    wireQueueItemButtons(item, idHolder);
    const record = {
      id: entry.download_id,
      url: entry.url,
      format: resumeData.format || entry.format_id || "",
      args: resumeData.args,
      item,
      title: entry.title || entry.file_name || entry.url,
      historyFormat: resumeData.historyFormat || entry.format || "",
      historyQuality: resumeData.historyQuality || entry.quality || "",
      resumeData,
      lastStatus: progress,
      idHolder,
      resumeAfterRestart: true
    };
    downloadRecords.set(entry.download_id, record);
  }
}

async function cancelDownloadItem(id, item) {
  const bytesDownloaded = Number(item.dataset.bytesDownloaded || 0);
  const percent = Number(item.dataset.percent || 0);
  const significant = bytesDownloaded > 150 * 1024 * 1024 || percent > 30;

  if (significant) {
    const ok = await confirm(
      "Cancel download?",
      "Cancelling will delete all downloaded data for this item. Are you sure?"
    );
    if (!ok) return;
  }

  const record = downloadRecords.get(id);
  item.dataset.cancelRequested = "1";
  try {
    await invoke("cancel_download", { id, deleteFiles: true });
  } catch (err) {
    console.error("Cancel failed:", err);
    item.dataset.cancelRequested = "0";
    showToast(`Could not cancel this download: ${err?.message || String(err)}`, "error");
    return;
  }

  setItemState(item, "cancelled");
  await updateDownloadHistoryStatus(id, "cancelled");
  if (record?.scheduledJobId) {
    await updateScheduledDownloadResult(record.scheduledJobId, "cancelled", "The download was cancelled.");
  }
  if (record?.extensionRequestId) {
    await publishExtensionDownloadStatus(record.extensionRequestId, {
      status: "error",
      error: "Download was cancelled in Vid-dl."
    });
  }
  downloadRecords.delete(id);
  activeTasks.delete(id);

  setTimeout(() => { item.remove(); updateQueueEmptyState(); }, 250);
}

export { cancelDownloadItem };

// ─────────────────────────────────────────────
// RETRY & REMOVE
// ─────────────────────────────────────────────

function findRecordForItem(item) {
  for (const r of downloadRecords.values()) {
    if (r.item === item) return r;
  }
  return null;
}

function retryDownloadItem(item) {
  let record = findRecordForItem(item);
  for (const r of downloadRecords.values()) {
    if (r.item === item) { record = r; break; }
  }
  const url = record?.url || item.dataset.url || item.querySelector(".item-url")?.textContent || "";
  const format = record?.format || item.dataset.format || "";
  const playlistGroup = item.closest(".queue-playlist-group");
  const retryOptions = {
    commandArgs: record?.args,
    title: record?.title || item.dataset.videoTitle || "",
    formatLabel: record?.historyFormat || "",
    qualityLabel: record?.historyQuality || "",
    playlistGroup: playlistGroup || undefined
  };
  downloadRecords.forEach((r, k) => { if (r.item === item) downloadRecords.delete(k); });
  activeTasks.forEach((v, k) => { if (v === item) activeTasks.delete(k); });
  item.remove();
  if (playlistGroup) updatePlaylistQueueGroup(playlistGroup);
  else updateQueueEmptyState();
  startDownload(url, format, retryOptions);
}

export { retryDownloadItem };

async function removeQueueItem(item, idHolder) {
  const state = item.dataset.state;
  if (state === "downloading") {
    const ok = await confirm(
      "Cancel download?",
      "Are you sure of aborting the process? All downloaded data for this item will be deleted."
    );
    if (!ok) return;
    if (idHolder.id) {
      item.dataset.cancelRequested = "1";
      try {
        await invoke("cancel_download", { id: idHolder.id, deleteFiles: true });
      } catch (error) {
        item.dataset.cancelRequested = "0";
        showToast(`Could not cancel this download: ${error?.message || String(error)}`, "error");
        return;
      }
      await updateDownloadHistoryStatus(idHolder.id, "cancelled");
      downloadRecords.delete(idHolder.id);
      activeTasks.delete(idHolder.id);
    }
  } else if (state === "queued" || state === "paused") {
    if (!idHolder.id) {
      idHolder.cancelledBeforeStart = true;
    }
    if (idHolder.id) {
      try {
        await invoke("cancel_download", { id: idHolder.id, deleteFiles: true });
      } catch (error) {
        showToast(`Could not cancel this download: ${error?.message || String(error)}`, "error");
        return;
      }
      await updateDownloadHistoryStatus(idHolder.id, "cancelled");
      downloadRecords.delete(idHolder.id);
      activeTasks.delete(idHolder.id);
    }
  }
  const playlistGroup = item.closest(".queue-playlist-group");
  if (playlistGroup) {
    const total = Number(playlistGroup.dataset.totalVideos);
    if (Number.isFinite(total)) {
      playlistGroup.dataset.totalVideos = String(Math.max(0, total - 1));
    }
    if (state === "done") {
      playlistGroup.dataset.removedSuccessful = String(
        Number(playlistGroup.dataset.removedSuccessful || 0) + 1
      );
    }
  }
  item.remove();
  updateQueueEmptyState();
}

export { removeQueueItem };

// Shows/hides the "No ongoing downloads" placeholder — same style/behaviour
// as the History tab's empty state.
function updateQueueEmptyState() {
  queueEl.querySelectorAll(".queue-playlist-group").forEach(group => {
    updatePlaylistQueueGroup(group);
    if (!group.querySelector(".queue-item")) group.remove();
  });
  if (!emptyQueue) return;
  const hasItems = !!queueEl.querySelector(".queue-item")
    || !!document.querySelector("#aria2QueueJobs .http-job");
  emptyQueue.style.display = hasItems ? "none" : "";
}

window.addEventListener("aria2-queue-updated", updateQueueEmptyState);

function updatePlaylistQueueGroup(group) {
  if (!group) return;
  const items = Array.from(group.querySelectorAll(".queue-item"));
  const finished = items.filter(item =>
    ["done", "failed", "cancelled"].includes(item.dataset.state)
  ).length;
  const total = Number(group.dataset.totalVideos);
  const count = group.querySelector(".queue-playlist-count");
  if (count) count.textContent = `${finished} / ${Number.isFinite(total) ? total : items.length} videos finished`;
  if (
    Number.isFinite(total)
    && total > 0
    && finished >= total
    && group.dataset.playlistNotified !== "true"
  ) {
    group.dataset.playlistNotified = "true";
    const successful =
      Number(group.dataset.removedSuccessful || 0)
      + items.filter(item => item.dataset.state === "done").length;
    notifyPlaylistDone(
      group.querySelector(".queue-playlist-title")?.textContent,
      successful,
      total
    );
  }
}

// ─────────────────────────────────────────────
// DOWNLOAD LOG MODAL
// ─────────────────────────────────────────────

async function showDownloadLog(id, item) {
  const url = item.querySelector(".item-url")?.textContent || "";
  const state = item.dataset.state || "";

  // Remove any existing log modal
  document.getElementById("logModalOverlay")?.remove();

  const overlay = document.createElement("div");
  overlay.id = "logModalOverlay";
  overlay.className = "log-modal-overlay";
  overlay.innerHTML = `
    <div class="log-modal">
      <div class="log-modal-header">
        <span class="log-modal-title">yt-dlp output</span>
        <span class="log-modal-url">${escHtml(url)}</span>
        <button class="log-modal-copy" id="logModalCopy">Copy</button>
        <button class="log-modal-close" id="logModalClose">&times;</button>
      </div>
      <pre class="log-modal-content" id="logModalContent">Loading...</pre>
    </div>
  `;
  document.body.appendChild(overlay);

  const closeBtn = document.getElementById("logModalClose");
  const copyBtn = document.getElementById("logModalCopy");
  const contentEl = document.getElementById("logModalContent");

  closeBtn?.addEventListener("click", () => overlay.remove());
  copyBtn?.addEventListener("click", () => {
    const text = contentEl?.textContent || "";
    if (text) {
      navigator.clipboard.writeText(text).then(() => showToast("✓ Copied to Clipboard"));
    }
  });
  overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });
  document.addEventListener("keydown", function escHandler(e) {
    if (e.key === "Escape") { overlay.remove(); document.removeEventListener("keydown", escHandler); }
  });

  // Fetch the log if we have an id
  if (id) {
    try {
      const log = await invoke("get_download_log", { id });
      if (log && log.length) {
        contentEl.textContent = log.join("\n");
      } else {
        contentEl.textContent = state === "queued"
          ? "Download hasn't started yet — no output available."
          : "No output captured.";
      }
    } catch (err) {
      contentEl.textContent = `Failed to load log: ${err}`;
    }
  } else {
    contentEl.textContent = state === "queued"
      ? "Download hasn't started yet — no output available."
      : "No output captured.";
  }

  // Auto-scroll to bottom
  contentEl.scrollTop = contentEl.scrollHeight;
}

// ─────────────────────────────────────────────
// UI HELPERS
// ─────────────────────────────────────────────

export function createItem(url, title = "", options = {}) {
  const item = document.createElement("div");
  const playlistChild = Boolean(options.playlistGroup);
  const label = playlistChild ? title || url : url;

  item.className = "queue-item";
  if (playlistChild) item.classList.add("queue-item--playlist-video");
  item.classList.add("queue-item--entering");
  item.dataset.state = "queued";
  item.dataset.progressKind = "video-audio";
  item.dataset.percent = "0";
  item.dataset.bytesDownloaded = "0";
  item.dataset.failcount = "0";
  item.dataset.tooltip = "Double-click to view terminal output";

  item.innerHTML = playlistChild ? `
    <span class="item-status pending"></span>
    <button type="button" class="item-close-btn">&times;</button>
    <div class="queue-main">
      <div class="queue-top">
        <span class="item-url" title="${escHtml(url)}">${escHtml(label)}</span>
        <div class="queue-status-group">
          <span class="queue-state-label">Queued</span>
          <span class="queue-progress">--</span>
        </div>
      </div>
      <div class="playlist-video-progress queue-progress-section">
        <div class="progress-bar" role="progressbar" aria-label="Video download progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
          <div class="progress-fill"></div>
        </div>
      </div>
      <div class="playlist-video-size">
        <span class="playlist-video-size-label">Downloaded</span>
        <span class="queue-size">--</span>
      </div>
      <div class="queue-meta" hidden>
        <span class="queue-speed"></span>
        <span class="queue-eta">--</span>
      </div>
      <span class="queue-total-size" hidden></span>
      <div class="queue-item-controls">
        <button type="button" class="item-pause-btn item-ctrl-btn">
          <span class="item-ctrl-icon">⏸</span> Pause
        </button>
        <button type="button" class="item-resume-btn item-ctrl-btn" hidden>
          <span class="item-ctrl-icon">▶</span> Resume
        </button>
        <button type="button" class="item-cancel-btn item-ctrl-btn item-ctrl-btn-danger">
          <span class="item-ctrl-icon">✕</span> Cancel
        </button>
        <button type="button" class="item-retry-btn item-ctrl-btn" hidden>
          <span class="item-ctrl-icon">&#x21bb;</span> Retry
        </button>
      </div>
      <div class="queue-error" hidden></div>
    </div>
  ` : `
    <span class="item-status pending"></span>
    <button type="button" class="item-close-btn">&times;</button>
    <div class="queue-main">
      <div class="queue-top">
        <span class="item-url" title="${escHtml(url)}">${escHtml(label)}</span>
        <div class="queue-status-group">
          <span class="queue-state-label">Queued</span>
          <span class="queue-progress">--</span>
        </div>
      </div>
      <div class="queue-file-info" aria-label="Expected file sizes">
        <div class="queue-file-stat">
          <span class="queue-file-label">Video</span>
          <span class="queue-file-value queue-video-size">Unknown</span>
        </div>
        <div class="queue-file-stat">
          <span class="queue-file-label">Audio</span>
          <span class="queue-file-value queue-audio-size">Unknown</span>
        </div>
        <div class="queue-file-stat queue-file-stat-total">
          <span class="queue-file-label">Total</span>
          <span class="queue-file-value queue-total-size">Unknown</span>
        </div>
      </div>
      <div class="queue-progress-section">
        <div class="queue-progress-heading">
          <span>Overall progress</span>
        </div>
        <div class="progress-bar" role="progressbar" aria-label="Download progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
          <div class="progress-fill"></div>
        </div>
      </div>
      <div class="queue-meta">
        <div class="queue-stat queue-speed-stat">
          <span class="queue-stat-label">Speed</span>
          <span class="queue-speed">--</span>
        </div>
        <div class="queue-stat queue-transferred-stat">
          <span class="queue-stat-label">Downloaded</span>
          <span class="queue-size">-- / --</span>
        </div>
        <div class="queue-stat queue-eta-stat">
          <span class="queue-stat-label">Time remaining</span>
          <span class="queue-eta">--</span>
        </div>
      </div>
      <div class="queue-completed-summary" hidden></div>
      <div class="queue-item-controls">
        <button type="button" class="item-pause-btn item-ctrl-btn">
          <span class="item-ctrl-icon">⏸</span> Pause
        </button>
        <button type="button" class="item-resume-btn item-ctrl-btn" hidden>
          <span class="item-ctrl-icon">▶</span> Resume
        </button>
        <button type="button" class="item-cancel-btn item-ctrl-btn item-ctrl-btn-danger">
          <span class="item-ctrl-icon">✕</span> Cancel
        </button>
        <button type="button" class="item-retry-btn item-ctrl-btn" hidden>
          <span class="item-ctrl-icon">&#x21bb;</span> Retry
        </button>
      </div>
      <div class="queue-error" hidden></div>
    </div>
  `;

  const playlistItems = options.playlistGroup?.querySelector(".queue-playlist-items");
  (playlistItems || queueEl).appendChild(item);
  updateQueueEmptyState();
  updatePlaylistQueueGroup(options.playlistGroup);
  item.addEventListener("animationend", event => {
    if (event.animationName === "queue-item-enter") {
      item.classList.remove("queue-item--entering");
    }
  }, { once: true });

  return item;
}

export function setItemState(item, state) {
  item.dataset.state = state;
  updatePlaylistQueueGroup(item.closest(".queue-playlist-group"));

  const statusDot   = item.querySelector(".item-status");
  const stateLabel  = item.querySelector(".queue-state-label");
  const pauseBtn    = item.querySelector(".item-pause-btn");
  const resumeBtn   = item.querySelector(".item-resume-btn");
  const cancelBtn   = item.querySelector(".item-cancel-btn");
  const retryBtn    = item.querySelector(".item-retry-btn");

  const labels = {
    queued:      "Queued",
    starting:    "Preparing",
    downloading: "Downloading",
    processing:  "Processing",
    paused:      "Paused",
    done:        "Completed",
    failed:      "Failed",
    cancelled:   "Cancelled"
  };

  if (stateLabel) stateLabel.textContent = labels[state] || state;
  if (statusDot)  statusDot.className = `item-status ${state}`;

  if (pauseBtn) {
    pauseBtn.hidden = state !== "downloading" && state !== "queued" && state !== "starting";
    pauseBtn.disabled = state === "queued";
  }

  if (resumeBtn) {
    resumeBtn.hidden = state !== "paused";
    resumeBtn.disabled = false;
  }

  if (cancelBtn) {
    const terminal = state === "done" || state === "failed" || state === "cancelled";
    cancelBtn.hidden = terminal;
  }

  if (retryBtn) {
    retryBtn.hidden = state !== "failed";
  }
}

// Polling updates can outpace digit rolls, so live queue values stay readable.
function setItemLiveValue(item, selector, value) {
  const element = item.querySelector(selector);
  if (element) element.textContent = String(value);
}

export function updateItem(item, status) {
  const isDone = status.status === "done";
  const subtitleOnly = item.dataset.subtitleOnly === "1";
  const oPct = isDone ? 100 : Math.min(status.overall_progress ?? 0, 99);
  const progressKnown = isDone || status.progress_known === true;
  const phase = status.phase || "";

  // Whole estimated size priority: Rust's yt-dlp-queried total > the
  // frontend's format-based estimate > the raw filesize string.
  const rustTotal = subtitleOnly ? 0 : Number(status.estimated_total_bytes || status.total_bytes || 0);
  let uiTotal = subtitleOnly ? 0 : Number(item.dataset.totalBytes || 0);
  if (!subtitleOnly && rustTotal > 0) {
    uiTotal = rustTotal;
    item.dataset.totalBytes = String(rustTotal);
  }

  // Update texts
  const overallDisplay = progressKnown ? `${Math.round(oPct)}%` : "--";
  setItemLiveValue(item, ".queue-progress", overallDisplay);
  setItemLiveValue(item, ".queue-speed", formatSpeedToBits(status.speed, "--"));
  const downloadedBytes = Number(status.bytes_downloaded || 0);
  const sizeEl = item.querySelector(".queue-size");
  if (sizeEl) {
    if (uiTotal > 0) {
      setItemLiveValue(item, ".queue-size", `${formatFileSizeLabel(downloadedBytes || "0 B")} / ${formatFileSizeLabel(uiTotal)}`);
    } else if (downloadedBytes > 0) {
      setItemLiveValue(item, ".queue-size", formatFileSizeLabel(downloadedBytes));
    } else {
      setItemLiveValue(item, ".queue-size", "--");
    }
  }
  const eta = String(status.eta || "").trim();
  const etaElement = item.querySelector(".queue-eta");
  if (etaElement) etaElement.textContent =
    !eta || eta === "-" || /^unknown$/i.test(eta) ? "--" : eta;

  // Refine per-stream size labels with yt-dlp's queried expected sizes
  const expV = Number(status.expected_video_bytes || 0);
  const expA = Number(status.expected_audio_bytes || 0);
  if (!subtitleOnly && expV > 0) {
    item.dataset.videoBytes = String(expV);
    setItemLiveValue(item, ".queue-video-size", formatFileSizeLabel(expV));
  }
  if (!subtitleOnly && expA > 0) {
    item.dataset.audioBytes = String(expA);
    setItemLiveValue(item, ".queue-audio-size", formatFileSizeLabel(expA));
  }
  const totalSize = item.querySelector(".queue-total-size");
  if (totalSize) {
    const displayedTotal = subtitleOnly
      ? (downloadedBytes > 0 ? formatFileSizeLabel(downloadedBytes) : "Unknown")
      : uiTotal > 0 ? formatFileSizeLabel(uiTotal) : "Unknown";
    setItemLiveValue(item, ".queue-total-size", displayedTotal);
  }

  item.dataset.percent = String(oPct);
  if (typeof status.bytes_downloaded === "number") {
    item.dataset.bytesDownloaded = String(status.bytes_downloaded);
  }

  if (status.status === "downloading") setItemState(item, "downloading");
  else if (status.status === "starting") setItemState(item, "starting");
  else if (status.status === "queued") setItemState(item, "queued");
  else if (status.status === "processing") setItemState(item, "processing");

  // Keep the state label honest while yt-dlp is merging or post-processing.
  const stateLabel = item.querySelector(".queue-state-label");
  if (stateLabel && item.dataset.state === "downloading") {
    const processingPhase = ["merging", "cleaning", "postprocessing"].includes(phase);
    stateLabel.textContent = processingPhase ? "Processing" : "Downloading";
  } else if (stateLabel && item.dataset.state === "processing") {
    stateLabel.textContent = "Processing";
  }

  // Keep the single aggregate bar aligned with the percentage shown in the header.
  const progressBar = item.querySelector(".queue-progress-section .progress-bar");
  const overallFill = progressBar?.querySelector(".progress-fill");
  const visualPercent = progressKnown ? Math.min(Math.round(oPct), 100) : 0;
  if (overallFill) overallFill.style.width = `${visualPercent}%`;
  if (progressBar) {
    progressBar.setAttribute("aria-valuenow", String(visualPercent));
    progressBar.setAttribute("aria-valuetext", overallDisplay);
  }

  // Milestones based on overall progress
  const smallFile = typeof status.bytes_downloaded === "number" && status.bytes_downloaded < 50 * 1024 * 1024;
  if (!smallFile && status.status !== "done") {
    if (oPct >= 90 && !item.dataset.milestone90 && item.dataset.state !== "paused") {
      item.dataset.milestone90 = "1";
      const record = findRecordForItem(item);
      notifyMilestone(90, record?.title || "");
    }
    if (oPct >= 50 && !item.dataset.milestone50 && item.dataset.state !== "paused") {
      item.dataset.milestone50 = "1";
      const record = findRecordForItem(item);
      notifyMilestone(50, record?.title || "");
    }
  }
}

export function finishItem(item, status) {
  const done = status.status === "done";
  const ytdlpProducedOutput = Array.isArray(status.log)
    && status.log.some(line => String(line).trim().length > 0);
  const failedWithoutOutput = !done
    && !ytdlpProducedOutput
    && Number(status.bytes_downloaded || 0) === 0;
  const normalizedError = getUserFacingDownloadError(status.error);
  const errorMessage = failedWithoutOutput
    && item.dataset.authenticationEnabled === "1"
    && normalizedError !== DUPLICATE_FILE_MESSAGE
    ? [
      normalizedError,
      "No yt-dlp output was captured. Authentication may be causing this failure; try again with Authentication disabled in settings."
    ].filter(Boolean).join(" ")
    : normalizedError;

  setItemState(item, done ? "done" : "failed");

  const progressEl = item.querySelector(".queue-progress");
  if (progressEl) {
    progressEl.textContent = done
      ? "100%"
      : Number(item.dataset.percent) > 0
        ? `${Math.round(Number(item.dataset.percent))}%`
        : "--";
  }

  if (done) {
    const statusDot = item.querySelector(".item-status");
    if (statusDot && !statusDot.querySelector(".queue-success-mark")) {
      const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      icon.setAttribute("viewBox", "0 0 20 20");
      icon.setAttribute("aria-hidden", "true");
      icon.classList.add("queue-success-mark");

      const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      circle.setAttribute("cx", "10");
      circle.setAttribute("cy", "10");
      circle.setAttribute("r", "8.5");
      circle.setAttribute("pathLength", "1");
      circle.classList.add("queue-success-circle");

      const check = document.createElementNS("http://www.w3.org/2000/svg", "path");
      check.setAttribute("d", "m6 10.2 2.7 2.7 5.4-5.7");
      check.setAttribute("pathLength", "1");
      check.classList.add("queue-success-check");
      icon.append(circle, check);
      statusDot.appendChild(icon);
    }

    const sizeLabel = formatFileSizeLabel(status.bytes_downloaded || 0, "--");
    const timeLabel = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const totalSize = item.querySelector(".queue-total-size");
    if (totalSize) totalSize.textContent = sizeLabel;
    const metaEl = item.querySelector(".queue-meta");
    if (metaEl) metaEl.hidden = true;
    const summary = item.querySelector(".queue-completed-summary");
    if (summary) {
      summary.textContent = `${sizeLabel} • ${timeLabel}`;
      summary.hidden = false;
    }
  }

  const errorEl = item.querySelector(".queue-error");
  if (errorEl) {
    if (!done && errorMessage) {
      errorEl.textContent = errorMessage;
      errorEl.hidden = false;
    } else {
      errorEl.hidden = true;
      errorEl.textContent = "";
    }
  }

  if (!done) {
    const failCount = Number(item.dataset.failcount || 0) + 1;
    item.dataset.failcount = String(failCount);
    if (failCount >= 2) {
      setTimeout(() => {
        showRetryFailedDialog(item);
      }, 300);
    }
  }
}

async function showRetryFailedDialog(item) {
  const failCount = Number(item.dataset.failcount || 0);
  const idHolder = item.dataset;

  if (failCount >= 3) {
    showReportDialog(item, idHolder.id);
    return;
  }

  const ok = await confirm(
    "Download failed again",
    "The download failed multiple times. This may be due to a bug.\n\nPlease report this issue to help us fix it."
  );
  if (ok) {
    openReportUrl();
  }
}

function showReportDialog(item, id) {
  const overlay = document.createElement("div");
  overlay.className = "log-modal-overlay";
  overlay.innerHTML = `
    <div class="log-modal" style="max-width: 500px;">
      <div class="log-modal-header">
        <span class="log-modal-title">Report Issue</span>
        <button class="log-modal-close" id="reportClose">&times;</button>
      </div>
      <div style="padding: 18px; font-size: 13px; color: var(--text); line-height: 1.6;">
        <p style="margin: 0 0 12px;">The download failed multiple times. This may be a bug.</p>
        <p style="margin: 0 0 12px;"><strong>Steps to report:</strong></p>
        <ol style="margin: 0 0 14px; padding-left: 18px;">
          <li style="margin-bottom: 6px;">Click <strong>COPY LOGS</strong> below to copy the download output to your clipboard.</li>
          <li style="margin-bottom: 6px;">Go to <a class="setting-link" data-url="https://logpasta.com/" style="font-weight:500;">LogPasta</a> and paste the logs there.</li>
          <li style="margin-bottom: 6px;">Copy the LogPasta link and share it via the <a class="setting-link" data-url="https://vid-dl.pages.dev/report" style="font-weight:500;">G-Form</a> or <a class="setting-link" data-url="https://github.com/anomalyco/opencode/issues" style="font-weight:500;">GitHub issue</a>.</li>
        </ol>
        <div style="display: flex; gap: 10px;">
          <button id="reportCopyLogs" class="path-btn save" style="flex:1;">COPY LOGS</button>
          <button id="reportOpenForm" class="path-btn save" style="flex:1;">OPEN REPORT FORM</button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  overlay.querySelector("#reportClose")?.addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });

  overlay.querySelector("#reportCopyLogs")?.addEventListener("click", async () => {
    try {
      const log = await invoke("get_download_log", { id });
      const text = (log || []).join("\n");
      await navigator.clipboard.writeText(text);
      showToast("✓ Copied to Clipboard");
      const btn = overlay.querySelector("#reportCopyLogs");
      if (btn) { btn.textContent = "COPIED!"; setTimeout(() => { btn.textContent = "COPY LOGS"; }, 1500); }
    } catch (e) {
      console.error("Failed to copy logs:", e);
    }
  });

  overlay.querySelector("#reportOpenForm")?.addEventListener("click", () => {
    openReportUrl();
  });

  overlay.querySelectorAll("[data-url]").forEach(el => {
    el.addEventListener("click", (e) => {
      e.preventDefault();
      const url = el.dataset.url;
      if (window.__TAURI__?.shell?.open) {
        window.__TAURI__.shell.open(url);
      } else {
        window.open(url, "_blank");
      }
    });
  });
}

function openReportUrl() {
  try {
    if (window.__TAURI__?.shell?.open) {
      window.__TAURI__.shell.open("https://vid-dl.pages.dev/report");
    } else {
      window.open("https://vid-dl.pages.dev/report");
    }
  } catch (e) {
    console.error("Failed to open report URL:", e);
  }
}

// ─────────────────────────────────────────────
// QUEUE CONTROLS
// ─────────────────────────────────────────────

export function initQueueControls() {
  document.getElementById("clearQueueBtn")?.addEventListener("click", () => {
    const activeItems = queueEl.querySelectorAll(".queue-item");
    activeItems.forEach(item => {
      const state = item.dataset.state;
      if (state === "done" || state === "failed" || state === "cancelled") {
        item.remove();
      }
    });
    updateQueueEmptyState();
    if (!queueEl.children.length) {
      setActiveQueueCount(0);
      queueCount.textContent = "0";
    }
  });

  document.getElementById("pauseQueueBtn")?.addEventListener("click", () => {
    const paused = !queuePaused;
    setQueuePaused(paused);
    document.getElementById("pauseQueueBtn").textContent = paused ? "Resume" : "Pause";
    if (!paused) processQueue();
  });

  document.getElementById("cancelQueueBtn")?.addEventListener("click", async () => {
    const ok = await confirm("Cancel all?", "If you cancel, all queued download data will be erased.\nAre you sure you want to continue?");
    if (!ok) return;

    const activeIds = [...activeTasks.keys()];
    await Promise.allSettled(
      activeIds.map(id => invoke("cancel_download", { id, deleteFiles: true }))
    );
    activeTasks.clear();
    downloadRecords.clear();

    queue.length = 0;
    setActiveQueueCount(0);
    queueCount.textContent = "0";
    queueEl.innerHTML = "";
    updateQueueEmptyState();
  });
}

// ─────────────────────────────────────────────
// QUEUE ETA
// ─────────────────────────────────────────────

function parseEtaToSeconds(eta) {
  if (!eta || eta === "--" || eta === "-" || eta === "unknown") return 0;
  eta = String(eta).replace("ETA ", "").trim();
  let total = 0;
  let m = eta.match(/(\d+)\s*h/);
  if (m) total += parseInt(m[1]) * 3600;
  m = eta.match(/(\d+)\s*m/);
  if (m) total += parseInt(m[1]) * 60;
  m = eta.match(/(\d+)\s*s/);
  if (m) total += parseInt(m[1]);
  if (total === 0) { const n = parseInt(eta); if (!isNaN(n)) total = n; }
  return total;
}

function formatTotalEta(seconds) {
  if (seconds <= 0) return "";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const parts = [];
  if (h > 0) parts.push(`${h}h`);
  if (m > 0) parts.push(`${m}m`);
  if (s > 0 && h === 0) parts.push(`${s}mins`);
  return parts.join(" ") || "";
}

export function updateQueueEta() {
  const etaEl = document.getElementById("queueEta");
  if (!etaEl) return;
  const items = queueEl.querySelectorAll(".queue-item[data-state='downloading']");
  if (!items.length) { etaEl.hidden = true; return; }
  let total = 0;
  items.forEach(item => {
    const etaText = item.querySelector(".queue-eta")?.textContent || "";
    total += parseEtaToSeconds(etaText);
  });
  if (total > 0) {
    etaEl.textContent = `ETA ${formatTotalEta(total)}`;
    etaEl.hidden = false;
  } else {
    etaEl.hidden = true;
  }
}
