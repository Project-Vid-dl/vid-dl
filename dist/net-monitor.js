// ─────────────────────────────────────────────
// TERMINAL MONITOR — Bandwidth tab + Disk tab (Task-Manager-style graphs)
//
//   Bandwidth: the frontend already receives yt-dlp speed strings per
//   download from the poll loop (runDownloadPollLoop → check_download_status).
//   recordNetSpeed() stores them; a 1 Hz tick sums the live ones into a
//   sample ring (300 samples = 5 minutes) and redraws the graph.
//
//   Disk: a 1 Hz tick calls the Rust `get_disk_io` command, which returns
//   cumulative read/write byte totals for the download process tree
//   (yt-dlp + its ffmpeg children + our post-merge ffmpeg). Rates are
//   derived from the deltas; session totals accumulate the same deltas.
//   The disk tab plots the total disk rate (read + write) the same way.
//
//   Each graph: variable auto-max recomputed from the visible window only,
//   10 low-opacity horizontal grid lines (max/10), in-canvas labels
//   (auto max top-right, 0 bottom-right, window label bottom-left).
//   DPR note: the canvas buffer is sized × devicePixelRatio, so the context
//   transform MUST be re-applied after every resize — otherwise the drawing
//   only covers the top-left 1/dpr fraction of the box (negative space on
//   125%/150% scaled displays).
// ─────────────────────────────────────────────
import { invoke } from "./vendor/core.js";
import { formatBytesForDisplay } from "./units.js";

const STALE_MS = 2500;      // poll loop runs every 700ms; 2.5s = dead
const MAX_SAMPLES = 300;    // 5 minutes @ 1 Hz

const SPEED_RE = /^([\d.]+)\s*([KMGT]?i?B)\/s$/i;
const UNIT_BYTES = {
  B: 1,
  KB: 1000, KIB: 1024,
  MB: 1e6, MIB: 1048576,
  GB: 1e9, GIB: 1073741824,
  TB: 1e12, TIB: 1099511627776
};

// downloadId -> { bps, ts }
const speeds = new Map();

// disk state (cumulative counters → rates + session totals)
let lastIo = null;
let lastIoT = 0;
let diskReadBps = 0;
let diskWriteBps = 0;
let sessionRead = 0;
let sessionWrite = 0;
let diskProcesses = 0;

// session bandwidth: integral of the sampled rate = internet usage
let sessionBytes = 0;
let lastTickT = 0;

let ticking = false;

// ── graph instances ──
// One per tab: independent samples, window (60/300s) and canvas.
function graph(ids) {
  return {
    valueEl: document.getElementById(ids.value),
    peakEl: document.getElementById(ids.peak),
    segEl: document.getElementById(ids.seg),
    canvas: document.getElementById(ids.canvas),
    detailEl: ids.detail ? document.getElementById(ids.detail) : null,
    ctx: null,
    w: 0,
    h: 0,
    window: 60,
    samples: []
  };
}

let bwGraph = null;
let diskGraph = null;

// ── parsing / formatting ──

function parseSpeedBps(raw) {
  if (raw == null) return 0;
  const m = String(raw).trim().match(SPEED_RE);
  if (!m) return 0;
  const value = parseFloat(m[1]);
  if (!isFinite(value)) return 0;
  return value * (UNIT_BYTES[m[2].toUpperCase()] ?? 1);
}

function trimNum(s) {
  return s.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}

// Decimal MB/s per spec (bytes/second → MB/s = /1e6).
function fmtRate(bps) {
  if (!(bps > 0)) return "0 B/s";
  const mb = bps / 1e6;
  if (mb >= 100) return `${Math.round(mb)} MB/s`;
  if (mb >= 10) return `${trimNum(mb.toFixed(1))} MB/s`;
  if (mb >= 1) return `${trimNum(mb.toFixed(2))} MB/s`;
  if (bps >= 1e3) return `${trimNum((bps / 1e3).toFixed(1))} KB/s`;
  return `${Math.round(bps)} B/s`;
}

function niceCeilMB(mbps) {
  if (!(mbps > 0)) return 1;
  const exp = Math.floor(Math.log10(mbps));
  const pow = 10 ** exp;
  const n = mbps / pow;
  const mult = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return mult * pow;
}

// ── public API (called from the download poll loop) ──

export function recordNetSpeed(id, speed) {
  speeds.set(String(id), { bps: parseSpeedBps(speed), ts: Date.now() });
}

export function clearNetSpeed(id) {
  speeds.delete(String(id));
}

function currentBps() {
  return bwGraph?.samples.length ? bwGraph.samples[bwGraph.samples.length - 1] : 0;
}

// ── theme helpers (graphs adapt to dark/light) ──

function panelEl() {
  return document.querySelector(".terminal-panel") || document.body;
}

function getAccent() {
  const v = getComputedStyle(panelEl()).getPropertyValue("--accent").trim();
  return v || "#3b82f6";
}

