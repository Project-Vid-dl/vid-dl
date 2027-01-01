import { invoke } from "./vendor/core.js";
import { formatFileSizeLabel } from "./units.js";

const $ = id => document.getElementById(id);
let initialized = false;
let requestVersion = 0;
let registrationDate = null;
let statistics = null;
let chartMode = "size";

const reducedMotion = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// Counts a number up (or between values) so updates feel alive.
function tween(el, target, format) {
  if (!el) return;
  const to = Number(target) || 0;
  const stored = Number(el.dataset.value);
  const from = Number.isFinite(stored) && el.dataset.value !== undefined ? stored : 0;
  cancelAnimationFrame(el._raf);
  el.dataset.value = String(to);
  if (reducedMotion() || document.hidden || from === to) {
    el.textContent = format(to);
    return;
  }
  const started = performance.now();
  const duration = 650;
  const step = now => {
    const t = Math.min(1, (now - started) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = format(from + (to - from) * eased);
    if (t < 1) el._raf = requestAnimationFrame(step);
  };
  el._raf = requestAnimationFrame(step);
}

const formatCount = value => Math.round(value).toLocaleString();
const formatBytes = value => formatFileSizeLabel(Math.round(value));

function formatPercent(value) {
  if (value > 0 && value < 0.1) return "<0.1%";
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)}%`;
}

function domainInitial(domain) {
  const clean = String(domain || "").replace(/^www\./i, "");
  const first = clean.match(/[a-z0-9]/i);
  return first ? first[0].toUpperCase() : "–";
}

function domainIcon(domain) {
  const host = String(domain || "").toLowerCase().replace(/^www\./, "");
  if (host === "youtube.com" || host === "youtu.be" || host.endsWith(".youtube.com")) return "youtube.svg";
  if (host === "facebook.com" || host === "fb.watch" || host.endsWith(".facebook.com")) return "facebook.svg";
  if (host === "instagram.com" || host.endsWith(".instagram.com")) return "instagram.svg";
  if (host === "tiktok.com" || host.endsWith(".tiktok.com")) return "tiktok.svg";
  if (host === "vimeo.com" || host.endsWith(".vimeo.com")) return "vimeo.svg";
  if (host === "twitch.tv" || host.endsWith(".twitch.tv")) return "twitch.svg";
  if (host === "x.com" || host.endsWith(".x.com") || host === "twitter.com" || host.endsWith(".twitter.com")) return "x.svg";
  if (host === "bittorrent" || host === "torrent") return "torrent.svg";
  return "";
}

function setLoading(isLoading) {
  $("homeStatisticsContent")?.classList.toggle("is-loading", isLoading);
}

function localDateKey(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

export function getStatisticsDateRange(
  period,
  now = new Date(),
  customStartValue = "",
  customEndValue = ""
) {
  const today = startOfDay(now);
  const tomorrow = new Date(today);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (period === "lifetime") return [new Date(0), tomorrow];
  if (period === "today") return [today, tomorrow];
  if (period === "yesterday") {
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    return [yesterday, today];
  }

  const mondayOffset = (today.getDay() + 6) % 7;
  const thisWeek = new Date(today);
  thisWeek.setDate(thisWeek.getDate() - mondayOffset);
  if (period === "this-week") {
    const nextWeek = new Date(thisWeek);
    nextWeek.setDate(nextWeek.getDate() + 7);
    return [thisWeek, nextWeek];
  }
  if (period === "last-week") {
    const lastWeek = new Date(thisWeek);
    lastWeek.setDate(lastWeek.getDate() - 7);
    return [lastWeek, thisWeek];
  }
  if (period === "last-7-days" || period === "last-30-days") {
    const start = new Date(today);
    start.setDate(start.getDate() - (period === "last-7-days" ? 6 : 29));
    return [start, tomorrow];
  }
  if (period === "this-month") {
    return [
      new Date(today.getFullYear(), today.getMonth(), 1),
      new Date(today.getFullYear(), today.getMonth() + 1, 1)
    ];
  }
  if (period === "last-month") {
    return [
      new Date(today.getFullYear(), today.getMonth() - 1, 1),
      new Date(today.getFullYear(), today.getMonth(), 1)
    ];
  }
  if (period === "custom") {
    if (!customStartValue || !customEndValue) return null;
    const start = new Date(`${customStartValue}T00:00:00`);
    const end = new Date(`${customEndValue}T00:00:00`);
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start > end) {
      return null;
    }
    end.setDate(end.getDate() + 1);
    return [start, end];
  }
  return [today, tomorrow];
}

function setDateError(message = "") {
  const error = $("homeStatisticsDateError");
  if (!error) return;
  error.textContent = message;
  error.hidden = !message;
}

function setStatisticsError(message = "") {
  const error = $("homeStatisticsError");
  if (!error) return;
  error.textContent = message;
  error.hidden = !message;
  $("homeStatisticsContent").hidden = Boolean(message);
  if (message) setLoading(false);
}

function setTotals() {
  if (!statistics) return;
  const totalCount = Number(statistics.total_file_count || 0);
  const totalBytes = Number(statistics.total_bytes || 0);
  const periodCount = Number(statistics.period_file_count || 0);
  const periodBytes = Number(statistics.period_bytes || 0);

  tween($("homeStatisticsTotalCount"), totalCount, formatCount);
  tween($("homeStatisticsTotalBytes"), totalBytes, formatBytes);
  tween($("homeStatisticsPeriodCount"), periodCount, formatCount);
  tween($("homeStatisticsPeriodBytes"), periodBytes, formatBytes);

  // Name of the selected period on the hero card.
  const periodSelect = $("homeStatisticsPeriod");
  const periodLabel = $("homeStatisticsPeriodLabel");
  if (periodLabel) {
    periodLabel.textContent = periodSelect?.selectedOptions?.[0]?.textContent?.trim() || "Selected period";
  }

  // Share of the period within all-time downloads.
  const share = totalCount > 0 ? Math.min(100, (periodCount / totalCount) * 100) : 0;
  $("homeStatisticsShareFill")?.style.setProperty("--w", `${periodCount > 0 ? Math.max(share, 2) : 0}%`);
  const shareText = $("homeStatisticsShareText");
  if (shareText) {
    shareText.textContent = totalCount > 0
      ? `${formatPercent(share)} of all-time downloads`
      : "No downloads yet";
  }

  // Average file size in the period.
  const average = $("homeStatisticsAvgSize");
  if (average) {
    if (periodCount > 0) tween(average, periodBytes / periodCount, formatBytes);
    else { cancelAnimationFrame(average._raf); delete average.dataset.value; average.textContent = "—"; }
  }

  // Top source (by size) in the period.
  const top = [...(statistics.domains || [])]
    .filter(row => Number(row.bytes) > 0)
    .sort((left, right) => right.bytes - left.bytes || left.domain.localeCompare(right.domain))[0];
  const topName = $("homeStatisticsTopDomain");
  const topNote = $("homeStatisticsTopShare");
  const topAvatar = $("homeStatisticsTopAvatar");
  if (topName && topNote && topAvatar) {
    if (top) {
      topName.textContent = top.domain;
      const icon = domainIcon(top.domain);
      topAvatar.classList.toggle("has-icon", Boolean(icon));
      if (icon) {
        topAvatar.textContent = "";
        topAvatar.style.setProperty("--source-icon", `url("./icons/${icon}")`);
      } else {
        topAvatar.style.removeProperty("--source-icon");
        topAvatar.textContent = domainInitial(top.domain);
      }
      topNote.textContent = periodBytes > 0
        ? `${formatPercent((top.bytes / periodBytes) * 100)} of period size · ${formatFileSizeLabel(top.bytes)}`
        : formatFileSizeLabel(top.bytes);
    } else {
      topName.textContent = "—";
      topAvatar.classList.remove("has-icon");
      topAvatar.style.removeProperty("--source-icon");
      topAvatar.textContent = "–";
      topNote.textContent = "No downloads in this period";
    }
  }
}

function donutPath(startAngle, endAngle, outerRadius, innerRadius) {
  const point = (radius, angle) => [
    80 + radius * Math.cos(angle),
    80 + radius * Math.sin(angle)
  ];
  const [outerStartX, outerStartY] = point(outerRadius, startAngle);
  const [outerEndX, outerEndY] = point(outerRadius, endAngle);
  const [innerEndX, innerEndY] = point(innerRadius, endAngle);
  const [innerStartX, innerStartY] = point(innerRadius, startAngle);
  const largeArc = endAngle - startAngle > Math.PI ? 1 : 0;

  if (endAngle - startAngle >= Math.PI * 2 - 0.00001) {
    const middle = startAngle + Math.PI;
    const [outerMiddleX, outerMiddleY] = point(outerRadius, middle);
    const [innerMiddleX, innerMiddleY] = point(innerRadius, middle);
    return [
      `M ${outerStartX} ${outerStartY}`,
      `A ${outerRadius} ${outerRadius} 0 1 1 ${outerMiddleX} ${outerMiddleY}`,
      `A ${outerRadius} ${outerRadius} 0 1 1 ${outerStartX} ${outerStartY}`,
      `L ${innerStartX} ${innerStartY}`,
      `A ${innerRadius} ${innerRadius} 0 1 0 ${innerMiddleX} ${innerMiddleY}`,
      `A ${innerRadius} ${innerRadius} 0 1 0 ${innerStartX} ${innerStartY}`,
      "Z"
    ].join(" ");
  }

  return [
    `M ${outerStartX} ${outerStartY}`,
    `A ${outerRadius} ${outerRadius} 0 ${largeArc} 1 ${outerEndX} ${outerEndY}`,
    `L ${innerEndX} ${innerEndY}`,
    `A ${innerRadius} ${innerRadius} 0 ${largeArc} 0 ${innerStartX} ${innerStartY}`,
    "Z"
  ].join(" ");
}

function renderChart() {
  const svg = $("homeStatisticsChart");
  const empty = $("homeStatisticsEmpty");
  const wrap = $("homeStatisticsChartWrap");
  const legend = $("homeStatisticsLegend");
  const centerValue = $("homeStatisticsCenterValue");
  const centerLabel = $("homeStatisticsCenterLabel");
  const centerShare = $("homeStatisticsCenterShare");
  if (!svg || !empty || !wrap || !legend) return;
  svg.replaceChildren();
  legend.replaceChildren();

  const valueKey = chartMode === "size" ? "bytes" : "file_count";
  const total = Number(chartMode === "size" ? statistics?.period_bytes : statistics?.period_file_count) || 0;
  const rows = [...(statistics?.domains || [])]
    .filter(row => Number(row[valueKey]) > 0)
    .sort((left, right) => right[valueKey] - left[valueKey] || left.domain.localeCompare(right.domain));

  $("homeStatisticsChartTitle").textContent = chartMode === "size" ? "Downloads by size" : "Downloads by file count";
  document.querySelectorAll("#homeStatisticsChartMode [data-mode]").forEach(button => {
    button.setAttribute("aria-pressed", String(button.dataset.mode === chartMode));
  });
  empty.hidden = total > 0;
  svg.hidden = total <= 0;
  wrap.hidden = total <= 0;
  legend.hidden = total <= 0;
  if (total <= 0) return;

  const formatAmount = value => chartMode === "size"
    ? formatFileSizeLabel(value)
    : `${value.toLocaleString()} ${value === 1 ? "file" : "files"}`;

  // Domains below 1% share an "Other" slice. Individual domains at or above
  // 1% keep their own colour.
  const combinedRows = [];
  const slices = [];
  rows.forEach(row => {
    const value = Number(row[valueKey]) || 0;
    const share = total > 0 ? (value / total) * 100 : 0;
    if (share < 1) {
      combinedRows.push(row);
      return;
    }
    slices.push({
      label: row.domain,
      value,
      color: `var(--stat-${slices.length + 1})`
    });
  });
  const otherIndex = slices.length;
  const rest = combinedRows;
  if (rest.length) {
    slices.push({
      label: `Other (${rest.length})`,
      value: rest.reduce((sum, row) => sum + (Number(row[valueKey]) || 0), 0),
      color: "var(--stat-other)"
    });
  }

  const segments = [];
  const legendItems = [];
  const legendSliceIndexes = [];

  function setActive(index) {
    const active = Number.isInteger(index);
    if (active) svg.setAttribute("data-active", ""); else svg.removeAttribute("data-active");
    segments.forEach((segment, i) => segment.classList.toggle("is-active", i === index));
    legendItems.forEach((item, i) => {
      item.classList.toggle("is-active", active && legendSliceIndexes[i] === index);
    });
    if (!centerValue || !centerLabel || !centerShare) return;
    if (active) {
      const slice = slices[index];
      centerValue.textContent = formatAmount(slice.value);
      centerLabel.textContent = slice.label;
      centerShare.textContent = formatPercent((slice.value / total) * 100);
    } else {
      centerValue.textContent = chartMode === "size" ? formatFileSizeLabel(total) : total.toLocaleString();
      centerLabel.textContent = chartMode === "size" ? "Total size" : total === 1 ? "File" : "Files";
      centerShare.textContent = "";
    }
  }

  const sliceGap = slices.length > 1 ? 0.024 : 0;
  let angle = -Math.PI / 2;
  slices.forEach((slice, index) => {
    const sweep = (slice.value / total) * Math.PI * 2;
    const gap = Math.min(sliceGap, sweep * 0.4);
    const share = (slice.value / total) * 100;

    const segment = document.createElementNS("http://www.w3.org/2000/svg", "path");
    segment.setAttribute("d", donutPath(angle + gap / 2, angle + sweep - gap / 2, 68, 44));
    segment.style.fill = slice.color;
    segment.style.setProperty("--i", String(index));
    segment.setAttribute("tabindex", "0");
    segment.setAttribute("role", "graphics-symbol");
    segment.setAttribute(
      "aria-label",
      `${slice.label}: ${share.toFixed(1)}%, ${formatAmount(slice.value)}`
    );
    segment.addEventListener("pointerenter", () => setActive(index));
    segment.addEventListener("pointerleave", () => setActive(null));
    segment.addEventListener("focus", () => setActive(index));
    segment.addEventListener("blur", () => setActive(null));
    svg.appendChild(segment);
    segments.push(segment);

    angle += sweep;
  });

  rows.forEach(row => {
    const value = Number(row[valueKey]) || 0;
    const share = total > 0 ? (value / total) * 100 : 0;
    const sliceIndex = share < 1
      ? otherIndex
      : slices.findIndex(slice => slice.label === row.domain);

    const item = document.createElement("li");
    item.setAttribute("tabindex", "0");
    const tooltip = `${row.domain} · ${formatFileSizeLabel(Number(row.bytes) || 0)}`;
    item.dataset.tooltip = tooltip;
    item.setAttribute("aria-label", tooltip);
    const dot = document.createElement("i");
    dot.className = "home-statistics-dot";
    dot.style.setProperty(
      "--c",
      share < 1 ? "var(--stat-other)" : slices[sliceIndex]?.color || "var(--accent)"
    );
    const name = document.createElement("span");
    name.className = "home-statistics-legend-name";
    name.textContent = row.domain;
    const percent = document.createElement("span");
    percent.className = "home-statistics-legend-share";
    percent.textContent = formatPercent(share);
    item.append(dot, name, percent);
    item.addEventListener("pointerenter", () => setActive(sliceIndex));
    item.addEventListener("pointerleave", () => setActive(null));
    item.addEventListener("focus", () => setActive(sliceIndex));
    item.addEventListener("blur", () => setActive(null));
    legend.appendChild(item);
    legendItems.push(item);
    legendSliceIndexes.push(sliceIndex);
  });

  setActive(null);
}

function renderStatistics() {
  setTotals();
  renderChart();
}

async function refreshStatistics() {
  const period = $("homeStatisticsPeriod")?.value || "last-30-days";
  const range = getStatisticsDateRange(
    period,
    new Date(),
    $("homeStatisticsStart")?.value,
    $("homeStatisticsEnd")?.value
  );
  if (!range) {
    setDateError("Choose a valid start and end date.");
    if ($("homeStatisticsContent")) $("homeStatisticsContent").hidden = true;
    setLoading(false);
    return;
  }
  const [start, end] = range;
  if (period === "custom" && registrationDate && start < registrationDate) {
    setDateError("The start date cannot be before this account's registration date.");
    if ($("homeStatisticsContent")) $("homeStatisticsContent").hidden = true;
    setLoading(false);
    return;
  }
  setDateError();
  setStatisticsError();
  const version = ++requestVersion;
  setLoading(true);
  try {
    const result = await invoke("get_download_statistics", {
      startMs: start.getTime(),
      endMs: end.getTime()
    });
    if (version !== requestVersion) return;
    statistics = result;
    renderStatistics();
    setLoading(false);
  } catch (error) {
    if (version !== requestVersion) return;
    console.error("Unable to load local download statistics:", error);
    setStatisticsError("Download statistics could not be loaded from this device.");
  }
}

function updateCustomDateLimits() {
  if (!registrationDate) return;
  const earliest = localDateKey(registrationDate);
  const start = $("homeStatisticsStart");
  const end = $("homeStatisticsEnd");
  if (start) start.min = earliest;
  if (end) end.min = earliest;
}

export function initDownloadStatistics() {
  if (initialized) return;
  initialized = true;
  const period = $("homeStatisticsPeriod");
  const custom = $("homeStatisticsCustom");
  const start = $("homeStatisticsStart");
  const end = $("homeStatisticsEnd");
  const today = localDateKey(new Date());
  if (start) start.value = today;
  if (end) end.value = today;

  period?.addEventListener("change", () => {
    if (custom) custom.hidden = period.value !== "custom";
    refreshStatistics();
  });
  start?.addEventListener("change", refreshStatistics);
  end?.addEventListener("change", refreshStatistics);
  $("homeStatisticsChartMode")?.addEventListener("click", event => {
    const button = event.target.closest("[data-mode]");
    if (!button || button.dataset.mode === chartMode) return;
    chartMode = button.dataset.mode === "count" ? "count" : "size";
    renderChart();
  });
  window.addEventListener("download-statistics-updated", refreshStatistics);
  window.addEventListener("download-statistics-error", () => {
    setStatisticsError("Some download statistics could not be saved on this device. Existing statistics are unchanged.");
  });

  invoke("get_registration_timestamp").then(timestamp => {
    if (timestamp) {
      const parsed = new Date(timestamp);
      if (Number.isFinite(parsed.getTime())) registrationDate = startOfDay(parsed);
      updateCustomDateLimits();
    }
  }).catch(error => {
    console.error("Unable to read the local registration date:", error);
  }).finally(refreshStatistics);
  refreshStatistics();
}

export function refreshDownloadStatistics() {
  if (!initialized) {
    initDownloadStatistics();
    return;
  }
  void refreshStatistics();
}
