// Unit multipliers:
// - KB/MB/GB/TB are treated as decimal (1000^n) — used by some formatted
//   strings and legacy stored values.
// - KiB/MiB/GiB/TiB are binary (1024^n) — these are explicitly handled
//   according to yt-dlp-style outputs.
const BINARY_UNITS = {
  B: 1,
  KB: 1000,
  MB: 1000 ** 2,
  GB: 1000 ** 3,
  TB: 1000 ** 4,

  KIB: 1024,
  MIB: 1024 ** 2,
  GIB: 1024 ** 3,
  TIB: 1024 ** 4
};

/**
 * Convert yt-dlp-style size strings to raw bytes.
 * Binary units are powers of 1024; callers should keep using bytes after this.
 */
export function parseFileSizeToBytes(size) {
  if (typeof size === "number") {
    return Number.isFinite(size) && size > 0 ? Math.round(size) : 0;
  }

  if (!size || typeof size !== "string") return 0;

  const normalized = size.trim();
  if (!normalized || normalized === "-" || /^unknown$/i.test(normalized)) return 0;

  const match = normalized.match(/^([\d.]+)\s*(B|KB|KIB|MB|MIB|GB|GIB|TB|TIB)$/i);
  if (!match) return 0;

  const value = Number.parseFloat(match[1]);
  const unit = match[2].toUpperCase();

  if (!Number.isFinite(value)) return 0;
  return Math.round(value * (BINARY_UNITS[unit] || 1));
}

/**
 * Format raw bytes with binary thresholds, but user-friendly unit labels.
 * The UI shows KB/MB/GB/TB, never KiB/MiB/GiB/TiB.
 */
export function formatBytesForDisplay(bytes, fallback = "Unknown") {
  const numericBytes = Number(bytes);
  if (!Number.isFinite(numericBytes) || numericBytes < 0) return fallback;

  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = numericBytes;
  let unitIndex = 0;

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }

  if (unitIndex === 0) return `${Math.round(value)} B`;

  const rounded = value.toFixed(2);
  return `${rounded.replace(/\.?0+$/, "")} ${units[unitIndex]}`;
}

/**
 * Convert a yt-dlp speed string (B/s, KiB/s, MiB/s, GiB/s) to a bit-rate
 * display string (Kbps, Mbps, Gbps).
 *
 *   "112.25KiB/s" → "919.55 Kbps"
 *   "7.27MiB/s"   → "61.01 Mbps"
 *   "1.2GiB/s"    → "10.32 Gbps"
 */
export function formatSpeedToBits(speed, fallback = "--") {
  if (!speed || speed === "-" || speed === "Unknown") return fallback;

  const s = speed.trim();
  // Match patterns like "7.27MiB/s", "112.25KiB/s", "1.2GiB/s", "500B/s"
  const m = s.match(/^([\d.]+)\s*([KMG]?i?B)\/s$/i);
  if (!m) return fallback;

  const value = Number.parseFloat(m[1]);
  if (!Number.isFinite(value) || value < 0) return fallback;

  const unit = m[2].toUpperCase();

  // Convert to bits (bytes × 8)
  const bits = value * (BINARY_UNITS[unit] || 1) * 8;

  // Format in decimal bit units
  const bitUnits = ["bps", "Kbps", "Mbps", "Gbps"];
  let v = bits;
  let i = 0;
  while (v >= 1000 && i < bitUnits.length - 1) {
    v /= 1000;
    i++;
  }

  if (i === 0) return `${Math.round(v)} ${bitUnits[i]}`;
  const rounded = v.toFixed(2);
  return `${rounded.replace(/\.?0+$/, "")} ${bitUnits[i]}`;
}

/**
 * Normalize existing labels by converting size strings to bytes once, then
 * formatting from bytes. Non-size text passes through for old history entries.
 */
export function formatFileSizeLabel(size, fallback = "Unknown") {
  const bytes = parseFileSizeToBytes(size);
  if (bytes > 0) return formatBytesForDisplay(bytes, fallback);
  return size && size !== "-" ? String(size) : fallback;
}
