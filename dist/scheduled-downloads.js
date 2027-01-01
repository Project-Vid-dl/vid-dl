import { invoke } from "./vendor/core.js";
import { listen } from "./vendor/event.js";
import { showConfirm, showToast } from "./error-handling.js";
import { getSettingsFromUI } from "./settings-sidepanel.js";
import {
  buildArgs,
  ensureVideoIncludesAudio,
  getSelectedFormatDetails
} from "./fetch-formats.js";
import {
  activeSource,
  activeQueueCount,
  currentVideoTitle,
  fetchedFormatsByUrl,
  lastFetchedFormats,
  lastFetchedUrl,
  setActiveQueueCount
} from "./state.js";
import { formatBytesForDisplay } from "./units.js";

const SPEED_UNITS = {
  "KB/s": 1000,
  "MB/s": 1000 ** 2,
  "GB/s": 1000 ** 3
};

let modal = null;
let refreshInProgress = false;
let scheduledDownloadProcessingReady = false;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}

function localDateTimeValue(date = new Date()) {
  const pad = number => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:00`;
}

function formatScheduledAt(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

function formatDuration(seconds) {
  let remaining = Math.max(0, Math.ceil(seconds));
  const days = Math.floor(remaining / 86400);
  remaining %= 86400;
  const hours = Math.floor(remaining / 3600);
  remaining %= 3600;
  const minutes = Math.floor(remaining / 60);
  const secs = remaining % 60;
  const parts = [];
  if (days) parts.push(`${days} day${days === 1 ? "" : "s"}`);
  if (hours) parts.push(`${hours} hour${hours === 1 ? "" : "s"}`);
  if (minutes) parts.push(`${minutes} minute${minutes === 1 ? "" : "s"}`);
  if (secs || !parts.length) parts.push(`${secs} second${secs === 1 ? "" : "s"}`);
  return parts.slice(0, 2).join(" ");
}

function updateSpeedEstimate(form) {
  const mode = form.querySelector("#scheduleSpeedMode").value;
  const custom = form.querySelector("#scheduleSpeedCustom");
  const estimate = form.querySelector("#scheduleEstimate");
  const row = form.querySelector("#scheduleCustomSpeedRow");
  const sizeBytes = Number(form.dataset.sizeBytes) || 0;
  row.hidden = mode !== "custom";
  estimate.hidden = mode !== "custom";
  if (mode !== "custom") return;

  const amount = Number(custom.value);
  const multiplier = SPEED_UNITS[form.querySelector("#scheduleSpeedUnit").value];
  if (!Number.isFinite(amount) || amount <= 0 || !sizeBytes || !multiplier) {
    estimate.textContent = sizeBytes
      ? "Estimated download time: enter a valid speed limit."
      : "Estimated download time: unavailable because the selected file size is unknown.";
    return;
  }
  estimate.textContent =
    `Estimated download time: about ${formatDuration(sizeBytes / (amount * multiplier))}. This is an estimate, not a guaranteed completion time.`;
}

function setRateLimitArguments(args, bytesPerSecond, url) {
  const output = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--limit-rate") {
      index += 1;
      continue;
    }
    if (argument.startsWith("--limit-rate=")) continue;
    output.push(argument);
  }
  if (!bytesPerSecond) return output;
  const urlIndex = output.lastIndexOf(url);
  const insertAt = urlIndex === -1 ? output.length : urlIndex;
  output.splice(insertAt, 0, "--limit-rate", String(bytesPerSecond));
  return output;
}

function selectedDownload() {
  const input = document.getElementById("url");
  const url = input?.value.trim() || "";
  const format = window.selectedFormatId;
  if (!url || !/^https?:\/\//i.test(url)) {
    throw new Error("Enter a valid video URL before scheduling a download.");
  }
  if (!format) throw new Error("Select a download format before scheduling it.");

  const settings = getSettingsFromUI();
  const formats = fetchedFormatsByUrl.get(url)
    || (lastFetchedUrl === url ? lastFetchedFormats : null)
    || [];
  const details = getSelectedFormatDetails(format, formats);
  const resolvedFormat = ensureVideoIncludesAudio(format, formats);
  const args = setRateLimitArguments(
    buildArgs(url, resolvedFormat, settings, null, { suppressLog: true }),
    0,
    url
  );
  return {
    id: crypto.randomUUID(),
    url,
    format: String(format),
    title: currentVideoTitle || url,
    sizeBytes: Number(details?.sizeBytes) || 0,
    formatLabel: details?.formatLabel || "",
    qualityLabel: details?.qualityLabel || "",
    commandArgs: args,
    direct: false,
    speedLimit: null,
    status: "scheduled",
    result: ""
  };
}

function parseSpeedLimit(label) {
  const match = String(label || "").match(/^(\d+(?:\.\d+)?)\s+(KB\/s|MB\/s|GB\/s)$/);
  if (!match) return null;
  const bytesPerSecond = Number(match[1]) * SPEED_UNITS[match[2]];
  return Number.isSafeInteger(Math.round(bytesPerSecond))
    ? { amount: match[1], unit: match[2], bytesPerSecond: Math.round(bytesPerSecond) }
    : null;
}

function removeModal() {
  if (!modal) return;
  modal.remove();
  modal = null;
}

function openScheduleModal(existing = null) {
  let source;
  try {
    source = existing ? { ...existing } : selectedDownload();
  } catch (error) {
    showToast(error?.message || String(error), "error");
    return;
  }

  const now = new Date();
  const minDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const defaultDateTime = new Date(now.getTime() + 60 * 60 * 1000);
  const parts = (source.scheduledAt || localDateTimeValue(defaultDateTime)).split("T");
  const speed = parseSpeedLimit(source.speedLimit);
  const dateValue = parts[0] || localDateTimeValue(defaultDateTime).slice(0, 10);
  const timeValue = (parts[1] || localDateTimeValue(defaultDateTime).slice(11, 16)).slice(0, 5);
  const sizeText = source.sizeBytes > 0
    ? formatBytesForDisplay(source.sizeBytes)
    : "Unknown";
  const formId = "scheduleDownloadForm";

  modal = document.createElement("div");
  modal.className = "schedule-modal-overlay";
  modal.innerHTML = `
    <form class="schedule-modal" id="${formId}" role="dialog" aria-modal="true" aria-labelledby="scheduleModalTitle">
      <header class="schedule-modal-header">
        <h2 class="schedule-modal-title" id="scheduleModalTitle">${existing ? "Edit Scheduled Download" : "Schedule Download"}</h2>
        <button type="button" class="schedule-modal-close" aria-label="Close">&times;</button>
      </header>
      <div class="schedule-field">
        <span class="schedule-field-label">Scheduled date and local time</span>
        <div class="schedule-date-grid">
          <input class="schedule-input" id="scheduleDate" type="date" min="${minDate}" value="${escapeHtml(dateValue)}" required aria-label="Scheduled date">
          <input class="schedule-input" id="scheduleTime" type="time" value="${escapeHtml(timeValue)}" required aria-label="Scheduled time">
        </div>
      </div>
      <div class="schedule-field">
        <label for="scheduleSpeedMode">Download speed limit</label>
        <select class="schedule-select" id="scheduleSpeedMode">
          <option value="none">No limit</option>
          <option value="custom">Custom speed limit</option>
        </select>
        <div class="schedule-speed-grid" id="scheduleCustomSpeedRow" hidden>
          <input class="schedule-input" id="scheduleSpeedCustom" type="number" min="0.001" max="1000000" step="any" placeholder="Speed" aria-label="Speed limit">
          <select class="schedule-select" id="scheduleSpeedUnit" aria-label="Speed unit">
            <option>KB/s</option><option>MB/s</option><option>GB/s</option>
          </select>
        </div>
        <div class="schedule-info-box">
          <div><strong>Selected file size:</strong> <span id="scheduleSize">${escapeHtml(sizeText)}</span></div>
          <div class="schedule-estimate" id="scheduleEstimate" hidden></div>
        </div>
      </div>
      <label class="schedule-mode-toggle">
        <input id="scheduleDirectMode" type="checkbox">
        <span><strong>Run directly through yt-dlp only</strong><br>Run the scheduled download independently without opening Vid-dl or using its download queue.</span>
      </label>
      <div class="schedule-direct-info" id="scheduleDirectInfo" hidden>
        This download will not appear in Vid-dl's download queue or history. Live progress and Vid-dl download statistics will not be available.
      </div>
      <div class="schedule-modal-error" id="scheduleModalError" role="alert"></div>
      <footer class="schedule-modal-actions">
        <button type="button" class="schedule-secondary-btn" data-schedule-cancel>Cancel</button>
        <button type="submit" class="schedule-primary-btn">${existing ? "Save Schedule" : "Add to Scheduler"}</button>
      </footer>
    </form>`;
  modal.querySelector("#scheduleDownloadForm").dataset.sizeBytes = String(source.sizeBytes || 0);
  document.body.appendChild(modal);

  const form = modal.querySelector("#scheduleDownloadForm");
  const speedMode = form.querySelector("#scheduleSpeedMode");
  if (speed) {
    speedMode.value = "custom";
    form.querySelector("#scheduleSpeedCustom").value = speed.amount;
    form.querySelector("#scheduleSpeedUnit").value = speed.unit;
  }
  window.CustomDropdown?.init(form);
  const directMode = form.querySelector("#scheduleDirectMode");
  directMode.checked = Boolean(source.direct);
  form.querySelector("#scheduleDirectInfo").hidden = !directMode.checked;
  directMode.addEventListener("change", () => {
    form.querySelector("#scheduleDirectInfo").hidden = !directMode.checked;
  });
  speedMode.addEventListener("change", () => updateSpeedEstimate(form));
  form.querySelector("#scheduleSpeedCustom").addEventListener("input", () => updateSpeedEstimate(form));
  form.querySelector("#scheduleSpeedUnit").addEventListener("change", () => updateSpeedEstimate(form));
  form.querySelector(".schedule-modal-close").addEventListener("click", removeModal);
  form.querySelector("[data-schedule-cancel]").addEventListener("click", removeModal);
  modal.addEventListener("click", event => {
    if (event.target === modal) removeModal();
  });
  modal.addEventListener("keydown", event => {
    if (event.key === "Escape") removeModal();
  });
  updateSpeedEstimate(form);
  form.querySelector("#scheduleDate").focus();

  form.addEventListener("submit", async event => {
    event.preventDefault();
    const errorEl = form.querySelector("#scheduleModalError");
    const submit = form.querySelector('[type="submit"]');
    errorEl.textContent = "";
    const date = form.querySelector("#scheduleDate").value;
    const time = form.querySelector("#scheduleTime").value;
    if (!date || !time) {
      errorEl.textContent = "Choose both a date and a time.";
      return;
    }

    const localDate = new Date(`${date}T${time}:00`);
    if (Number.isNaN(localDate.getTime())
        || localDate.getFullYear() !== Number(date.slice(0, 4))
        || localDate.getMonth() + 1 !== Number(date.slice(5, 7))
        || localDate.getDate() !== Number(date.slice(8, 10))
        || localDate.getHours() !== Number(time.slice(0, 2))
        || localDate.getMinutes() !== Number(time.slice(3, 5))) {
      errorEl.textContent = "That local time does not exist, possibly because of a daylight-saving clock change.";
      return;
    }
    if (localDate.getTime() <= Date.now()) {
      errorEl.textContent = "Choose a future date and time.";
      return;
    }

    let speedLimit = null;
    let rateBytes = 0;
    if (speedMode.value === "custom") {
      const amount = Number(form.querySelector("#scheduleSpeedCustom").value);
      const unit = form.querySelector("#scheduleSpeedUnit").value;
      rateBytes = Math.round(amount * SPEED_UNITS[unit]);
      if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000 || !Number.isSafeInteger(rateBytes)) {
        errorEl.textContent = "Enter a valid speed limit greater than zero.";
        return;
      }
      speedLimit = `${amount} ${unit}`;
    }

    const commandArgs = existing
      ? [...existing.commandArgs]
      : [...source.commandArgs];
    const updatedArgs = setRateLimitArguments(commandArgs, rateBytes, source.url);
    submit.disabled = true;
    submit.textContent = existing ? "Saving..." : "Registering...";
    try {
      await invoke("save_scheduled_download", {
        job: {
          ...source,
          scheduledAt: `${date}T${time}:00`,
          direct: directMode.checked,
          speedLimit,
          commandArgs: updatedArgs,
          status: "scheduled",
          result: ""
        }
      });
      removeModal();
      await refreshScheduledDownloads();
      showToast(existing ? "Scheduled download updated." : "Download added to Scheduler.");
    } catch (error) {
      errorEl.textContent = error?.message || String(error);
      submit.disabled = false;
      submit.textContent = existing ? "Save Schedule" : "Add to Scheduler";
    }
  });
}

function renderScheduledDownload(job) {
  const isPending = job.status === "scheduled" || job.status === "disabled";
  const actions = [];
  if (job.status === "scheduled") {
    actions.push(`<button type="button" class="scheduled-download-action" data-action="pause" data-id="${escapeHtml(job.id)}">Pause</button>`);
  } else if (job.status === "disabled") {
    actions.push(`<button type="button" class="scheduled-download-action" data-action="resume" data-id="${escapeHtml(job.id)}">Resume</button>`);
  } else if (job.status === "running" && job.direct) {
    actions.push(`<button type="button" class="scheduled-download-action" data-action="cancel" data-id="${escapeHtml(job.id)}">Cancel</button>`);
  }
  if (isPending) {
    actions.push(`<button type="button" class="scheduled-download-action" data-action="edit" data-id="${escapeHtml(job.id)}">Edit</button>`);
  }
  if (job.status !== "queued" && job.status !== "running") {
    actions.push(`<button type="button" class="scheduled-download-action" data-action="delete" data-id="${escapeHtml(job.id)}">Delete</button>`);
  }
  const modeLabel = job.direct ? "Direct yt-dlp" : "Vid-dl managed";
  const sizeLabel = job.sizeBytes > 0 ? formatBytesForDisplay(job.sizeBytes) : "Unknown";
  return `
    <article class="scheduled-download-card">
      <div class="scheduled-download-card-header">
        <div class="scheduled-download-card-title" title="${escapeHtml(job.title || job.url)}">${escapeHtml(job.title || job.url)}</div>
        <span class="scheduled-download-status">${escapeHtml(job.status)}</span>
      </div>
      <div class="scheduled-download-card-meta">${escapeHtml(formatScheduledAt(job.scheduledAt))} · ${modeLabel}${job.speedLimit ? ` · ${escapeHtml(job.speedLimit)}` : ""}</div>
      <details class="scheduled-download-card-details">
        <summary>Schedule details</summary>
        <p>${escapeHtml(job.url)}</p>
        <p>Selected file size: ${escapeHtml(sizeLabel)}</p>
        <p>Format: ${escapeHtml(job.formatLabel || job.format)}${job.qualityLabel ? ` · ${escapeHtml(job.qualityLabel)}` : ""}</p>
        ${job.result ? `<p>Result: ${escapeHtml(job.result)}</p>` : ""}
      </details>
      <div class="scheduled-download-card-actions">${actions.join("")}</div>
    </article>`;
}

export async function refreshScheduledDownloads() {
  if (refreshInProgress) return;
  refreshInProgress = true;
  const list = document.getElementById("scheduledDownloadsList");
  const section = document.getElementById("scheduledDownloadsSection");
  if (!list || !section) {
    refreshInProgress = false;
    return;
  }
  try {
    const jobs = await invoke("list_scheduled_downloads");
    jobs.sort((left, right) => String(left.scheduledAt).localeCompare(String(right.scheduledAt)));
    list.innerHTML = jobs.map(renderScheduledDownload).join("");
    section.hidden = jobs.length === 0;
  } catch (error) {
    console.error("Could not load scheduled downloads:", error);
    list.replaceChildren();
    section.hidden = true;
  } finally {
    refreshInProgress = false;
  }
}

async function handleScheduleAction(event) {
  const button = event.target.closest("[data-action][data-id]");
  if (!button) return;
  const { action, id } = button.dataset;
  button.disabled = true;
  try {
    if (action === "pause" || action === "resume") {
      await invoke("set_scheduled_download_enabled", {
        id,
        enabled: action === "resume"
      });
      showToast(action === "pause" ? "Scheduled download paused." : "Scheduled download resumed.");
    } else if (action === "cancel") {
      await invoke("cancel_scheduled_download", { id });
      showToast("Direct scheduled download cancelled.");
    } else if (action === "delete") {
      const accepted = await showConfirm(
        "Delete scheduled download?",
        "This removes the scheduled task and its saved schedule. It does not delete downloaded files."
      );
      if (!accepted) return;
      await invoke("delete_scheduled_download", { id });
      showToast("Scheduled download deleted.");
    } else if (action === "edit") {
      const jobs = await invoke("list_scheduled_downloads");
      const job = jobs.find(candidate => candidate.id === id);
      if (!job) throw new Error("That scheduled download no longer exists.");
      openScheduleModal(job);
    }
    await refreshScheduledDownloads();
  } catch (error) {
    console.error("Scheduled-download action failed:", error);
    showToast(error?.message || String(error), "error");
    button.disabled = false;
  }
}

export async function processPendingScheduledDownloads() {
  if (!scheduledDownloadProcessingReady) return;
  try {
    const jobs = await invoke("claim_pending_scheduled_downloads");
    if (!jobs.length) return;
    window.dispatchEvent(new Event("scheduled-downloads-claimed"));
    const { startDownload, enqueue } = await import("./download-queue.js");
    for (const job of jobs) {
      setActiveQueueCount(activeQueueCount + 1);
      const count = document.getElementById("queueCount");
      if (count) count.textContent = String(activeQueueCount);
      enqueue(async () => {
        try {
          await invoke("set_scheduled_download_result", {
            id: job.id,
            status: "running",
            result: null
          });
          refreshScheduledDownloads();
          await startDownload(job.url, job.format, {
            commandArgs: job.commandArgs,
            title: job.title,
            filesize: job.sizeBytes,
            formatLabel: job.formatLabel,
            qualityLabel: job.qualityLabel,
            scheduledJobId: job.id,
            duplicateMode: "rename"
          });
        } catch (error) {
          console.error("Could not start scheduled download:", error);
          await invoke("set_scheduled_download_result", {
            id: job.id,
            status: "failed",
            result: error?.message || String(error)
          }).catch(reportError => console.error("Could not save scheduled-download failure:", reportError));
        } finally {
          const nextCount = Math.max(0, activeQueueCount - 1);
          setActiveQueueCount(nextCount);
          if (count) count.textContent = String(nextCount);
          refreshScheduledDownloads();
        }
      });
    }
  } catch (error) {
    console.error("Could not claim scheduled downloads:", error);
    showToast("A scheduled download could not be started. Check the queue and app logs.", "error");
  }
}

export function initScheduledDownloads() {
  document.addEventListener("click", event => {
    if (event.target.closest("#scheduleDownloadBtn")) {
      if (activeSource === "other" || activeSource === "generic") {
        const source = document.querySelector(".hero")?.dataset.source;
        if (source !== activeSource) return;
      }
      openScheduleModal();
      return;
    }
    if (event.target.closest("#refreshScheduledDownloads")) {
      refreshScheduledDownloads();
      return;
    }
    if (event.target.closest("#scheduledDownloadsList")) {
      handleScheduleAction(event);
    }
  });
  listen("scheduled-download-request", processPendingScheduledDownloads).catch(error => {
    console.error("Could not listen for scheduled-download launches:", error);
  });
  window.addEventListener("scheduled-download-status-changed", refreshScheduledDownloads);
  refreshScheduledDownloads();
  window.setInterval(refreshScheduledDownloads, 30000);
}

export function startScheduledDownloadProcessing() {
  scheduledDownloadProcessingReady = true;
  window.setInterval(processPendingScheduledDownloads, 5000);
  return invoke("recover_interrupted_scheduled_downloads")
    .then(recovered => {
      if (recovered.length) refreshScheduledDownloads();
      return processPendingScheduledDownloads();
    })
    .catch(error => {
      console.error("Could not recover interrupted scheduled downloads:", error);
      showToast("Could not check the state of previous scheduled downloads.", "error");
      return processPendingScheduledDownloads();
    });
}
