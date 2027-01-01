import { invoke } from "./vendor/core.js";
import { listen } from "./vendor/event.js";
import { open } from "./vendor/plugin-dialog/dist-js/index.js";
import { showToast } from "./error-handling.js";
import {
  settings, setSettings,
  ytdlpVersionCache, setYtdlpVersionCache,
  networkAdaptersCache, setNetworkAdaptersCache
} from "./state.js";
import {
  socketTimeoutInput, sourceAddressSelect, sourceAddressNote,
  multiNetworkToggle, multiNetworkGroup, multiNetworkAdapters, multiNetworkNote,
  settingsOverlay,
  presetSelect
} from "./root.js";
import { escHtml } from "./utils.js";
import {
  getSettingsFromUI, saveSettings,
  getCurrentTheme, isEffectivelyDark,
  syncNativeTitlebarTheme, getDefaultSettings,
  applySystemThemeWatch
} from "./settings-sidepanel.js";
import { getPresetDescription } from "./fetch-formats.js";
import { notifyDependencyUpdate, requestNotificationPermission } from "./notification.js";
import {
  ensureImpersonateTargets, populateImpersonateTargets,
  refreshImpersonateTargetsForVersion, initImpersonateUI, applyImpersonateSettingsToUi
} from "./impersonate.js";

const IS_WINDOWS = /Windows/i.test(navigator.userAgent);

function normalizePathKey(path) {
  const normalized = String(path).replace(/[\\/]+$/, "");
  return IS_WINDOWS ? normalized.toLowerCase() : normalized;
}

// ─────────────────────────────────────────────
// CONNECTION TIMEOUT
// ─────────────────────────────────────────────

export function getSocketTimeoutValue() {
  const raw = socketTimeoutInput?.value.trim() ?? "";
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

export function getSocketTimeoutValidationError() {
  const raw = socketTimeoutInput?.value.trim() ?? "";
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    return "Connection Timeout must be a positive whole number of seconds, or left blank.";
  }
  return null;
}

// ─────────────────────────────────────────────
// CONNECTION SOURCE
// ─────────────────────────────────────────────

export function getSourceAddressValue() {
  if (settings?.multi_network_enabled) return null;
  const name = sourceAddressSelect?.value || "";
  if (!name) return null;
  const match = networkAdaptersCache.find(a => a.name === name);
  return match ? match.ip : null;
}

export async function populateNetworkAdapters(preferredName, preferredMultiNames, currentAdapters = null) {
  if (!sourceAddressSelect && !multiNetworkAdapters) return;

  let adapters = currentAdapters;
  if (!adapters) {
    try {
      adapters = await invoke("get_network_adapters");
    } catch (err) {
      console.error("Failed to enumerate network adapters:", err);
      adapters = [];
    }
  }

  setNetworkAdaptersCache(adapters);

  const wantedName = preferredName !== undefined ? preferredName : sourceAddressSelect.value;
  const selectedInUi = Array.from(
    multiNetworkAdapters?.querySelectorAll('input[type="checkbox"]:checked') ?? []
  ).map(input => input.value);
  const wantedMultiNames = preferredMultiNames !== undefined
    ? preferredMultiNames
    : multiNetworkAdapters?.children.length
      ? selectedInUi
      : (settings?.multi_network_adapters ?? []);

  if (sourceAddressSelect) {
    sourceAddressSelect.innerHTML = `<option value="">Automatic (Default)</option>`;
    adapters.forEach(a => {
      const opt = document.createElement("option");
      opt.value = a.name;
      opt.textContent = a.name;
      sourceAddressSelect.appendChild(opt);
    });

    const stillExists = adapters.some(a => a.name === wantedName);
    sourceAddressSelect.value = stillExists ? wantedName : "";
    window.CustomDropdown?.refresh(sourceAddressSelect);

    if (wantedName && !stillExists && settings) {
      saveSettings();
    }
  }

  const multiEnabled = multiNetworkToggle?.checked ?? false;
  if (sourceAddressSelect) {
    sourceAddressSelect.disabled = adapters.length <= 1 || multiEnabled;
    if (sourceAddressNote) {
      sourceAddressNote.hidden = adapters.length > 1 && !multiEnabled;
      sourceAddressNote.textContent = multiEnabled
        ? "Single-adapter selection is paused while Multi-Network is enabled."
        : "Only one active connection detected";
    }
  }

  if (multiNetworkAdapters) {
    const eligibleAdapters = adapters.filter(adapter => adapter.hardware_interface);
    const availableNames = new Set(eligibleAdapters.map(adapter => adapter.name));
    const selectedNames = new Set(wantedMultiNames);
    multiNetworkAdapters.replaceChildren();

    const addAdapterRow = (name, detail, checked, disabled = false) => {
      const label = document.createElement("label");
      label.className = "multi-network-adapter";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.value = name;
      checkbox.checked = checked;
      checkbox.disabled = disabled;
      const info = document.createElement("span");
      info.textContent = name;
      const meta = document.createElement("small");
      meta.textContent = detail;
      info.appendChild(meta);
      label.append(checkbox, info);
      multiNetworkAdapters.appendChild(label);
    };

    eligibleAdapters.forEach(adapter => {
      addAdapterRow(
        adapter.name,
        `${adapter.ip} · interface ${adapter.interface_index}`,
        selectedNames.has(adapter.name)
      );
    });

    wantedMultiNames
      .filter(name => !availableNames.has(name))
      .forEach(name => addAdapterRow(name, "Unavailable or not a physical adapter", true));

    if (multiNetworkGroup) multiNetworkGroup.hidden = !multiEnabled;
    if (multiNetworkNote) {
      const selectedCount = selectedNames.size;
      const missingCount = wantedMultiNames.filter(name => !availableNames.has(name)).length;
      multiNetworkNote.textContent = eligibleAdapters.length < 2
        ? "At least two active physical IPv4 adapters are required."
        : missingCount > 0
          ? "A selected adapter is unavailable. Uncheck it or reconnect it before saving."
          : selectedCount < 2
            ? "Select at least two adapters to enable balancing."
            : "New TCP connections are assigned round-robin; each connection stays on one adapter.";
    }
    if (multiNetworkToggle) {
      multiNetworkToggle.disabled = eligibleAdapters.length < 2 && !multiEnabled;
    }
  }
}

let networkAdapterPollInFlight = false;

function monitorNetworkAdapterChanges() {
  window.setInterval(async () => {
    const overlay = document.getElementById("advancedSettingsOverlay");
    const connectionTab = document.getElementById("connectionTab");
    if (
      networkAdapterPollInFlight ||
      !overlay?.classList.contains("open") ||
      !connectionTab?.classList.contains("active")
    ) return;

    networkAdapterPollInFlight = true;
    try {
      const adapters = await invoke("get_network_adapters");
      const signature = list => JSON.stringify(list.map(adapter => [
        adapter.name, adapter.ip, adapter.interface_index, adapter.hardware_interface
      ]));
      if (signature(adapters) !== signature(networkAdaptersCache)) {
        await populateNetworkAdapters(undefined, undefined, adapters);
      }
    } catch (error) {
      console.error("Could not monitor network adapter changes:", error);
    } finally {
      networkAdapterPollInFlight = false;
    }
  }, 3000);
}

// ─────────────────────────────────────────────
// ADVANCED SETTINGS TABS
// ─────────────────────────────────────────────

// Simple highlight move for the advanced-settings sidebar — same feel as
// the home sidebar's tab switch: the gradient highlight just slides over
// (short CSS transition on top/height), no liquid stretch or overshoot.
function moveAdvIndicator(btn) {
  const ind = document.getElementById("advNavInd");
  if (!ind || !btn) return;
  const toTop = btn.offsetTop;
  const toH = btn.offsetHeight;
  if (!toH) return;
  ind.style.opacity = "1";
  ind.style.top = `${toTop}px`;
  ind.style.height = `${toH}px`;
}

