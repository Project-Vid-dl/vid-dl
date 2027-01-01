// ─────────────────────────────────────────────
// IMPERSONATE
// ─────────────────────────────────────────────
// yt-dlp's --impersonate lets the downloader disguise its network connection
// as a real browser + OS (e.g. "Chrome-133:Macos-15"). The available targets
// come from `yt-dlp --list-impersonate-targets`.
//
// To avoid running that subprocess on every launch, the target list is cached
// in localStorage keyed by the yt-dlp version and only refetched after a
// yt-dlp update (see refreshImpersonateTargetsForVersion).

import { invoke } from "./vendor/core.js";
import { settings } from "./state.js";
import { impersonateEnabled, impersonateTarget } from "./root.js";
import { saveSettings } from "./settings-sidepanel.js";

const CACHE_KEY = "vid-dl-impersonate-cache";

let targetsCache = null; // [{ client, os }]

// ─────────────────────────────────────────────
// CACHE
// ─────────────────────────────────────────────

function readCache() {
  if (targetsCache) return targetsCache;
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.targets)) {
        targetsCache = parsed.targets;
        return parsed.targets;
      }
    }
  } catch (err) {
    console.error("Failed to read impersonate cache:", err);
  }
  return null;
}

function cachedVersion() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    return JSON.parse(raw).version || null;
  } catch {
    return null;
  }
}

function writeCache(targets, version) {
  targetsCache = targets;
  const prev = cachedVersion();
  const v = version || prev;
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ version: v, targets }));
  } catch (err) {
    console.error("Failed to cache impersonate targets:", err);
  }
}

// ─────────────────────────────────────────────
// FETCHING
// ─────────────────────────────────────────────

export async function fetchImpersonateTargets() {
  const raw = await invoke("list_impersonate_targets");
  const list = JSON.parse(raw);
  return Array.isArray(list) ? list : [];
}

async function fetchAndCache(version) {
  try {
    targetsCache = await fetchImpersonateTargets();
  } catch (err) {
    console.error("Failed to fetch impersonate targets:", err);
    targetsCache = readCache() || [];
  }
  writeCache(targetsCache, version);
  return targetsCache;
}

export function getImpersonateTargets() {
  return (targetsCache && targetsCache.length ? targetsCache : readCache()) || [];
}

/** Use the cached list when available; otherwise fetch once. Never blocks. */
export async function ensureImpersonateTargets() {
  const cached = readCache();
  if (cached && cached.length) {
    targetsCache = cached;
    return cached;
  }
  return fetchAndCache(null);
}

/** Refetch only when the yt-dlp version changed since the last fetch. */
export async function refreshImpersonateTargetsForVersion(version) {
  if (!version) return getImpersonateTargets();
  const cached = readCache();
  if (cached && cached.length && cachedVersion() === version) {
    targetsCache = cached;
    return cached;
  }
  return fetchAndCache(version);
}

// ─────────────────────────────────────────────
// TARGET MATCHING
// ─────────────────────────────────────────────

/** "Chrome-133" -> "Chrome", "Safari-18.4" -> "Safari". */
export function clientFamily(client) {
  const m = String(client).match(/^([A-Za-z]+)/);
  return m ? m[1] : String(client);
}

function versionParts(client) {
  const m = String(client).match(/([\d.]+)$/);
  if (!m) return [0];
  return m[1].split(".").map(n => parseInt(n, 10) || 0);
}

/** Highest-version client whose family matches (e.g. latest Chrome). */
export function latestClientForFamily(targets, family) {
  const fam = family.toLowerCase();
  const matches = targets.filter(t => clientFamily(t.client).toLowerCase() === fam);
  if (!matches.length) return null;
  matches.sort((a, b) => {
    const av = versionParts(a.client);
    const bv = versionParts(b.client);
    const len = Math.max(av.length, bv.length);
    for (let i = 0; i < len; i++) {
      const diff = (bv[i] || 0) - (av[i] || 0);
      if (diff) return diff;
    }
    return 0;
  });
  return matches[0];
}

// ─────────────────────────────────────────────
// SAVED SETTINGS
// ─────────────────────────────────────────────

export function getSavedTarget() {
  const raw = (settings && settings.impersonate_target) || "";
  if (!raw) return null;
  const idx = raw.indexOf(":");
  if (idx === -1) return { client: raw, os: "" };
  return { client: raw.slice(0, idx), os: raw.slice(idx + 1) };
}

/** The effective "--impersonate" value ("CLIENT:OS"), or null when off/empty. */
export function getImpersonateArgValue() {
  if (!impersonateEnabled?.checked) return null;
  return impersonateTarget?.value || null;
}

// ─────────────────────────────────────────────
// UI
// ─────────────────────────────────────────────

export function updateImpersonateEnabledState() {
  const row = document.getElementById("impersonateTargetRow");
  if (row) row.classList.toggle("impersonate-disabled", !impersonateEnabled?.checked);
  const disabled = !impersonateEnabled?.checked;
  if (impersonateTarget) impersonateTarget.disabled = disabled;
  window.CustomDropdown?.refresh(impersonateTarget);
}

export function populateImpersonateTargets() {
  if (!impersonateTarget) return;
  const list = getImpersonateTargets();
  const targets = [];
  const seen = new Set();
  list.forEach(target => {
    if (!target.client || !target.os) return;
    const value = `${target.client}:${target.os}`;
    if (seen.has(value)) return;
    seen.add(value);
    targets.push({ ...target, value });
  });

  impersonateTarget.innerHTML = '<option value="">Choose…</option>';
  targets.forEach(target => {
    const opt = document.createElement("option");
    opt.value = target.value;
    opt.textContent = `${target.client} · ${target.os}`;
    impersonateTarget.appendChild(opt);
  });

  const saved = getSavedTarget();
  if (saved?.client && !saved.os && targets.some(target => target.client === saved.client)) {
    const opt = document.createElement("option");
    opt.value = saved.client;
    opt.textContent = `${saved.client} · default OS`;
    impersonateTarget.appendChild(opt);
  }

  if (saved?.client) {
    const savedValue = saved.os ? `${saved.client}:${saved.os}` : saved.client;
    if (seen.has(savedValue) || (!saved.os && targets.some(target => target.client === saved.client))) {
      impersonateTarget.value = savedValue;
    } else {
      const fallback = list.find(target => target.client === saved.client) ||
        latestClientForFamily(list, clientFamily(saved.client));
      const fallbackTarget = fallback && (
        list.find(target => target.client === fallback.client && target.os === saved.os) || fallback
      );
      if (fallbackTarget?.client && fallbackTarget?.os) {
        impersonateTarget.value = `${fallbackTarget.client}:${fallbackTarget.os}`;
        impersonateTarget.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
  }

  window.CustomDropdown?.refresh(impersonateTarget);
  updateImpersonateEnabledState();
}

export function applyImpersonateSettingsToUi() {
  if (!settings) return;
  if (impersonateEnabled) impersonateEnabled.checked = !!settings.impersonate_enabled;

  const list = getImpersonateTargets();
  if (list.length) {
    populateImpersonateTargets();
  } else {
    ensureImpersonateTargets().then(() => {
      populateImpersonateTargets();
    });
  }
  updateImpersonateEnabledState();
}

export function initImpersonateUI() {
  impersonateEnabled?.addEventListener("change", () => {
    updateImpersonateEnabledState();
    saveSettings();
  });

  impersonateTarget?.addEventListener("change", saveSettings);

  updateImpersonateEnabledState();
}
