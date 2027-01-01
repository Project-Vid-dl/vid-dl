import { listen } from "./vendor/event.js";
import { showToast } from "./error-handling.js";
import { invoke } from "./vendor/core.js";
import { clearNetSpeed, recordNetSpeed, redrawStats } from "./net-monitor.js";
import { isAuthWallErrorText } from "./utils.js";

const panel = document.getElementById("terminalPanel");
const body = document.getElementById("terminalBody");
const closeBtn = document.getElementById("terminalCloseBtn");
const clearBtn = document.getElementById("terminalClearBtn");
const resizeHandle = document.getElementById("terminalResizeHandle");
const toggleCheckbox = document.getElementById("showLogs");

let visible = false;
let welcomed = false;

function isEnabled() {
  return toggleCheckbox?.checked ?? false;
}

function show() {
  if (!panel) return;
  panel.classList.add("open");
  visible = true;
  if (panel.dataset.view && panel.dataset.view !== "output") redrawStats();
}

function hide() {
  if (!panel) return;
  panel.classList.remove("open");
  visible = false;
}

function toggle() {
  if (visible) hide(); else show();
}

function clear() {
  if (!body) return;
  body.innerHTML = '<div class="terminal-welcome">Waiting for yt-dlp commands...</div>';
  welcomed = false;
}

function scrollToBottom() {
  if (body) body.scrollTop = body.scrollHeight;
}

function activeOutputSource() {
  const activePage = document.querySelector(".page.active")?.id;
  if (activePage === "page-http-torrent") return "aria2c";
  if (activePage === "page-video-processor") return "ffmpeg";
  return "yt-dlp";
}

function refreshOutputVisibility() {
  const source = activeOutputSource();
  body?.querySelectorAll(".terminal-line").forEach(line => {
    line.hidden = line.dataset.source?.toLowerCase() !== source;
  });
}

function appendLine(text, cls, source = "yt-dlp") {
  if (!body) return;
  const shouldFollowOutput =
    body.scrollHeight - body.scrollTop - body.clientHeight < 24;
  if (!welcomed) {
    body.innerHTML = "";
    welcomed = true;
  }
  const logicalLines = String(text).split(/\r\n?|\n/);
  for (const logicalLine of logicalLines) {
    const line = document.createElement("div");
    line.className = "terminal-line" + (cls ? " " + cls : "");
    line.dataset.source = source;
    line.hidden = source.toLowerCase() !== activeOutputSource();
    line.textContent = `[${source}] ${logicalLine}`;
    body.appendChild(line);
  }
  if (shouldFollowOutput) scrollToBottom();
}

const pageObserver = new MutationObserver(refreshOutputVisibility);
document.querySelectorAll(".page").forEach(page => {
  pageObserver.observe(page, { attributes: true, attributeFilter: ["class"] });
});

function appendCommand(cmd, source) {
  appendLine("$ " + cmd, "terminal-cmd", source);
}

function appendOutput(text, source) {
  appendLine(text, "terminal-output", source);
}

function appendError(text, source) {
  appendLine(text, "terminal-error", source);
}

function appendInfo(text, source) {
  appendLine(text, "terminal-info", source);
}

// ── Resize handle ──
if (resizeHandle && panel) {
  let startY = 0;
  let startH = 0;

  resizeHandle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    startY = e.clientY;
    startH = panel.offsetHeight;
    // Floor lives in CSS (.terminal-panel min-height) — read it here so the
    // two never drift apart.
    const minH = parseInt(getComputedStyle(panel).minHeight, 10) || 0;
    document.body.style.cursor = "ns-resize";
    document.body.style.userSelect = "none";

    const onMove = (e) => {
      const delta = startY - e.clientY;
      const newH = Math.min(
        Math.max(startH + delta, minH),
        Math.max(window.innerHeight * 0.6, minH)
      );
      panel.style.height = newH + "px";
    };

    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };

    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
}

// ── Buttons ──
closeBtn?.addEventListener("click", hide);
clearBtn?.addEventListener("click", clear);
document.getElementById("terminalCopyBtn")?.addEventListener("click", () => {
  const text = body?.innerText || "";
  if (text) {
    navigator.clipboard.writeText(text).then(() => showToast("✓ Copied to Clipboard"));
  }
});