export function initAdvancedSettingsTabs() {
  const navButtons = document.querySelectorAll(".adv-nav");
  const tabs = document.querySelectorAll(".adv-tab");

  navButtons.forEach(btn => {
    btn.addEventListener("click", () => {
      navButtons.forEach(b => b.classList.remove("active"));
      tabs.forEach(t => t.classList.remove("active"));

      btn.classList.add("active");
      const tabId = btn.dataset.tab + "Tab";
      document.getElementById(tabId)?.classList.add("active");
      resetAdvScroll();
      moveAdvIndicator(btn);

      if (btn.dataset.tab === "dependencies") {
        checkAndDisplayDependencies();
      }

      if (btn.dataset.tab === "connection") {
        populateNetworkAdapters(sourceAddressSelect?.value);
        ensureImpersonateTargets().then(populateImpersonateTargets);
      }

      if (btn.dataset.tab === "auth") {
        populateBrowserDropdown();
        populateProfileDropdown(cookieBrowserSelect?.value);
        updateSponsorblockVisibility();
        updateNetrcVisibility();
        populateNetrcPaths();
      }
    });
  });

  // Park the indicator on the active entry (no glide on the first paint).
  requestAnimationFrame(() => {
    moveAdvIndicator(document.querySelector(".adv-nav.active"));
  });

  // The indicator stores absolute pixel measurements — re-measure whenever
  // the window resizes (maximize, restore, snap-layout moves, display-scale
  // changes) while the overlay is open, otherwise the highlight keeps the
  // pre-resize height/offset until the next tab click.
  window.addEventListener("resize", () => {
    const overlay = document.getElementById("advancedSettingsOverlay");
    if (!overlay?.classList.contains("open")) return;
    moveAdvIndicator(document.querySelector(".adv-nav.active"));
  });

  monitorNetworkAdapterChanges();
}

// ─────────────────────────────────────────────
// DEPENDENCIES CHECK
// ─────────────────────────────────────────────

let lastDependencyCheck = null;
let dependencyScanListenerPromise = null;

function ensureDependencyScanListener() {
  if (!dependencyScanListenerPromise) {
    dependencyScanListenerPromise = listen("dependency-scan-update", (event) => {
      if (!lastDependencyCheck) return;
      lastDependencyCheck.scan = event.payload;
      const ffmpegPaths = event.payload.ffmpeg || [];
      const uniquePaths = (paths) => [...new Map(
        paths.map(path => [normalizePathKey(path), path])
      ).values()];
      const ffprobeDirectories = new Set(
        uniquePaths(event.payload.ffprobe || []).map(path => normalizePathKey(path.replace(/[\\/][^\\/]+$/, "")))
      );
      const ffmpegFoundPaths = uniquePaths(ffmpegPaths).filter(path =>
        ffprobeDirectories.has(normalizePathKey(path.replace(/[\\/][^\\/]+$/, "")))
      );
      lastDependencyCheck.ffmpeg_found_paths = ffmpegFoundPaths;
      lastDependencyCheck.ffmpeg_found_path = ffmpegFoundPaths[0] || "";
      lastDependencyCheck.aria2c_found_paths = uniquePaths(event.payload.aria2c || []);
      lastDependencyCheck.aria2c_found_path = lastDependencyCheck.aria2c_found_paths[0] || "";
      checkAndDisplayDependencies(lastDependencyCheck).catch((err) => {
        console.error("Failed to update dependency scan results:", err);
      });
    }).catch((err) => {
      dependencyScanListenerPromise = null;
      throw err;
    });
  }
  return dependencyScanListenerPromise;
}

export async function checkAndDisplayDependencies(dependencyCheck = null) {
  const dependenciesTab = document.getElementById("dependenciesTab");
  if (!dependencyCheck && !dependenciesTab?.classList.contains("active")) {
    return;
  }

  try {
    await ensureDependencyScanListener();
    const deps = dependencyCheck || await invoke("check_dependencies");
    lastDependencyCheck = deps;
    if (!dependencyCheck) {
      await invoke("start_dependency_scan", {
        searchFfmpeg: !deps.ffmpeg,
        searchAria2c: !deps.aria2c
      });
      deps.scan = await invoke("get_dependency_scan_status");
      lastDependencyCheck = deps;
    }

    if (document.getElementById("dep-ytdlp-status")) {
      renderYtdlpVersionFromCache();
    }

    const setBadge = (id, text, state) => {
      const badge = document.getElementById(id);
      if (!badge) return;
      badge.textContent = text;
      badge.className = `dep-badge ${state}`;
    };
    const setDetails = (id, lines) => {
      const details = document.getElementById(id);
      if (details) details.innerHTML = lines.filter(Boolean).map(line => `<div>${escHtml(line)}</div>`).join("");
    };
    setBadge(
      "dep-ytdlp-badge",
      deps.ytdlp ? "Bundled" : "Missing",
      deps.ytdlp ? "installed" : "missing"
    );
    setDetails("dep-ytdlp-details", [
      ytdlpVersionCache?.current
        ? `Version ${ytdlpVersionCache.current}`
        : !deps.ytdlp && !IS_WINDOWS
          ? "Bundled yt-dlp is missing from this Vid-dl package."
          : ""
    ]);

    const denoReady = Boolean(deps.deno);
    const denoInstallButton = document.getElementById("dep-deno-install");
    setBadge("dep-deno-badge", denoReady ? "Ready" : "Required", denoReady ? "installed" : "warning");
    setDetails("dep-deno-details", denoReady ? [] : [
      IS_WINDOWS
        ? "Install with: winget install DenoLand.Deno"
        : "Install deno using your Linux distribution's package manager."
    ]);
    if (denoInstallButton) denoInstallButton.hidden = denoReady || !IS_WINDOWS;

    const scan = deps.scan || {};
    const dependencyFoundLabel = IS_WINDOWS ? "Found in this PC" : "Found on this system";
    const dependencySearchLabel = IS_WINDOWS ? "Searching this PC..." : "Searching PATH...";
    const ffmpegFoundPaths = deps.ffmpeg_found_paths || (deps.ffmpeg_found_path ? [deps.ffmpeg_found_path] : []);
    const ffmpegFoundPath = ffmpegFoundPaths[0] || "";
    const ffmpegSelected = Boolean(settings?.ffmpeg_path) && deps.ffmpeg_selected && deps.ffmpeg && deps.ffprobe;
    const ffmpegReady = Boolean(deps.ffmpeg);
    const ffmpegOnPath = Boolean(deps.ffmpeg_on_path);
    const ffmpegInstallButton = document.getElementById("dep-ffmpeg-install");
    const ffmpegDetectedButton = document.getElementById("dep-ffmpeg-detected");
    const ffmpegStopButton = document.getElementById("dep-ffmpeg-stop");
    if (ffmpegSelected || (ffmpegReady && ffmpegOnPath)) {
      setBadge("dep-ffmpeg-badge", "Ready", "installed");
      setDetails("dep-ffmpeg-details", [deps.ffmpeg_version || "Version unavailable"]);
      if (ffmpegInstallButton) ffmpegInstallButton.hidden = true;
      if (ffmpegDetectedButton) ffmpegDetectedButton.hidden = true;
      if (ffmpegStopButton) ffmpegStopButton.hidden = !ffmpegSelected;
    } else if (ffmpegFoundPath || scan.ffmpeg?.length || scan.ffprobe?.length) {
      setBadge("dep-ffmpeg-badge", dependencyFoundLabel, "warning");
      setDetails("dep-ffmpeg-details", [...new Set(ffmpegFoundPaths)]);
      if (ffmpegInstallButton) ffmpegInstallButton.hidden = !IS_WINDOWS;
      if (ffmpegDetectedButton) ffmpegDetectedButton.hidden = !ffmpegFoundPath;
      if (ffmpegStopButton) ffmpegStopButton.hidden = true;
    } else {
      const scanDone = scan.ffmpeg_done && scan.ffprobe_done;
      setBadge("dep-ffmpeg-badge", scanDone ? "Not Installed" : dependencySearchLabel, scanDone ? "missing" : "neutral");
      setDetails("dep-ffmpeg-details", scanDone && !IS_WINDOWS
        ? ["Install ffmpeg using your Linux distribution's package manager."]
        : []);
      if (ffmpegInstallButton) ffmpegInstallButton.hidden = !IS_WINDOWS || !scanDone;
      if (ffmpegDetectedButton) ffmpegDetectedButton.hidden = true;
      if (ffmpegStopButton) ffmpegStopButton.hidden = true;
    }

    const aria2cFoundPaths = deps.aria2c_found_paths || (deps.aria2c_found_path ? [deps.aria2c_found_path] : []);
    const aria2cFoundPath = aria2cFoundPaths[0] || "";
    const aria2cSelected = Boolean(settings?.aria2c_path) && deps.aria2c_selected;
    const aria2cReady = Boolean(deps.aria2c);
    const aria2cOnPath = Boolean(deps.aria2c_on_path);
    const aria2cInstallButton = document.getElementById("dep-aria2c-install");
    const aria2cDetectedButton = document.getElementById("dep-aria2c-detected");
    const aria2cStopButton = document.getElementById("dep-aria2c-stop");
    if (aria2cSelected || (aria2cReady && aria2cOnPath)) {
      setBadge("dep-aria2c-badge", "Ready", "installed");
      setDetails("dep-aria2c-details", [deps.aria2c_version || "Version unavailable"]);
      if (aria2cInstallButton) aria2cInstallButton.hidden = true;
      if (aria2cDetectedButton) aria2cDetectedButton.hidden = true;
      if (aria2cStopButton) aria2cStopButton.hidden = !aria2cSelected;
    } else if (aria2cFoundPath || scan.aria2c?.length) {
      setBadge("dep-aria2c-badge", dependencyFoundLabel, "warning");
      setDetails("dep-aria2c-details", [...new Map(
        aria2cFoundPaths.map(path => [normalizePathKey(path), path])
      ).values()]);
      if (aria2cInstallButton) aria2cInstallButton.hidden = !IS_WINDOWS;
      if (aria2cDetectedButton) aria2cDetectedButton.hidden = !aria2cFoundPath;
      if (aria2cStopButton) aria2cStopButton.hidden = true;
    } else {
      const scanDone = scan.aria2c_done;
      setBadge("dep-aria2c-badge", scanDone ? "Not Installed" : dependencySearchLabel, scanDone ? "missing" : "neutral");
      setDetails("dep-aria2c-details", scanDone && !IS_WINDOWS
        ? ["Install aria2 using your Linux distribution's package manager."]
        : []);
      if (aria2cInstallButton) aria2cInstallButton.hidden = !IS_WINDOWS || !scanDone;
      if (aria2cDetectedButton) aria2cDetectedButton.hidden = true;
      if (aria2cStopButton) aria2cStopButton.hidden = true;
    }

  } catch (err) {
    console.error("Failed to check dependencies:", err);
    for (const id of ["dep-ffmpeg-badge", "dep-aria2c-badge", "dep-deno-badge"]) {
      const badge = document.getElementById(id);
      if (badge) {
        badge.textContent = "Check failed";
        badge.className = "dep-badge missing";
      }
    }
  }
}