function isDarkBg() {
  // Theme is toggled via body.light-theme (style.css). Fallback: brightness
  // of --text (bright text = dark theme) — never trust the panel background,
  // .terminal-panel uses an undefined var(--bg1) and resolves transparent.
  if (document.body) {
    if (document.body.classList.contains("light-theme")) return false;
    if (document.body.classList.contains("dark-theme")) return true;
  }
  const raw =
    getComputedStyle(panelEl()).getPropertyValue("--text").trim() || "#e8e8ec";
  let r = 0;
  let g = 0;
  let b = 0;
  const hex = raw.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    let h = hex[1];
    if (h.length === 3) h = h.split("").map((c) => c + c).join("");
    r = parseInt(h.slice(0, 2), 16);
    g = parseInt(h.slice(2, 4), 16);
    b = parseInt(h.slice(4, 6), 16);
  } else {
    const rgb = raw.match(/rgba?\(\s*(\d+)\s*[,\s]\s*(\d+)\s*[,\s]\s*(\d+)/);
    if (rgb) {
      r = Number(rgb[1]);
      g = Number(rgb[2]);
      b = Number(rgb[3]);
    }
  }
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 128;
}

// ── text rows (values shown before each graph) ──

function updateText() {
  if (bwGraph?.valueEl) bwGraph.valueEl.textContent = fmtRate(currentBps());
  if (bwGraph?.detailEl) {
    bwGraph.detailEl.textContent =
      `session: ${formatBytesForDisplay(sessionBytes, "0 B")} downloaded`;
  }
  if (diskGraph?.valueEl) diskGraph.valueEl.textContent = fmtRate(diskReadBps + diskWriteBps);
  if (diskGraph?.detailEl) {
    let detail =
      `Read ${fmtRate(diskReadBps)} \u00B7 Write ${fmtRate(diskWriteBps)}` +
      ` \u00B7 session: ${formatBytesForDisplay(sessionRead, "0 B")} read, ` +
      `${formatBytesForDisplay(sessionWrite, "0 B")} written`;
    detail += diskProcesses > 0 ? ` \u00B7 ${diskProcesses} process${diskProcesses === 1 ? "" : "es"}` : "";
    diskGraph.detailEl.textContent = detail;
  }
}

// ── graph drawing ──

function resizeGraph(g) {
  if (!g?.canvas || !g.canvas.parentElement) return;
  const rect = g.canvas.parentElement.getBoundingClientRect();
  const w = Math.floor(rect.width);
  const h = Math.floor(rect.height);
  if (w < 10 || h < 10) {   // hidden tab/panel: skip, redraw on reveal
    g.w = 0;
    g.h = 0;
    return;
  }
  if (w === g.w && h === g.h) return;
  g.w = w;
  g.h = h;
  const dpr = window.devicePixelRatio || 1;
  g.canvas.width = Math.floor(w * dpr);
  g.canvas.height = Math.floor(h * dpr);
  g.canvas.style.width = `${w}px`;
  g.canvas.style.height = `${h}px`;
  g.ctx = g.canvas.getContext("2d");
  // buffer is dpr× larger than logical coords: map 1 unit → dpr pixels
  g.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function drawLabels(g, w, h, maxBps) {
  const ctx = g.ctx;
  const dark = isDarkBg();
  ctx.font = '10px "Segoe UI", system-ui, sans-serif';
  ctx.textBaseline = "alphabetic";
  ctx.shadowColor = dark ? "rgba(0,0,0,0.75)" : "rgba(255,255,255,0.9)";
  ctx.shadowBlur = 2;
  ctx.fillStyle = dark ? "rgba(230,230,238,0.85)" : "rgba(25,25,35,0.9)";
  ctx.textAlign = "right";
  ctx.fillText(fmtRate(maxBps), w - 6, 13);   // top-right: auto max
  ctx.fillText("0", w - 6, h - 5);            // bottom-right: zero
  ctx.textAlign = "left";
  ctx.fillText(g.window === 60 ? "60 seconds" : "5 minutes", 6, h - 5);
  ctx.shadowBlur = 0;
}

function drawGraph(g) {
  const ctx = g?.ctx;
  if (!ctx || !g.w || !g.h) return;
  const w = g.w;
  const h = g.h;
  ctx.clearRect(0, 0, w, h);

  const n = Math.min(g.window, g.samples.length);
  const start = g.samples.length - n;

  // auto-max: nice ceiling recomputed from the VISIBLE window only,
  // so the scale shrinks when a spike scrolls out of view.
  let peak = 0;
  for (let i = start; i < g.samples.length; i++) {
    if (g.samples[i] > peak) peak = g.samples[i];
  }
  const maxBps = niceCeilMB(peak / 1e6) * 1e6;
  if (g.peakEl) g.peakEl.textContent = peak > 0 ? `Peak ${fmtRate(peak)}` : "";

  // 10 horizontal grid lines (max/10 each) + 10 vertical columns
  const dark = isDarkBg();
  ctx.strokeStyle = dark ? "rgba(150,150,160,0.16)" : "rgba(70,70,90,0.14)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 0; i <= 10; i++) {
    const y = Math.round((i / 10) * (h - 1)) + 0.5;
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
  }
  for (let i = 0; i <= 10; i++) {
    const x = Math.round((i / 10) * (w - 1)) + 0.5;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
  }
  ctx.stroke();

  if (n > 0) {
    const step = g.window > 1 ? (w - 2) / (g.window - 1) : 0;
    const xOf = (i) => w - 1 - (n - 1 - i) * step;
    const yOf = (v) => {
      const r = Math.min(1, Math.max(0, v / maxBps));
      return h - 1 - r * (h - 2);
    };
    const accent = getAccent();

    if (n === 1) {
      ctx.fillStyle = accent;
      ctx.fillRect(xOf(0) - 1, yOf(g.samples[start]) - 1, 2, 2);
    } else {
      // area fill
      ctx.beginPath();
      ctx.moveTo(xOf(0), yOf(g.samples[start]));
      for (let i = 1; i < n; i++) ctx.lineTo(xOf(i), yOf(g.samples[start + i]));
      ctx.save();
      ctx.lineTo(xOf(n - 1), h);
      ctx.lineTo(xOf(0), h);
      ctx.closePath();
      ctx.globalAlpha = 0.18;
      ctx.fillStyle = accent;
      ctx.fill();
      ctx.restore();

      // line
      ctx.beginPath();
      ctx.moveTo(xOf(0), yOf(g.samples[start]));
      for (let i = 1; i < n; i++) ctx.lineTo(xOf(i), yOf(g.samples[start + i]));
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.5;
      ctx.lineJoin = "round";
      ctx.stroke();
    }
  }

  drawLabels(g, w, h, maxBps);
}