// ── Tabs: Output / Bandwidth / Disk ──
const tabBtns = Array.from(document.querySelectorAll("[data-terminal-tab]"));
const statsView = document.getElementById("terminalStatsView");
tabBtns.forEach((btn) => {
  btn.addEventListener("click", () => {
    const view = btn.dataset.terminalTab;
    if (panel) panel.dataset.view = view;
    if (statsView && (view === "bandwidth" || view === "disk")) {
      statsView.dataset.statsPage = view;
    }
    tabBtns.forEach((b) => b.classList.toggle("active", b === btn));
    if (view === "bandwidth" || view === "disk") redrawStats();
  });
});

// ── Settings toggle ──
toggleCheckbox?.addEventListener("change", () => {
  if (toggleCheckbox.checked) {
    show();
  } else {
    hide();
  }
});

// ── Surface yt-dlp ERROR lines as toasts ──

let lastErrorToastAt = 0;
const errorToastSeen = new Map();

function surfaceErrorToast(line) {
  const text = String(line || "");
  if (!text.startsWith("ERROR:")) return;
  if (isAuthWallErrorText(text)) return;
  const now = Date.now();
  if (now - lastErrorToastAt < 2500) return;
  const msg = text.replace(/^ERROR:\s*/, "").trim();
  if (!msg) return;
  const prev = errorToastSeen.get(msg) || 0;
  if (now - prev < 15000) return;
  if (errorToastSeen.size > 200) errorToastSeen.clear();
  errorToastSeen.set(msg, now);
  lastErrorToastAt = now;
  showToast(msg.length > 200 ? msg.slice(0, 200).trimEnd() + "\u2026" : msg, "error");
}

function activePageId() {
  return document.querySelector(".page.active")?.id;
}

function appendEngineLog({ source, line, kind }) {
  if (line == null) return;
  const engine = String(source || "engine");
  if (isEnabled() && engine.toLowerCase() === activeOutputSource()) show();
  if (kind === "stderr") appendError(line, engine);
  else if (kind === "info") appendInfo(line, engine);
  else if (kind === "cmd") appendCommand(line, engine);
  else appendOutput(line, engine);
}

// ── Listen for Rust events ──
listen("ytdlp-log", (event) => {
  const { line, kind } = event.payload || {};
  if (line == null) return;

  if (kind === "stderr") surfaceErrorToast(line);

  // Always append to buffer, only auto-show if enabled
  if (isEnabled() && activeOutputSource() === "yt-dlp") {
    show();
  }

  if (kind === "cmd") {
    appendCommand(line, "yt-dlp");
  } else if (kind === "stderr") {
    appendError(line, "yt-dlp");
  } else if (kind === "info") {
    appendInfo(line, "yt-dlp");
  } else {
    appendOutput(line, "yt-dlp");
  }
});

listen("engine-log", (event) => appendEngineLog(event.payload || {}));

listen("aria2-output", (event) => {
  const payload = event.payload;
  const line = typeof payload === "string" ? payload : payload?.line;
  if (line == null) return;
  appendOutput(String(line), "aria2c");
});

listen("aria2-progress", (event) => {
  const payload = event.payload || {};
  const jobId = String(payload.jobId || "unknown");
  const id = `aria2:${jobId}`;
  const active = payload.status !== "completed" && payload.status !== "error";
  invoke("set_aria2_active", { jobId, active }).catch(() => {});
  if (payload.status === "completed" || payload.status === "error") {
    clearNetSpeed(id);
  } else if (payload.speed) {
    const speed = String(payload.speed);
    recordNetSpeed(id, /\/s$/i.test(speed) ? speed : `${speed}/s`);
  }
  if (isEnabled() && active && activePageId() === "page-http-torrent") show();
});

// ── Keyboard shortcut: Ctrl+` to toggle ──
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "`") {
    e.preventDefault();
    toggle();
  }
});

export { show, hide, toggle, clear };