// ─────────────────────────────────────────────
// YT-DLP VERSION / UPDATE
// ─────────────────────────────────────────────

let _autoUpdateYtdlpAttempted = false;

export async function checkYtdlpVersionOnce({ allowAutoUpdate = true } = {}) {
  try {
    const current = await invoke("get_ytdlp_version");

    let latest = null;
    let latestCheckFailed = false;
    try {
      latest = await invoke("get_latest_ytdlp_version");
    } catch (err) {
      console.error("Could not check latest yt-dlp version:", err);
      latestCheckFailed = true;
    }

    setYtdlpVersionCache({ current, latest, latestCheckFailed, error: null });
    if (latest && latest !== current) {
      // Auto-update yt-dlp when the user enabled it in the Dependencies tab.
      // Guarded so a failed update doesn't retrigger the auto-update (and its
      // error alert) on every subsequent version recheck.
      if (allowAutoUpdate && settings?.auto_update_ytdlp && !_autoUpdateYtdlpAttempted) {
        _autoUpdateYtdlpAttempted = true;
        console.log("[yt-dlp] Auto-update enabled \u2192 updating to", latest);
        await updateYtdlp();
        if (ytdlpVersionCache?.latest && ytdlpVersionCache.latest !== ytdlpVersionCache.current) {
          notifyDependencyUpdate();
        }
        return ytdlpVersionCache;
      }
      if (allowAutoUpdate) notifyDependencyUpdate();
    }

    // Impersonate targets depend on the yt-dlp build — refetch only when the
    // version changed since the last fetch (cache hit otherwise, no subprocess).
    refreshImpersonateTargetsForVersion(current).catch(err => {
      console.error("Failed to refresh impersonate targets:", err);
    });

  } catch (err) {
    console.error("Failed to check yt-dlp version:", err);
    setYtdlpVersionCache({ current: null, latest: null, latestCheckFailed: false, error: String(err?.message || err) });
  }

  renderYtdlpVersionFromCache();
  return ytdlpVersionCache;
}

// Click-to-retry for the "Could not check version" state: clear the cache so
// the row flips to "Checking version…" immediately, then rerun the check.
function retryYtdlpVersionCheck() {
  setYtdlpVersionCache(null);
  renderYtdlpVersionFromCache();
  checkYtdlpVersionOnce();
}

export function renderYtdlpVersionFromCache() {
  const ytdlpStatus = document.getElementById("dep-ytdlp-status");
  if (!ytdlpStatus) return;
  const ytdlpDetails = document.getElementById("dep-ytdlp-details");
  if (ytdlpDetails && ytdlpVersionCache?.current) {
    ytdlpDetails.textContent = `Version ${ytdlpVersionCache.current}`;
  } else if (ytdlpDetails) {
    ytdlpDetails.textContent = "";
  }

  if (!ytdlpVersionCache) {
    ytdlpStatus.textContent = "Checking version\u2026";
    ytdlpStatus.className = "dep-status-text installing";
    return;
  }

  const { current, latest, latestCheckFailed, error, updateSuccess } = ytdlpVersionCache;

  if (error || !current) {
    // Fresh inner span each render → the retry listener never stacks.
    // The .missing container already provides pointer + underline + hover.
    ytdlpStatus.innerHTML = `<span>Could not check version</span>`;
    ytdlpStatus.className = "dep-status-text missing";
    ytdlpStatus.querySelector("span")?.addEventListener("click", retryYtdlpVersionCheck);
    return;
  }

  if (updateSuccess) {
    ytdlpStatus.innerHTML = `
      <span class="dep-version-line">Current: ${escHtml(current)}</span>
      <span class="dep-version-line">${escHtml(updateSuccess)}</span>
    `;
    ytdlpStatus.className = "dep-status-text dep-version-block";
    return;
  }

  if (latest && latest !== current) {
    ytdlpStatus.innerHTML = `
      <span class="dep-version-line">Current: ${escHtml(current)}</span>
      <span class="dep-version-line">Latest available: ${escHtml(latest)}</span>
      <span class="dep-update-link" id="ytdlpUpdateLink">\u21bb Update now</span>
    `;
    ytdlpStatus.className = "dep-status-text dep-version-block";

    document.getElementById("ytdlpUpdateLink")?.addEventListener("click", updateYtdlp);

  } else if (latestCheckFailed) {
    ytdlpStatus.innerHTML = `
      <span class="dep-version-line">Current: ${escHtml(current)}</span>
      <span class="dep-version-line installed-unknown">Could not check for updates \u2014 no connection?</span>
    `;
    ytdlpStatus.className = "dep-status-text dep-version-block";

  } else {
    ytdlpStatus.replaceChildren();
    ytdlpStatus.className = "dep-status-text";
  }
}