// ── 1 Hz tick ──

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const now = Date.now();

    // session bandwidth: integrate the current rate over the tick interval
    const dt = lastTickT ? Math.min(5, (now - lastTickT) / 1000) : 0;
    lastTickT = now;

    // sum live download speeds, prune stale entries
    let total = 0;
    for (const [id, s] of speeds) {
      if (now - s.ts > STALE_MS) speeds.delete(id);
      else total += s.bps;
    }
    sessionBytes += total * dt;
    bwGraph.samples.push(total);
    if (bwGraph.samples.length > MAX_SAMPLES) {
      bwGraph.samples.splice(0, bwGraph.samples.length - MAX_SAMPLES);
    }

    // disk counters → rates + session totals
    try {
      const io = await invoke("get_disk_io");
      const read = Number(io?.read_bytes) || 0;
      const write = Number(io?.write_bytes) || 0;
      if (lastIo) {
        const dt = Math.max(0.4, (now - lastIoT) / 1000);
        // process exits lower the cumulative sum: clamp at 0
        const dr = Math.max(0, read - lastIo.read_bytes);
        const dw = Math.max(0, write - lastIo.write_bytes);
        diskReadBps = dr / dt;
        diskWriteBps = dw / dt;
        sessionRead += dr;
        sessionWrite += dw;
      }
      diskProcesses = Number(io?.processes) || 0;
      lastIo = { read_bytes: read, write_bytes: write };
      lastIoT = now;
    } catch {
      // command unavailable (old binary): keep last known values
    }

    diskGraph.samples.push(diskReadBps + diskWriteBps);
    if (diskGraph.samples.length > MAX_SAMPLES) {
      diskGraph.samples.splice(0, diskGraph.samples.length - MAX_SAMPLES);
    }

    updateText();
    drawGraph(bwGraph);
    drawGraph(diskGraph);
  } finally {
    ticking = false;
  }
}

// ── public redraw (tab switches / panel opens call this) ──

export function redrawStats() {
  resizeGraph(bwGraph);
  resizeGraph(diskGraph);
  updateText();
  drawGraph(bwGraph);
  drawGraph(diskGraph);
}

// ── init ──

function wireSeg(g) {
  g.segEl?.querySelectorAll(".terminal-stats-seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const v = Number(btn.dataset.bwWindow);
      if (v !== 60 && v !== 300) return;
      g.window = v;
      g.segEl.querySelectorAll(".terminal-stats-seg-btn").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      drawGraph(g);
    });
  });
}

function init() {
  bwGraph = graph({
    value: "bwValue", peak: "bwPeak", seg: "bwWindowSeg",
    canvas: "bwGraph", detail: "bwDetail"
  });
  diskGraph = graph({
    value: "diskValue", peak: "diskPeak", seg: "diskWindowSeg",
    canvas: "diskGraph", detail: "diskDetail"
  });
  if (!bwGraph.canvas || !diskGraph.canvas) return;

  if (window.ResizeObserver) {
    const ro = new ResizeObserver(() => {
      resizeGraph(bwGraph);
      resizeGraph(diskGraph);
      drawGraph(bwGraph);
      drawGraph(diskGraph);
    });
    if (bwGraph.canvas.parentElement) ro.observe(bwGraph.canvas.parentElement);
    if (diskGraph.canvas.parentElement) ro.observe(diskGraph.canvas.parentElement);
  }
  window.addEventListener("resize", redrawStats);

  wireSeg(bwGraph);
  wireSeg(diskGraph);

  updateText();
  tick();
  setInterval(tick, 1000);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
