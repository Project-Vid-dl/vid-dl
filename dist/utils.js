import { formatBytesForDisplay } from "./units.js";

export function escHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;");
}

export function formatBatchBytes(bytes) {
  return formatBytesForDisplay(bytes);
}

export function getFormatBytes(format) {
  return Number(format?.filesize || format?.filesize_approx || format?._estimated_filesize || 0);
}

export function formatYtdlpCommand(args) {
  return "yt-dlp " + args.map(arg => {
    if (
      arg.includes(" ") ||
      arg.startsWith("http://") ||
      arg.startsWith("https://")
    ) {
      return `"${arg}"`;
    }
    return arg;
  }).join(" ");
}

export function extractTitle(url) {
  try {
    const u = new URL(url);

    if (
      u.hostname.includes("youtube") ||
      u.hostname.includes("youtu.be")
    ) {
      return "YouTube Video";
    }

    if (u.hostname.includes("tiktok")) {
      return "TikTok Video";
    }

    if (u.hostname.includes("facebook")) {
      return "Facebook Video";
    }

    return u.hostname.replace("www.", "");
  } catch {
    return "Unknown Video";
  }
}

export function yieldToMain() {
  return new Promise(resolve => {
    requestAnimationFrame(() => setTimeout(resolve, 0));
  });
}

// ─────────────────────────────────────────────
// AUTH-WALL ERROR DETECTION
// ─────────────────────────────────────────────
// yt-dlp messages that mean "this content is behind a login wall" — cookies,
// cookie.txt or .netrc would fix it. Shared by the smart-auth fetch retry
// and the terminal's error-toast filter so the raw text never surfaces.
const AUTH_WALL_MARKERS = [
  "sign in to confirm",
  "age-restricted",
  "age restricted",
  "login required",
  "please log in",
  "loginwall",
  "use --cookies",
  "cookies-from-browser",
  "cookies from browser",
  "private video",
  "members-only",
  "members only",
  "join this channel",
  "premium content",
  "youtube premium",
  "requires premium"
];

export function isAuthWallErrorText(text) {
  const s = String(text || "").toLowerCase();
  return AUTH_WALL_MARKERS.some(m => s.includes(m));
}

export async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let index = 0;

  async function worker() {
    while (index < items.length) {
      const current = index++;
      results[current] = await fn(items[current], current);
    }
  }

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    () => worker()
  );
  await Promise.all(workers);
  return results;
}

// ─────────────────────────────────────────────
// UNIVERSAL LIQUID PILL HIGHLIGHT
// ─────────────────────────────────────────────
// Drop a <span class="liquid-pill"> inside any position:relative container,
// then call moveLiquidPill(pill, targetEl, opts) whenever the active item
// changes. The pill stretches across the gap mid-flight (union of the old
// and new spans), overshoots slightly, then settles on the target.
//
// opts:
//   axis    — "x" for horizontal segments (width + translateX),
//             "y" for vertical lists (top + height). Default "x".
//   animate — false to jump instantly (first paint / reopen). Default true.
//   duration— ms; defaults to 520 (x) / 480 (y).
export function moveLiquidPill(pill, target, opts = {}) {
  if (!pill || !target) return;
  const axisY = opts.axis === "y";
  const animate = opts.animate !== false;
  const duration = opts.duration ?? (axisY ? 480 : 520);

  const to = axisY ? target.offsetTop : target.offsetLeft;
  const size = axisY ? target.offsetHeight : target.offsetWidth;
  if (!size) return;

  const posKey  = axisY ? "top" : "x";
  const sizeKey = axisY ? "h"  : "w";
  const fromPos  = Number(pill.dataset[posKey]);
  const fromSize = Number(pill.dataset[sizeKey]);
  const hasFrom = Number.isFinite(fromPos) && Number.isFinite(fromSize) && fromSize > 0;

  if (axisY) {
    pill.style.top = `${to}px`;
    pill.style.height = `${size}px`;
  } else {
    pill.style.width = `${size}px`;
    pill.style.transform = `translateX(${to}px)`;
  }
  pill.dataset[posKey] = String(to);
  pill.dataset[sizeKey] = String(size);

  if (!animate || !hasFrom) return;
  if (Math.abs(to - fromPos) < 2 && Math.abs(size - fromSize) < 2) return;

  const edge1 = Math.min(fromPos, to);
  const edge2 = Math.max(fromPos + fromSize, to + size);

  const kf = (pos, sz, offset, easing) => axisY
    ? { top: `${pos}px`, height: `${sz}px`, offset, easing }
    : { width: `${sz}px`, transform: `translateX(${pos}px)`, offset, easing };

  pill.getAnimations().forEach(a => a.cancel());
  pill.animate([
    kf(fromPos, fromSize, 0, "cubic-bezier(.4,.05,.3,1)"),
    kf(edge1, edge2 - edge1, 0.5, "cubic-bezier(.2,.9,.35,1.18)"),
    kf(to, size, 1)
  ], { duration });
}