export async function updateYtdlp() {
  const ytdlpStatus = document.getElementById("dep-ytdlp-status");
  const previousVersion = ytdlpVersionCache?.current || "";
  const updateWasAvailable = Boolean(
    ytdlpVersionCache?.latest && ytdlpVersionCache.latest !== previousVersion
  );

  const unlisten = await listen("winget-progress", (e) => {
    if (ytdlpStatus) {
      ytdlpStatus.textContent = e.payload;
      ytdlpStatus.className = "dep-status-text installing";
    }
  });

  try {
    if (ytdlpStatus) {
      ytdlpStatus.innerHTML = '<span class="installing-text">\u21bb Updating...</span>';
      ytdlpStatus.className = "dep-status-text installing";
    }

    await invoke("update_ytdlp");
    const refreshed = await checkYtdlpVersionOnce({ allowAutoUpdate: false });
    const currentVersion = refreshed?.current || "";
    if (!currentVersion) {
      throw new Error("yt-dlp updated, but the installed version could not be verified.");
    }

    const updateConfirmed = refreshed.latest
      ? currentVersion === refreshed.latest && updateWasAvailable
      : refreshed.latestCheckFailed && currentVersion !== previousVersion;
    if (updateConfirmed) {
      const successMessage = `yt-dlp has successfully updated to ${currentVersion}.`;
      setYtdlpVersionCache({ ...refreshed, updateSuccess: successMessage });
      renderYtdlpVersionFromCache();
      window.dispatchEvent(new CustomEvent("ytdlp-updated", {
        detail: { version: currentVersion }
      }));
    }

  } catch (err) {
    console.error("Failed to update yt-dlp:", err);
    if (ytdlpStatus) ytdlpStatus.className = "dep-status-text missing";
    alert(`Failed to update yt-dlp: ${err}`);
    checkYtdlpVersionOnce({ allowAutoUpdate: false });
  } finally {
    unlisten();
  }
}

export async function installDependency(name) {
  const statusText = document.getElementById(`dep-${name}-status`);
  const badge = document.getElementById(`dep-${name}-badge`);
  const button = document.getElementById(`dep-${name}-install`);
  const unlisten = await listen("winget-progress", (e) => {
    if (statusText) {
      statusText.textContent = e.payload;
      statusText.className = "dep-status-text installing";
    }
    if (badge) badge.textContent = e.payload;
  });

  try {
    if (button) {
      button.disabled = true;
      button.textContent = "Installing...";
    }
    if (badge) {
      badge.textContent = "Installing...";
      badge.className = "dep-badge installing";
    }
    if (statusText) {
      statusText.innerHTML = '<span class="installing-text">\u21bb Installing...</span>';
      statusText.className = "dep-status-text installing";
    }
    await invoke("install_dependency", { name });
    const deps = await invoke("check_dependencies");
    const path = name === "ffmpeg"
      ? (deps.ffmpeg_path || deps.ffmpeg_found_path)
      : name === "aria2c"
        ? (deps.aria2c_path || deps.aria2c_found_path)
        : deps.deno_path;
    if (!path) {
      if (name === "deno") {
        if (badge) {
          badge.textContent = "Ready";
          badge.className = "dep-badge installed";
        }
        if (button) button.hidden = true;
        if (document.getElementById("dep-deno-details")) {
          document.getElementById("dep-deno-details").textContent =
            "Restart Vid-dl to refresh PATH and detect Deno.";
        }
        alert("Deno installed. Restart Vid-dl to refresh PATH, then check Dependencies again.");
        return;
      }
      throw new Error("Installation completed, but the executable was not found. Restart the app and check again.");
    }
    if (name !== "deno") {
      if (!settings) throw new Error("Settings have not loaded; the installed executable path could not be saved.");
      if (name === "ffmpeg") settings.ffmpeg_path = path;
      if (name === "aria2c") settings.aria2c_path = path;
      if (!(await saveSettings())) {
        throw new Error("The executable was installed but its path could not be saved.");
      }
    }
    if (name === "ffmpeg") {
      deps.ffmpeg = true;
      deps.ffmpeg_selected = true;
    } else if (name === "aria2c") {
      deps.aria2c = true;
      deps.aria2c_selected = true;
    } else if (name === "deno") {
      deps.deno = true;
      deps.deno_path = path;
    }
    await checkAndDisplayDependencies(deps);
  } catch (err) {
    console.error("Failed to install dependency:", err);
    if (statusText) statusText.className = "dep-status-text missing";
    if (badge) {
      badge.textContent = "Install failed";
      badge.className = "dep-badge missing";
    }
    alert(`Failed to install ${name}: ${err}`);
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = "Install";
    }
    unlisten();
  }
}

window.installDependency = installDependency;

document.getElementById("dep-ffmpeg-install")?.addEventListener("click", () => installDependency("ffmpeg"));
document.getElementById("dep-aria2c-install")?.addEventListener("click", () => installDependency("aria2c"));
document.getElementById("dep-deno-install")?.addEventListener("click", () => installDependency("deno"));

const copyPicker = document.getElementById("dep-copy-picker");
const copyPickerOptions = document.getElementById("dep-copy-picker-options");
const copyPickerTitle = document.getElementById("dep-copy-picker-title");

function closeCopyPicker() {
  if (copyPicker) copyPicker.hidden = true;
  if (copyPickerOptions) copyPickerOptions.replaceChildren();
}

async function useDetectedCopy(name, path) {
  if (!settings) {
    alert("Settings have not loaded yet. Please try again.");
    return;
  }
  const settingKey = name === "ffmpeg" ? "ffmpeg_path" : "aria2c_path";
  const previousPath = settings[settingKey] || "";
  settings[settingKey] = path;
  if (!(await saveSettings())) {
    settings[settingKey] = previousPath;
    alert(`Could not save the detected ${name} copy.`);
    return;
  }
  closeCopyPicker();
  lastDependencyCheck = null;
  await checkAndDisplayDependencies();
}

function chooseDetectedCopy(name, paths) {
  const uniquePaths = [...new Map(
    paths.filter(Boolean).map(path => [normalizePathKey(path), path])
  ).values()];
  if (!uniquePaths.length) return;
  if (uniquePaths.length === 1) {
    useDetectedCopy(name, uniquePaths[0]).catch(err => {
      console.error(`Failed to select detected ${name} copy:`, err);
      alert(`Failed to select detected ${name} copy: ${err}`);
    });
    return;
  }
  if (!copyPicker || !copyPickerOptions || !copyPickerTitle) return;

  copyPickerTitle.textContent = `Choose a detected ${name} copy`;
  copyPickerOptions.replaceChildren();
  uniquePaths.forEach(path => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "dep-copy-picker-option";
    button.textContent = path;
    button.title = path;
    button.addEventListener("click", () => {
      useDetectedCopy(name, path).catch(err => {
        console.error(`Failed to select detected ${name} copy:`, err);
        alert(`Failed to select detected ${name} copy: ${err}`);
      });
    });
    copyPickerOptions.appendChild(button);
  });
  copyPicker.hidden = false;
}

document.getElementById("dep-copy-picker-close")?.addEventListener("click", closeCopyPicker);
copyPicker?.addEventListener("click", event => {
  if (event.target === copyPicker) closeCopyPicker();
});

document.getElementById("dep-ffmpeg-detected")?.addEventListener("click", () => {
  const deps = lastDependencyCheck;
  chooseDetectedCopy("ffmpeg", deps?.ffmpeg_found_paths || (deps?.ffmpeg_found_path ? [deps.ffmpeg_found_path] : []));
});

document.getElementById("dep-aria2c-detected")?.addEventListener("click", () => {
  const deps = lastDependencyCheck;
  chooseDetectedCopy("aria2c", deps?.aria2c_found_paths || (deps?.aria2c_found_path ? [deps.aria2c_found_path] : []));
});

document.getElementById("dep-ffmpeg-stop")?.addEventListener("click", async () => {
  if (!settings) return;
  const previousPath = settings.ffmpeg_path || "";
  settings.ffmpeg_path = "";
  if (!(await saveSettings())) {
    settings.ffmpeg_path = previousPath;
    alert("Could not stop using this FFmpeg copy.");
    return;
  }
  lastDependencyCheck = null;
  await checkAndDisplayDependencies();
});

document.getElementById("dep-aria2c-stop")?.addEventListener("click", async () => {
  if (!settings) return;
  const previousPath = settings.aria2c_path || "";
  settings.aria2c_path = "";
  if (!(await saveSettings())) {
    settings.aria2c_path = previousPath;
    alert("Could not stop using this aria2c copy.");
    return;
  }
  lastDependencyCheck = null;
  await checkAndDisplayDependencies();
});

// ─────────────────────────────────────────────
// ADVANCED SETTINGS WINDOW
// ─────────────────────────────────────────────

const advancedSettingsBtn = document.getElementById("advancedSettingsBtn");
const advancedSettingsOverlay = document.getElementById("advancedSettingsOverlay");

function resetAdvScroll() {
  const content = advancedSettingsOverlay?.querySelector(".adv-content");
  if (content) content.scrollTop = 0;
}

function openAdvancedSettingsOverlay() {
  if (!advancedSettingsOverlay) return;
  advancedSettingsOverlay.classList.add("open");
  resetAdvScroll();

  let labUnlocked = false;
  let labAutoOpened = false;
  try {
    labUnlocked = localStorage.getItem("viddl_lab_unlocked") === "1";
    labAutoOpened = localStorage.getItem("viddl_lab_auto_opened") === "1";
  } catch (err) {
    console.warn("Could not read Lab tab preference:", err);
  }

  requestAnimationFrame(() => {
    if (labUnlocked && !labAutoOpened) {
      const labNav = document.querySelector('.adv-nav[data-tab="lab"]');
      if (labNav) {
        labNav.click();
        try {
          localStorage.setItem("viddl_lab_auto_opened", "1");
        } catch (err) {
          console.warn("Could not save Lab tab first-open state:", err);
        }
        return;
      }
    }
    moveAdvIndicator(document.querySelector(".adv-nav.active"));
  });
}

if (advancedSettingsBtn && advancedSettingsOverlay) {

  advancedSettingsBtn.addEventListener("click", () => {
    settingsOverlay.classList.remove("open");
    openAdvancedSettingsOverlay();
  });

  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === ",") {
      e.preventDefault();
      openAdvancedSettingsOverlay();
    }
  });

  const advWindow = advancedSettingsOverlay.querySelector(".adv-window");

  if (advWindow) {
    advWindow.style.position = "relative";

    const closeBtn = document.createElement("button");
    closeBtn.className = "adv-close-btn";
    closeBtn.textContent = "\u2715";
    closeBtn.style.cssText = `
      position: absolute;
      top: 20px;
      right: 20px;
      width: 32px;
      height: 32px;
      border: 1px solid rgba(59, 130, 246, 0.2);
      background: rgba(59, 130, 246, 0.1);
      color: var(--text);
      border-radius: 8px;
      cursor: pointer;
      font-size: 18px;
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 10;
      transition: all 0.2s;
      font-weight: 600;
    `;

    closeBtn.onmouseover = () => {
      closeBtn.style.background = "var(--accent-dim)";
      closeBtn.style.borderColor = "var(--accent)";
      closeBtn.style.color = "var(--accent)";
    };

    closeBtn.onmouseout = () => {
      closeBtn.style.background = "rgba(59, 130, 246, 0.1)";
      closeBtn.style.borderColor = "rgba(59, 130, 246, 0.2)";
      closeBtn.style.color = "var(--text)";
    };

    closeBtn.onclick = () => {
      advancedSettingsOverlay.classList.remove("open");
    };

    advWindow.appendChild(closeBtn);
  }

  advancedSettingsOverlay.addEventListener("click", (e) => {
    if (e.target === advancedSettingsOverlay) {
      advancedSettingsOverlay.classList.remove("open");
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && advancedSettingsOverlay.classList.contains("open")) {
      if (document.querySelector(".path-modal.open:not([hidden])")) return;
      advancedSettingsOverlay.classList.remove("open");
    }
  });

}

// ─────────────────────────────────────────────
// PRESET UI
// ─────────────────────────────────────────────

export function initPresetUI() {
  const presetSelect = document.getElementById("presetSelect");
  const addPresetBtn = document.getElementById("addPresetBtn");
  const customContainer = document.getElementById("customPresetsContainer");

  const refreshCustomUI = () => {
    customContainer.innerHTML = "";
    const s = settings || getDefaultSettings();
    if (presetSelect) {
      Array.from(presetSelect.querySelectorAll('option')).forEach(opt => {
        if (opt.value && opt.value.startsWith('custom:')) opt.remove();
      });
    }
    (s.custom_presets || []).forEach(p => {
      const details = [];
      if (p.format) details.push(p.format.toUpperCase());
      if (p.quality) details.push(p.quality);
      if (p.bitrate) details.push(p.bitrate === 'Max' ? 'Max bitrate' : `${escHtml(p.bitrate)} kbps`);
      const card = document.createElement('div');
      card.className = 'preset-card';
      card.innerHTML = `<div class="preset-card-body"><div class="preset-name">${escHtml(p.name || '')}</div><div class="preset-details">${escHtml(details.filter(Boolean).join(' \u2022 '))}</div></div><div class="preset-actions"><button class="preset-delete">Delete</button></div>`;
      const del = card.querySelector('.preset-delete');
      del.addEventListener('click', async () => {
        const idx = (settings.custom_presets || []).findIndex(x => x.key === p.key);
        if (idx >= 0) {
          settings.custom_presets.splice(idx, 1);
          await saveSettings();
          refreshCustomUI();
        }
      });
      customContainer.appendChild(card);
      if (presetSelect) {
        const opt = document.createElement('option');
        opt.value = `custom:${p.key}`;
        opt.textContent = `Custom: ${p.name}`;
        presetSelect.appendChild(opt);
      }
    });
    // The custom <select> hides the native one — re-render its menu so newly
    // added/removed custom preset options actually show up.
    if (presetSelect) {
      const savedPreset = (settings && settings.preset) || 'choose';
      const exists = Array.from(presetSelect.options).some(o => o.value === savedPreset);
      presetSelect.value = exists ? savedPreset : 'choose';
      window.CustomDropdown?.refresh(presetSelect);
    }
    if ((s.custom_presets || []).length >= 3) {
      if (addPresetBtn) addPresetBtn.disabled = true;
    } else {
      if (addPresetBtn) addPresetBtn.disabled = false;
    }
  };

  const updatePresetDescription = () => {
    const descEl = document.getElementById('presetDescription');
    if (!descEl) return;
    const val = presetSelect?.value || (settings && settings.preset) || 'choose';
    descEl.textContent = getPresetDescription(val, settings?.custom_presets || []);
  };

  if (presetSelect) {
    presetSelect.addEventListener('change', () => {
      updatePresetDescription();
      saveSettings();
    });
  }

  if (addPresetBtn) {
    addPresetBtn.addEventListener('click', async () => {
      const modal = document.getElementById('customPresetModal');
      const nameInput = document.getElementById('presetNameInput');
      const formatSelect = document.getElementById('presetFormatSelect');
      const qualitySelect = document.getElementById('presetQualitySelect');
      const bitrateSelect = document.getElementById('presetBitrateSelect');
      const saveBtn = document.getElementById('presetSave');
      const cancelBtn = document.getElementById('presetCancel');

      if (!modal) return;
      nameInput.value = '';
      formatSelect.value = 'MP4';
      qualitySelect.value = '1080p';
      bitrateSelect.value = '192';

      const updateFieldState = () => {
        const fmt = (formatSelect.value || '').toUpperCase();
        if (fmt === 'MP3' || fmt === 'M4A') {
          qualitySelect.disabled = true;
          bitrateSelect.querySelector('option[value="Max"]')?.remove();
        } else {
          qualitySelect.disabled = false;
          if (!Array.from(bitrateSelect.options).some(o => o.value === 'Max')) {
            const opt = document.createElement('option'); opt.textContent = 'Max'; opt.value = 'Max'; bitrateSelect.prepend(opt);
          }
        }
      };

      formatSelect.addEventListener('change', updateFieldState);
      updateFieldState();
      [formatSelect, qualitySelect, bitrateSelect].forEach(select => {
        window.CustomDropdown?.refresh(select);
      });

      modal.hidden = false;

      const cleanup = () => {
        modal.classList.remove('open');
        modal.hidden = true;
        formatSelect.removeEventListener('change', updateFieldState);
        document.removeEventListener('keydown', handleModalKeydown, true);
      };

      const handleModalKeydown = event => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopImmediatePropagation();
        cleanup();
        addPresetBtn.focus();
      };

      document.addEventListener('keydown', handleModalKeydown, true);
      modal.classList.add('open');

      cancelBtn.onclick = () => { cleanup(); };

      saveBtn.onclick = async () => {
        const name = nameInput.value.trim();
        if (!name) { alert('Enter a preset name'); return; }
        const format = (formatSelect.value || 'MP4').toUpperCase();
        const quality = qualitySelect.value;
        const bitrate = bitrateSelect.value;

        const key = 'p' + Date.now();
        if (!settings) setSettings(getDefaultSettings());
        settings.custom_presets = settings.custom_presets || [];
        settings.custom_presets.push({ key, name, format, quality, bitrate });
        await saveSettings();
        refreshCustomUI();
        updatePresetDescription();
        cleanup();
      };
    });
  }

  return { refreshCustomUI, updatePresetDescription };
}

// ─────────────────────────────────────────────
// THEME SELECTION
// ─────────────────────────────────────────────

const themeCards = document.querySelectorAll("#generalTab .theme-card");

themeCards.forEach(card => {
  const themeName = card.dataset.theme;

  card.addEventListener("click", () => {
    themeCards.forEach(c => c.classList.remove("active"));
    card.classList.add("active");

    if (themeName === "dark") {
      document.body.classList.remove("light-theme", "system-theme");
    } else if (themeName === "light") {
      document.body.classList.add("light-theme");
      document.body.classList.remove("system-theme");
    } else if (themeName === "system") {
      document.body.classList.add("system-theme");
      document.body.classList.remove("light-theme");
      applySystemThemeWatch();
    }
    saveSettings();
    syncNativeTitlebarTheme();
  });
});

// ─────────────────────────────────────────────
// CONTROL MENU SELECTION
// ─────────────────────────────────────────────

const controlCards = document.querySelectorAll("#generalTab .control-card");

controlCards.forEach(card => {
  const mode = card.dataset.controls;

  card.addEventListener("click", async () => {
    if (card.classList.contains("active")) return;

    controlCards.forEach(c => c.classList.remove("active"));
    card.classList.add("active");

    const currentSettings = settings || getDefaultSettings();
    currentSettings.controls = mode;
    setSettings(currentSettings);

    try {
      await invoke("set_native_window", {
        enabled: mode === "native",
        isDark: isEffectivelyDark()
      });
      document.body.classList.toggle("native-window", mode === "native");
    } catch (err) {
      console.error("Failed to apply window controls live:", err);
    }

    await saveSettings();
  });
});

// ─────────────────────────────────────────────
// NOTIFICATIONS
// ─────────────────────────────────────────────

export function initNotifications() {
  const masterToggle = document.getElementById("notificationsEnabled");
  const categories = document.getElementById("notificationsCategories");
  const toggleIds = [
    "notifyQueueAdded", "notifyMilestone", "notifyDownloadComplete",
    "notifyDone", "notifyError", "notifyQueueDone",
    "notifyAppUpdate", "notifyDependencyUpdate"
  ];

  function updateCategoriesDisabled() {
    if (!categories) return;
    const disabled = !masterToggle?.checked;
    categories.style.opacity = disabled ? "0.4" : "1";
    categories.style.pointerEvents = disabled ? "none" : "auto";
    toggleIds.forEach(id => {
      const el = document.getElementById(id);
      if (el) el.disabled = disabled;
    });
    const soundRow = document.getElementById("notifySoundRow");
    if (soundRow) {
      soundRow.style.opacity = disabled ? "0.4" : "1";
      soundRow.style.pointerEvents = disabled ? "none" : "auto";
    }
    const soundToggle = document.getElementById("notifySoundEnabled");
    if (soundToggle) soundToggle.disabled = disabled;
  }

  masterToggle?.addEventListener("change", () => {
    updateCategoriesDisabled();
    if (masterToggle.checked) {
      requestNotificationPermission();
    }
    saveSettings();
  });

  toggleIds.forEach(id => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener("change", saveSettings);
    }
  });

  const soundToggle = document.getElementById("notifySoundEnabled");
  if (soundToggle) soundToggle.addEventListener("change", saveSettings);

  updateCategoriesDisabled();
}

// ─────────────────────────────────────────────
// BROWSER COOKIE AUTHENTICATION
// ─────────────────────────────────────────────

const cookieToggle = document.getElementById("cookieToggle");
const cookieSettings = document.getElementById("cookieSettings");
const cookieBrowserSelect = document.getElementById("cookieBrowserSelect");
const cookieProfileSelect = document.getElementById("cookieProfileSelect");

function updateCookieSettingsVisibility() {
  if (!cookieSettings) return;
  const enabled = cookieToggle?.checked ?? false;
  cookieSettings.hidden = !enabled;
  if (cookieBrowserSelect) {
    cookieBrowserSelect.disabled = !enabled;
    window.CustomDropdown?.refresh(cookieBrowserSelect);
  }
  if (cookieProfileSelect) {
    cookieProfileSelect.disabled = !enabled;
    window.CustomDropdown?.refresh(cookieProfileSelect);
  }
}

async function detectBrowserProfiles(browser) {
  let profiles = [];
  try {
    profiles = await invoke("detect_browser_profiles", { browser });
    console.log(`[cookie] Detected ${browser} profiles:`, profiles);
  } catch (err) {
    console.error(`[cookie] Failed to detect ${browser} profiles:`, err);
  }
  return profiles;
}

function populateBrowserDropdown() {
  if (!cookieBrowserSelect) return;
  const browsers = [
    { id: "edge", name: "Microsoft Edge" },
    { id: "chrome", name: "Google Chrome" },
    { id: "firefox", name: "Mozilla Firefox" },
    { id: "brave", name: "Brave" }
  ];
  const saved = settings?.cookie_browser || "edge";

  cookieBrowserSelect.innerHTML = "";
  browsers.forEach(b => {
    const opt = document.createElement("option");
    opt.value = b.id;
    opt.textContent = b.name;
    cookieBrowserSelect.appendChild(opt);
  });

  const hasSaved = browsers.some(b => b.id === saved);
  cookieBrowserSelect.value = hasSaved ? saved : "edge";
  window.CustomDropdown?.refresh(cookieBrowserSelect);
  updateCookieSettingsVisibility();
}

async function populateProfileDropdown(browser) {
  if (!cookieProfileSelect) return;
  const profiles = await detectBrowserProfiles(browser || cookieBrowserSelect?.value || "edge");
  const saved = settings?.cookie_profile || "Default";

  cookieProfileSelect.innerHTML = "";
  if (profiles.length === 0) {
    const opt = document.createElement("option");
    opt.value = "Default";
    opt.textContent = "Default";
    cookieProfileSelect.appendChild(opt);
  } else {
    profiles.forEach(p => {
      const opt = document.createElement("option");
      opt.value = p.dir_name;
      opt.textContent = p.display_name;
      cookieProfileSelect.appendChild(opt);
    });

    const dirNames = profiles.map(p => p.dir_name);
    const hasSaved = dirNames.includes(saved);
    cookieProfileSelect.value = hasSaved ? saved : profiles[0].dir_name;
  }
  window.CustomDropdown?.refresh(cookieProfileSelect);
}

export function getCookieArgs() {
  if (!document.getElementById("authToggle")?.checked) return [];
  if (!cookieToggle?.checked) return [];
  const browser = cookieBrowserSelect?.value;
  const profile = cookieProfileSelect?.value;
  if (!browser) return [];
  const arg = profile && profile !== "Default"
    ? `${browser}:${profile}`
    : browser;
  return ["--cookies-from-browser", arg];
}

export function loadCookieSettings() {
  if (cookieToggle) cookieToggle.checked = settings?.cookie_enabled ?? false;
  populateBrowserDropdown();
  populateProfileDropdown(cookieBrowserSelect?.value);
  updateCookieSettingsVisibility();
}

cookieToggle?.addEventListener("change", () => {
  updateCookieSettingsVisibility();
  saveSettings();
  syncAuthToggle();
});

cookieBrowserSelect?.addEventListener("change", () => {
  populateProfileDropdown(cookieBrowserSelect.value);
  saveSettings();
});

cookieProfileSelect?.addEventListener("change", saveSettings);

// ─────────────────────────────────────────────
// COOKIE.TXT FILE AUTHENTICATION
// ─────────────────────────────────────────────

const cookieTxtToggle = document.getElementById("cookieTxtToggle");
const cookieTxtSettings = document.getElementById("cookieTxtSettings");
const cookieTxtPath = document.getElementById("cookieTxtPath");
const chooseCookieTxtBtn = document.getElementById("chooseCookieTxtBtn");
const clearCookieTxtBtn = document.getElementById("clearCookieTxtBtn");

function updateCookieTxtVisibility() {
  if (!cookieTxtSettings) return;
  const enabled = cookieTxtToggle?.checked ?? false;
  cookieTxtSettings.hidden = !enabled;
}

function updateCookieTxtPathDisplay() {
  const filePath = settings?.cookie_txt_path || "";
  if (cookieTxtPath) {
    cookieTxtPath.textContent = filePath || "No file selected";
  }
  if (clearCookieTxtBtn) {
    clearCookieTxtBtn.hidden = !filePath;
  }
}

async function chooseCookieTxtFile() {
  try {
    const picked = await open({
      multiple: false,
      directory: false,
      filters: [{ name: "Text Files", extensions: ["txt"] }]
    });
    if (picked) {
      settings.cookie_txt_path = picked;
      updateCookieTxtPathDisplay();
      saveSettings();
    }
  } catch (err) {
    console.error("Failed to open file dialog:", err);
  }
}

function clearCookieTxtFile() {
  settings.cookie_txt_path = "";
  updateCookieTxtPathDisplay();
  saveSettings();
}

export function getCookieTxtArgs() {
  if (!document.getElementById("authToggle")?.checked) return [];
  if (!cookieTxtToggle?.checked) return [];
  const filePath = settings?.cookie_txt_path || "";
  if (!filePath) return [];
  return ["--cookies", filePath];
}

export function loadCookieTxtSettings() {
  if (cookieTxtToggle) cookieTxtToggle.checked = settings?.cookie_txt_enabled ?? false;
  updateCookieTxtPathDisplay();
  updateCookieTxtVisibility();
}

cookieTxtToggle?.addEventListener("change", () => {
  updateCookieTxtVisibility();
  saveSettings();
  syncAuthToggle();
});

chooseCookieTxtBtn?.addEventListener("click", chooseCookieTxtFile);
clearCookieTxtBtn?.addEventListener("click", clearCookieTxtFile);

// ─────────────────────────────────────────────
// SPONSORBLOCK
// ─────────────────────────────────────────────

const sponsorblockToggle = document.getElementById("sponsorblockToggle");
const sponsorblockSettings = document.getElementById("sponsorblockSettings");
const actionTooltip = document.getElementById("actionTooltip");

function updateSponsorblockVisibility() {
  if (!sponsorblockSettings) return;
  const enabled = sponsorblockToggle?.checked ?? false;
  sponsorblockSettings.hidden = !enabled;
}

function updateActionTooltip() {
  if (!actionTooltip) return;
  const action = document.getElementById("sponsorblockAction")?.value || "mark";
  actionTooltip.style.display = action === "mark" ? "block" : "none";
}

function getSelectedSbCategories() {
  return Array.from(document.querySelectorAll("#sponsorblockCategories .sb-tag.active"))
    .map(tag => tag.dataset.cat);
}

export function getSponsorblockArgs() {
  if (!sponsorblockToggle?.checked) return [];
  const action = document.getElementById("sponsorblockAction")?.value || "mark";
  const cats = getSelectedSbCategories();
  if (!cats.length) return [];

  const catStr = cats.join(",");
  const args = [];

  if (action === "mark") {
    args.push("--sponsorblock-mark", catStr);
  } else if (action === "remove") {
    args.push("--sponsorblock-remove", catStr);
  }

  return args;
}

export function loadSponsorblockSettings() {
  if (sponsorblockToggle) sponsorblockToggle.checked = settings?.sponsorblock_enabled ?? false;
  const action = document.getElementById("sponsorblockAction");
  if (action) {
    action.value = settings?.sponsorblock_action || "mark";
    window.CustomDropdown?.refresh(action);
  }

  const savedCats = settings?.sponsorblock_categories || ["sponsor", "selfpromo", "intro", "outro", "preview", "interaction", "filler"];
  document.querySelectorAll("#sponsorblockCategories .sb-tag").forEach(tag => {
    tag.classList.toggle("active", savedCats.includes(tag.dataset.cat));
  });

  updateActionTooltip();
  updateSponsorblockVisibility();
}

sponsorblockToggle?.addEventListener("change", () => {
  updateSponsorblockVisibility();
  saveSettings();
});

document.getElementById("sponsorblockAction")?.addEventListener("change", () => {
  updateActionTooltip();
  saveSettings();
});

document.querySelectorAll("#sponsorblockCategories .sb-tag").forEach(tag => {
  tag.addEventListener("click", () => {
    tag.classList.toggle("active");
    saveSettings();
  });
});

// ─────────────────────────────────────────────
// .NETRC AUTHENTICATION
// ─────────────────────────────────────────────

const netrcToggle = document.getElementById("netrcToggle");
const netrcSettings = document.getElementById("netrcSettings");

function updateNetrcVisibility() {
  if (!netrcSettings) return;
  const enabled = netrcToggle?.checked ?? false;
  netrcSettings.hidden = !enabled;
}

async function populateNetrcPaths() {
  const netrcPath = document.getElementById("netrcPath");
  const netrcFolder = document.getElementById("netrcFolder");
  try {
    const home = await invoke("get_home_dir");
    const separator = home.includes("\\") ? "\\" : "/";
    if (netrcPath) netrcPath.textContent = `${home}${separator}.netrc`;
    if (netrcFolder) netrcFolder.textContent = `${home}${separator}`;
  } catch (err) {
    console.warn("[netrc] Failed to get home dir:", err);
  }
}

export function getNetrcArgs() {
  if (!document.getElementById("authToggle")?.checked) return [];
  if (!netrcToggle?.checked) return [];
  return ["--netrc"];
}

export function loadNetrcSettings() {
  if (netrcToggle) netrcToggle.checked = settings?.netrc_enabled ?? false;
  updateNetrcVisibility();
}

netrcToggle?.addEventListener("change", () => {
  updateNetrcVisibility();
  saveSettings();
  syncAuthToggle();
});

export function syncAuthToggle() {
  const authToggle = document.getElementById("authToggle");
  if (!authToggle) return;
  const hasAuthenticationMethod = Boolean(
    cookieToggle?.checked || cookieTxtToggle?.checked || netrcToggle?.checked
  );
  authToggle.disabled = !hasAuthenticationMethod;
  authToggle.closest(".setting-row")?.classList.toggle(
    "setting-row--disabled",
    !hasAuthenticationMethod
  );
}

document.getElementById("authToggle")?.addEventListener("change", saveSettings);

// ─────────────────────────────────────────────
// SUBTITLES
// ─────────────────────────────────────────────

const subSourceSelect = document.getElementById("subSourceSelect");
const subLangPrefSelect = document.getElementById("subLangPrefSelect");
const subLangsCustomRow = document.getElementById("subLangsCustomRow");
const subLangsCustomInput = document.getElementById("subLangsCustomInput");
const subFormatSelect = document.getElementById("subFormatSelect");
const subSeparateCheck = document.getElementById("subSeparateCheck");
const subEmbedCheck = document.getElementById("subEmbedCheck");
const subFilenameTemplateReveal = document.getElementById("subFilenameTemplateReveal");
const subFilenameTemplateInput = document.getElementById("subFilenameTemplateInput");

function updateSubLangsCustomVisibility() {
  if (!subLangsCustomRow) return;
  const enabled = subLangPrefSelect?.value === "en_selected";
  subLangsCustomRow.hidden = !enabled;
}

function updateSubFilenameTemplateVisibility() {
  const enabled = Boolean(subSeparateCheck?.checked);
  subFilenameTemplateReveal?.classList.toggle("is-visible", enabled);
  subFilenameTemplateReveal?.setAttribute("aria-hidden", String(!enabled));
  if (subFilenameTemplateInput) subFilenameTemplateInput.disabled = !enabled;
}

// Opens the Advanced Settings overlay directly on a given tab. The overlay
// must be open before the nav button is clicked so moveAdvIndicator can
// measure the button's offset — hence the rAF.
export function openAdvancedSettingsTab(tab) {
  const overlay = document.getElementById("advancedSettingsOverlay");
  if (!overlay) return;
  overlay.classList.add("open");
  requestAnimationFrame(() => {
    let shouldAutoOpenLab = false;
    try {
      shouldAutoOpenLab =
        localStorage.getItem("viddl_lab_unlocked") === "1" &&
        localStorage.getItem("viddl_lab_auto_opened") !== "1";
    } catch (err) {
      console.warn("Could not read Lab tab preference:", err);
    }
    if (shouldAutoOpenLab) {
      const labNav = document.querySelector('.adv-nav[data-tab="lab"]');
      if (labNav) {
        labNav.click();
        try {
          localStorage.setItem("viddl_lab_auto_opened", "1");
        } catch (err) {
          console.warn("Could not save Lab tab first-open state:", err);
        }
        return;
      }
    }
    document.querySelector(`.adv-nav[data-tab="${tab}"]`)?.click();
  });
}

export function loadSubtitleSettings() {
  if (subSourceSelect) {
    subSourceSelect.value = settings?.sub_source || "auto";
    window.CustomDropdown?.refresh(subSourceSelect);
  }
  if (subLangPrefSelect) {
    subLangPrefSelect.value = settings?.sub_lang_pref || "en";
    window.CustomDropdown?.refresh(subLangPrefSelect);
  }
  if (subLangsCustomInput) subLangsCustomInput.value = settings?.sub_langs_custom || "";
  if (subFormatSelect) {
    subFormatSelect.value = settings?.sub_format || "best";
    window.CustomDropdown?.refresh(subFormatSelect);
  }
  if (subSeparateCheck) subSeparateCheck.checked = settings?.sub_separate ?? true;
  if (subEmbedCheck) subEmbedCheck.checked = settings?.sub_embed ?? false;
  if (subFilenameTemplateInput) subFilenameTemplateInput.value = settings?.sub_filename_template || "";
  // Migrate any saved state where both outputs were off.
  if (subSeparateCheck && subEmbedCheck && !subSeparateCheck.checked && !subEmbedCheck.checked) {
    subSeparateCheck.checked = true;
  }
  updateSubLangsCustomVisibility();
  updateSubFilenameTemplateVisibility();
}

// Build yt-dlp subtitle args from settings, optionally overridden by an
// explicit per-video track selection ({lang, auto}[]) and/or subtitles-only
// mode. Pure with respect to the DOM — callers pass everything in.
export function getSubtitleArgs(currentSettings, { selection = null, subsOnly = false } = {}) {
  if (!currentSettings) return [];

  const separate = currentSettings.sub_separate ?? true;
  const embed = currentSettings.sub_embed ?? false;
  const format = currentSettings.sub_format || "best";

  let wantsSubs = false;
  let wantManual = false;
  let wantAuto = false;
  let langsArg = null;

  if (selection && selection.length) {
    // Per-video selection overrides the source/language defaults.
    wantsSubs = true;
    wantManual = selection.some(t => !t.auto);
    wantAuto = selection.some(t => t.auto);
    // One --sub-langs applies to both write flags (yt-dlp#2262) — a mixed
    // manual/auto selection uses the union of the chosen languages.
    langsArg = [...new Set(selection.map(t => t.lang))].join(",");
  } else if (currentSettings.subs || subsOnly) {
    // Subtitles-only mode implies "download subtitles" even when the
    // master toggle is off — it is the per-download manual enable.
    wantsSubs = true;
    const source = currentSettings.sub_source || "auto";
    wantManual = source === "manual" || source === "both";
    wantAuto = source === "auto" || source === "both";
    const pref = currentSettings.sub_lang_pref || "en";
    if (pref === "all") {
      langsArg = "all,-live_chat";
    } else if (pref === "en_selected") {
      const extra = String(currentSettings.sub_langs_custom || "")
        .split(",").map(s => s.trim()).filter(Boolean);
      langsArg = ["en.*", ...extra].join(",");
    } else {
      langsArg = "en.*";
    }
  }

  if (!wantsSubs) return [];

  const args = [];

  // Subtitles-only has no media file to embed into — always write sidecars.
  // Otherwise: separate-files ON (or embed OFF, since write flags are then
  // the only way to fetch anything) → --write-subs / --write-auto-subs.
  const writeSeparate = subsOnly || separate || !embed;
  if (writeSeparate) {
    if (wantManual) args.push("--write-subs");
    if (wantAuto) args.push("--write-auto-subs");
    const filenameTemplate = separate
      ? String(currentSettings.sub_filename_template || "").trim()
      : "";
    if (filenameTemplate) args.push("--output", `subtitle:${filenameTemplate}`);
  } else if (wantAuto) {
    // Embed-only + auto tracks: the write flag is required to request
    // auto-generated captions at all; --embed-subs alone covers manual ones
    // (download + embed + remove sidecar, per the yt-dlp README).
    args.push("--write-auto-subs");
  }

  if (embed && !subsOnly) {
    args.push("--embed-subs");
  }

  if (langsArg) {
    args.push("--sub-langs", langsArg);
  }

  if (format && format !== "best") {
    // Preference chain: ask for the chosen format, fall back to best.
    args.push("--sub-format", `${format}/best`);
  }

  return args;
}

// At least one output method must stay ticked while subtitles are
// configured — turning subtitles off entirely is the master toggle's job.
// Unchecking the last active box snaps it back on.
function ensureSubOutputSelection(changedEl) {
  if (!subSeparateCheck?.checked && !subEmbedCheck?.checked) {
    changedEl.checked = true;
  }
}

subSourceSelect?.addEventListener("change", saveSettings);
subLangPrefSelect?.addEventListener("change", () => {
  updateSubLangsCustomVisibility();
  saveSettings();
});
subLangsCustomInput?.addEventListener("change", saveSettings);
subFormatSelect?.addEventListener("change", saveSettings);
subSeparateCheck?.addEventListener("change", () => {
  ensureSubOutputSelection(subSeparateCheck);
  updateSubFilenameTemplateVisibility();
  saveSettings();
});
subEmbedCheck?.addEventListener("change", () => {
  ensureSubOutputSelection(subEmbedCheck);
  saveSettings();
});
subFilenameTemplateInput?.addEventListener("input", saveSettings);

document.getElementById("openSubtitleSettings")?.addEventListener("click", (e) => {
  e.preventDefault();
  openAdvancedSettingsTab("subtitles");
});

document.getElementById("openAuthSettings")?.addEventListener("click", (e) => {
  e.preventDefault();
  openAdvancedSettingsTab("auth");
});

// Version-code easter egg: 7 clicks reveals the Lab tab. Cursor stays
// default — no pointer/hover styling on the version code.
(function initLabUnlock() {
  const versionCode = document.getElementById("versionCode");
  const labNav = document.querySelector('.adv-nav[data-tab="lab"]');
  if (!versionCode || !labNav) return;

  const STORAGE_KEY = "viddl_lab_unlocked";
  let clicks = 0;
  let resetTimer = null;

  function revealLab() {
    labNav.hidden = false;
    try {
      localStorage.setItem(STORAGE_KEY, "1");
    } catch (error) {
      console.warn("Could not save Lab unlock migration state:", error);
    }
  }

  async function restoreLabUnlock() {
    try {
      let unlocked = await invoke("get_lab_unlocked");
      if (!unlocked) {
        try {
          unlocked = localStorage.getItem(STORAGE_KEY) === "1";
        } catch (error) {
          console.warn("Could not read the previous Lab unlock state:", error);
        }
        if (unlocked) {
          revealLab();
          await invoke("set_lab_unlocked", { unlocked: true });
          return;
        }
      }
      if (unlocked) revealLab();
    } catch (error) {
      console.error("Could not restore the Lab unlock state:", error);
      try {
        if (localStorage.getItem(STORAGE_KEY) === "1") revealLab();
      } catch (storageError) {
        console.warn("Could not read the fallback Lab unlock state:", storageError);
      }
      showToast("Lab unlock could not be restored. Check the application logs.", "error");
    }
  }

  void restoreLabUnlock();

  versionCode.addEventListener("click", async () => {
    clicks += 1;
    if (resetTimer) clearTimeout(resetTimer);
    resetTimer = setTimeout(() => { clicks = 0; }, 2000);
    if (clicks >= 7) {
      clicks = 0;
      revealLab();
      try {
        await invoke("set_lab_unlocked", { unlocked: true });
      } catch (error) {
        console.error("Could not save the Lab unlock state:", error);
        showToast("Lab was unlocked for this session, but could not be saved for next time.", "error");
        return;
      }
      showToast("Lab unlocked — a new tab appeared in Advanced Settings", "success");
    }
  });
})();
