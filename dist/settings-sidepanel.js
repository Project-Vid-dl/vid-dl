import { invoke } from "./vendor/core.js";
import { open } from "./vendor/plugin-dialog/dist-js/index.js";
import { checkForUpdates } from "./firebase-db.js";
import { notifyAppUpdate } from "./notification.js";
import {
  settings, setSettings,
  setOutputDir, getOutputDir
} from "./state.js";
import { getSocketTimeoutValidationError, populateNetworkAdapters, loadCookieSettings, loadCookieTxtSettings, loadNetrcSettings, loadSponsorblockSettings, loadSubtitleSettings, syncAuthToggle } from "./settings-advanced.js";
import { applyImpersonateSettingsToUi } from "./impersonate.js";
import { showMessage, showToast, showUpdateDialog } from "./error-handling.js";
import { applyFileNamingSettings } from "./file-naming.js";
import {
  APP_VERSION,
  settingsOverlay,
  proxyToggle, proxyUrl, ipv4Toggle, proxyCustomRow,
  thumbnailToggle, subsToggle, noPlaylistToggle,
  socketTimeoutInput, sourceAddressSelect, sourceAddressNote,
  multiNetworkToggle, multiNetworkAdapters,
  checkUpdateBtn,
  presetSelect
} from "./root.js";

export function getCurrentTheme() {
  if (document.body.classList.contains("system-theme")) return "system";
  if (document.body.classList.contains("light-theme")) return "light";
  return "dark";
}

// The Output Directory button shows the folder that's actually in effect:
// the chosen folder, or the device's default downloads/vid-dl folder. Fetched
// once from the backend and cached — it never changes while the app runs.
let _defaultOutputDir;
async function getDefaultOutputDir() {
  if (_defaultOutputDir === undefined) {
    try {
      _defaultOutputDir = (await invoke("get_default_download_dir")) || "";
    } catch {
      _defaultOutputDir = "";
    }
  }
  return _defaultOutputDir;
}

// Resolve the text for the Output Directory button (custom dir, else the
// device default, else "Browse…" while the backend is still answering).
async function resolveOutputDirLabel() {
  return window._outputDir || (await getDefaultOutputDir()) || "Browse…";
}

export function isEffectivelyDark() {
  return !document.body.classList.contains("light-theme");
}

export async function syncNativeTitlebarTheme() {
  if (settings?.controls !== "native") return;
  try {
    await invoke("set_titlebar_theme", { isDark: isEffectivelyDark() });
  } catch (err) {
    console.error("Failed to sync native titlebar theme:", err);
  }
}

export function getSettingsFromUI() {
  const speedInput = document.getElementById("speedLimitInput");
  const presetSelect = document.getElementById("presetSelect");
  return {
    theme: getCurrentTheme(),
    controls: settings?.controls || "native",
    thumbnail: thumbnailToggle?.checked ?? false,
    subs: subsToggle?.checked ?? false,
    sub_source: document.getElementById("subSourceSelect")?.value || "auto",
    sub_lang_pref: document.getElementById("subLangPrefSelect")?.value || "en",
    sub_langs_custom: document.getElementById("subLangsCustomInput")?.value.trim() || "",
    sub_format: document.getElementById("subFormatSelect")?.value || "best",
    sub_embed: document.getElementById("subEmbedCheck")?.checked ?? false,
    sub_separate: document.getElementById("subSeparateCheck")?.checked ?? true,
    sub_filename_template: document.getElementById("subFilenameTemplateInput")?.value.trim() || "",
    no_playlist: noPlaylistToggle?.checked ?? true,
    metadata: document.getElementById("metadataToggle")?.checked ?? false,
    output_dir: window._outputDir || "",
    video_filename_template: document.getElementById("videoTemplateInput")?.value.trim() || "",
    audio_filename_template: document.getElementById("audioTemplateInput")?.value.trim() || "",
    restrict_filenames: document.getElementById("restrictFilenamesToggle")?.checked ?? false,
    playlist_reverse: document.getElementById("playlistReverseToggle")?.checked ?? false,
    duplicate_handling: document.getElementById("duplicateHandlingSelect")?.value || "rename",
    speed_limit: speedInput ? speedInput.value.trim() : "",
    proxy_enabled: proxyToggle?.checked ?? false,
    ipv4_enabled: ipv4Toggle?.checked ?? false,
    proxy_url: proxyUrl?.value.trim() || "",
    socket_timeout: socketTimeoutInput?.value.trim() || "",
    source_address_name: sourceAddressSelect?.value || "",
    multi_network_enabled: multiNetworkToggle?.checked ?? false,
    multi_network_adapters: multiNetworkAdapters?.children.length
      ? Array.from(
        multiNetworkAdapters.querySelectorAll('input[type="checkbox"]:checked')
      ).map(input => input.value)
      : (settings?.multi_network_adapters ?? []),
    impersonate_enabled: document.getElementById("impersonateEnabled")?.checked ?? false,
    impersonate_target: document.getElementById("impersonateTarget")?.value || "",
    preset: presetSelect?.value || (settings && settings.preset) || "choose",
    custom_presets: (settings && settings.custom_presets) || [],
    notifications_enabled: document.getElementById("notificationsEnabled")?.checked ?? false,
    notify_sound_enabled: document.getElementById("notifySoundEnabled")?.checked ?? true,
    notify_queue_added: document.getElementById("notifyQueueAdded")?.checked ?? true,
    notify_milestone: document.getElementById("notifyMilestone")?.checked ?? true,
    notify_download_complete: document.getElementById("notifyDownloadComplete")?.checked ?? true,
    notify_done: document.getElementById("notifyDone")?.checked ?? true,
    notify_error: document.getElementById("notifyError")?.checked ?? true,
    notify_queue_done: document.getElementById("notifyQueueDone")?.checked ?? false,
    notify_playlist_done: document.getElementById("notifyPlaylistDone")?.checked ?? true,
    notify_app_update: document.getElementById("notifyAppUpdate")?.checked ?? true,
    notify_dependency_update: document.getElementById("notifyDependencyUpdate")?.checked ?? false,
    auto_update_ytdlp: document.getElementById("autoUpdateYtdlp")?.checked ?? false,
    ffmpeg_path: settings?.ffmpeg_path || "",
    aria2c_path: settings?.aria2c_path || "",
    aria2c_ytdlp_enabled: document.getElementById("aria2cYtdlpEnabled")?.checked ?? false,
    aria2_output_dir: document.getElementById("aria2OutputDirectory")?.value || "",
    aria2_speed_limit_kib: Number(document.getElementById("aria2SpeedLimit")?.value) || 0,
    aria2_connections: Number(document.getElementById("aria2Connections")?.value) || 8,
    aria2_split: Number(document.getElementById("aria2Split")?.value) || 8,
    aria2_max_tries: Number(document.getElementById("aria2MaxTries")?.value) || 5,
    aria2_retry_wait: Number(document.getElementById("aria2RetryWait")?.value) || 0,
    aria2_min_split_size_mib: Number(document.getElementById("aria2MinSplitSize")?.value) || 20,
    aria2_upload_limit_kib: Number(document.getElementById("aria2UploadLimit")?.value) || 0,
    aria2_file_allocation: document.getElementById("aria2FileAllocation")?.value || "none",
    aria2_check_integrity: document.getElementById("aria2CheckIntegrity")?.checked ?? true,
    aria2_enable_dht: document.getElementById("aria2EnableDht")?.checked ?? true,
    aria2_disable_ipv6: document.getElementById("aria2DisableIpv6")?.checked ?? false,
    auto_paste: document.getElementById("autoPaste")?.checked ?? false,
    startup_on_start: document.getElementById("startupOnStart")?.checked ?? false,
    minimize_to_tray: document.getElementById("minimizeToTray")?.checked ?? false,
    show_logs: document.getElementById("showLogs")?.checked ?? false,
    hardware_acceleration: document.getElementById("hardwareAcceleration")?.checked ?? false,
    auth_enabled: document.getElementById("authToggle")?.checked ?? false,
    cookie_enabled: document.getElementById("cookieToggle")?.checked ?? false,
    cookie_browser: document.getElementById("cookieBrowserSelect")?.value || "edge",
    cookie_profile: document.getElementById("cookieProfileSelect")?.value || "Default",
    netrc_enabled: document.getElementById("netrcToggle")?.checked ?? false,
    cookie_txt_enabled: document.getElementById("cookieTxtToggle")?.checked ?? false,
    cookie_txt_path: settings?.cookie_txt_path ?? "",
    sponsorblock_enabled: document.getElementById("sponsorblockToggle")?.checked ?? false,
    sponsorblock_action: document.getElementById("sponsorblockAction")?.value || "mark",
    sponsorblock_categories: Array.from(document.querySelectorAll("#sponsorblockCategories .sb-tag.active")).map(tag => tag.dataset.cat)
  };
}

export function getDefaultSettings() {
  return {
    theme: "dark",
    controls: "native",
    thumbnail: false,
    subs: false,
    sub_source: "auto",
    sub_lang_pref: "en",
    sub_langs_custom: "",
    sub_format: "best",
    sub_embed: false,
    sub_separate: true,
    sub_filename_template: "",
    no_playlist: true,
    output_dir: "",
    output_template: "",
    video_filename_template: "",
    audio_filename_template: "",
    restrict_filenames: false,
    playlist_reverse: false,
    duplicate_handling: "rename",
    speed_limit: "",
    metadata: false,
    proxy_enabled: false,
    proxy_url: "",
    socket_timeout: "",
    source_address_name: "",
    multi_network_enabled: false,
    multi_network_adapters: [],
    impersonate_enabled: false,
    impersonate_target: "",
    preset: "choose",
    custom_presets: [],
    notifications_enabled: false,
    notify_sound_enabled: true,
    notify_queue_added: true,
    notify_milestone: false,
    notify_download_complete: true,
    notify_done: true,
    notify_error: true,
    notify_queue_done: false,
    notify_playlist_done: true,
    notify_app_update: true,
    notify_dependency_update: false,
    auto_update_ytdlp: false,
    ffmpeg_path: "",
    aria2c_path: "",
    aria2c_ytdlp_enabled: false,
    aria2_output_dir: "",
    aria2_speed_limit_kib: 0,
    aria2_connections: 8,
    aria2_split: 8,
    aria2_max_tries: 5,
    aria2_retry_wait: 5,
    aria2_min_split_size_mib: 20,
    aria2_upload_limit_kib: 0,
    aria2_file_allocation: "none",
    aria2_check_integrity: true,
    aria2_enable_dht: true,
    aria2_disable_ipv6: false,
    auto_paste: false,
    startup_on_start: true,
    minimize_to_tray: false,
    show_logs: false,
    hardware_acceleration: false,
    auth_enabled: false,
    cookie_enabled: false,
    cookie_browser: "edge",
    cookie_profile: "Default",
    netrc_enabled: false,
    cookie_txt_enabled: false,
    cookie_txt_path: "",
    sponsorblock_enabled: false,
    sponsorblock_action: "mark",
    sponsorblock_categories: ["sponsor", "selfpromo", "intro", "outro", "preview", "interaction", "filler"]
  };
}

export async function saveSettings() {
  if (!settings) {
    setSettings(getDefaultSettings());
  }

  const timeoutError = getSocketTimeoutValidationError();
  if (timeoutError) {
    console.warn("[settings] save blocked:", timeoutError);
    socketTimeoutInput?.classList.add("setting-input-invalid");
    return false;
  }
  socketTimeoutInput?.classList.remove("setting-input-invalid");

  const newSettings = getSettingsFromUI();
  console.log("[settings] changed \u2192 saving:", newSettings);

  try {
    await invoke("save_settings", { settings: newSettings });
    setSettings(newSettings);
    window._outputDir = newSettings.output_dir;
    if (proxyToggle) proxyToggle.disabled = newSettings.multi_network_enabled;
    console.log("[settings] saved successfully");
    return true;
  } catch (err) {
    console.error("[settings] save failed:", err);
    if (newSettings.multi_network_enabled || settings?.multi_network_enabled) {
      showToast(`Could not save Multi-Network settings: ${err}`, "error");
    }
    return false;
  }
}

export function loadSavedSettings() {
  if (!settings) {
    console.warn("[settings] loadSavedSettings called but settings is null");
    return;
  }

  console.log("[settings] loaded \u2192 applying to UI:", settings);

  if (settings.theme === "light") {
    document.body.classList.add("light-theme");
    document.body.classList.remove("system-theme");
  } else if (settings.theme === "system") {
    document.body.classList.add("system-theme");
    document.body.classList.remove("light-theme");
  } else {
    document.body.classList.remove("light-theme", "system-theme");
  }

  if (settings.controls === "native") {
    document.body.classList.add("native-window");
  } else {
    document.body.classList.remove("native-window");
  }
  document.body.classList.remove("controls-pending");
  document.querySelectorAll("#generalTab .control-card").forEach(card => {
    card.classList.toggle("active", card.dataset.controls === (settings.controls || "native"));
  });

  if (thumbnailToggle) thumbnailToggle.checked = settings.thumbnail ?? false;
  if (subsToggle) subsToggle.checked = settings.subs ?? false;
  const metaToggle = document.getElementById("metadataToggle");
  if (metaToggle) metaToggle.checked = settings.metadata ?? false;
  if (noPlaylistToggle) noPlaylistToggle.checked = settings.no_playlist ?? true;
  if (proxyToggle) {
    proxyToggle.checked = settings.proxy_enabled ?? false;
    proxyToggle.disabled = settings.multi_network_enabled ?? false;
    proxyCustomRow?.classList.toggle("visible", proxyToggle.checked);
  }
  if (proxyUrl) proxyUrl.value = settings.proxy_url ?? "";
  if (ipv4Toggle) ipv4Toggle.checked = settings.ipv4_enabled ?? true;
  if (socketTimeoutInput) socketTimeoutInput.value = settings.socket_timeout ?? "";
  if (multiNetworkToggle) {
    multiNetworkToggle.checked = settings.multi_network_enabled ?? false;
  }

  populateNetworkAdapters(
    settings.source_address_name ?? "",
    settings.multi_network_adapters ?? []
  );

  window._outputDir = settings.output_dir || "";
  const chooseDirBtn = document.getElementById("chooseDirBtn");
  if (chooseDirBtn) {
    resolveOutputDirLabel().then(label => {
      chooseDirBtn.textContent = label;
      chooseDirBtn.title = label;
    });
  }
  const resetDirBtn = document.getElementById("resetOutputDirBtn");
  if (resetDirBtn) resetDirBtn.hidden = !settings.output_dir;

  const speedInput = document.getElementById("speedLimitInput");
  if (speedInput) speedInput.value = settings.speed_limit || "";

  // Migrate the legacy single output_template into the per-type templates
  // (audio templates contain bitrate/track fields; everything else is video).
  if (!settings.video_filename_template && !settings.audio_filename_template && settings.output_template) {
    if (/%\((?:abr|artist|album|track|track_number)\)/.test(settings.output_template)) {
      settings.audio_filename_template = settings.output_template;
    } else {
      settings.video_filename_template = settings.output_template;
    }
  }
  applyFileNamingSettings(settings);

  if (presetSelect) {
    presetSelect.value = settings.preset || "choose";
    presetSelect.dispatchEvent(new Event("change"));
    window.CustomDropdown?.refresh(presetSelect);
  }

  const dupSelect = document.getElementById("duplicateHandlingSelect");
  if (dupSelect) {
    const dupVal = settings.duplicate_handling || "rename";
    dupSelect.value = Array.from(dupSelect.options).some(o => o.value === dupVal) ? dupVal : "rename";
    window.CustomDropdown?.refresh(dupSelect);
  }

  const notifMap = {
    notificationsEnabled: "notifications_enabled",
    notifySoundEnabled: "notify_sound_enabled",
    notifyQueueAdded: "notify_queue_added",
    notifyMilestone: "notify_milestone",
    notifyDownloadComplete: "notify_download_complete",
    notifyDone: "notify_done",
    notifyError: "notify_error",
    notifyQueueDone: "notify_queue_done",
    notifyPlaylistDone: "notify_playlist_done",
    notifyAppUpdate: "notify_app_update",
    notifyDependencyUpdate: "notify_dependency_update",
  };
  Object.entries(notifMap).forEach(([id, key]) => {
    const el = document.getElementById(id);
    if (el) el.checked = settings[key] ?? (key === "notifications_enabled" ? false : true);
  });

  const autoUpdateYtdlp = document.getElementById("autoUpdateYtdlp");
  if (autoUpdateYtdlp) autoUpdateYtdlp.checked = settings.auto_update_ytdlp ?? false;

  const aria2cYtdlpEnabled = document.getElementById("aria2cYtdlpEnabled");
  if (aria2cYtdlpEnabled) aria2cYtdlpEnabled.checked = settings.aria2c_ytdlp_enabled ?? false;

  const startupOnStart = document.getElementById("startupOnStart");
  if (startupOnStart) startupOnStart.checked = settings.startup_on_start ?? false;

  const minimizeToTray = document.getElementById("minimizeToTray");
  if (minimizeToTray) minimizeToTray.checked = settings.minimize_to_tray ?? false;

  const autoPaste = document.getElementById("autoPaste");
  if (autoPaste) autoPaste.checked = settings.auto_paste ?? false;

  const aria2OutputDirectory = document.getElementById("aria2OutputDirectory");
  if (aria2OutputDirectory) aria2OutputDirectory.value = settings.aria2_output_dir || "";
  const aria2NumericDefaults = {
    aria2SpeedLimit: [settings.aria2_speed_limit_kib, 0],
    aria2Connections: [settings.aria2_connections, 8],
    aria2Split: [settings.aria2_split, 8],
    aria2MaxTries: [settings.aria2_max_tries, 5],
    aria2RetryWait: [settings.aria2_retry_wait, 5],
    aria2MinSplitSize: [settings.aria2_min_split_size_mib, 20],
    aria2UploadLimit: [settings.aria2_upload_limit_kib, 0]
  };
  for (const [id, [value, fallback]] of Object.entries(aria2NumericDefaults)) {
    const input = document.getElementById(id);
    const shouldFallback = value == null
      || (["aria2Connections", "aria2Split", "aria2MaxTries", "aria2MinSplitSize"].includes(id) && Number(value) === 0);
    if (input) input.value = String(shouldFallback ? fallback : value);
  }
  const aria2Integrity = document.getElementById("aria2CheckIntegrity");
  if (aria2Integrity) aria2Integrity.checked = settings.aria2_check_integrity ?? true;
  const aria2EnableDht = document.getElementById("aria2EnableDht");
  if (aria2EnableDht) aria2EnableDht.checked = settings.aria2_enable_dht ?? true;
  const aria2DisableIpv6 = document.getElementById("aria2DisableIpv6");
  if (aria2DisableIpv6) aria2DisableIpv6.checked = settings.aria2_disable_ipv6 ?? false;
  const aria2FileAllocation = document.getElementById("aria2FileAllocation");
  if (aria2FileAllocation) {
    aria2FileAllocation.value = settings.aria2_file_allocation || "none";
    window.CustomDropdown?.refresh(aria2FileAllocation);
  }

  const showLogs = document.getElementById("showLogs");
  if (showLogs) showLogs.checked = settings.show_logs ?? false;

  const hardwareAcceleration = document.getElementById("hardwareAcceleration");
  if (hardwareAcceleration) hardwareAcceleration.checked = settings.hardware_acceleration ?? false;

  const authToggle = document.getElementById("authToggle");
  if (authToggle) authToggle.checked = settings.auth_enabled ?? false;

  document.querySelectorAll("#generalTab .theme-card").forEach(card => {
    card.classList.toggle("active", card.dataset.theme === (settings.theme || "dark"));
  });

  applyImpersonateSettingsToUi();
  applySystemThemeWatch();
  loadCookieSettings();
  loadCookieTxtSettings();
  loadNetrcSettings();
  loadSponsorblockSettings();
  loadSubtitleSettings();
  syncAuthToggle();
}

export function applySystemThemeWatch() {
  const mq = window.matchMedia("(prefers-color-scheme: light)");
  const apply = () => {
    if (getCurrentTheme() === "system") {
      document.body.classList.toggle("light-theme", mq.matches);
      syncNativeTitlebarTheme();
    }
  };
  apply();
  if (!window._systemThemeListenerAttached) {
    mq.addEventListener("change", apply);
    window._systemThemeListenerAttached = true;
  }
}

export function getProxyValue() {
  if (settings?.multi_network_enabled) return null;
  if (!proxyToggle?.checked) return null;
  return proxyUrl?.value.trim() ?? "";
}

export async function checkUpdatesOnStartup() {
  try {
    const updateStatus = await checkForUpdates(APP_VERSION);
    if (updateStatus.needsForceUpdate) {
      console.warn("Force update required!");
      notifyAppUpdate();
      const force = updateStatus.forceVersion;
      const requiredVersion = `${force.major}.${force.minor}`;
      await showUpdateDialog({
        force: true,
        currentVersion: APP_VERSION,
        newVersion: requiredVersion
      });
    } else if (updateStatus.needsRecentUpdate) {
      console.log("Recent update available");
      notifyAppUpdate();
    }
    return updateStatus;
  } catch (err) {
    console.error("Error checking updates:", err);
    return { checkFailed: true };
  }
}

checkUpdateBtn?.addEventListener("click", async () => {
  console.log("Update check button clicked");
  checkUpdateBtn.disabled = true;
  checkUpdateBtn.style.opacity = "0.5";

  try {
    console.log("Calling checkForUpdates with version:", APP_VERSION);
    const updateStatus = await checkForUpdates(APP_VERSION);
    console.log("Update status received:", updateStatus);

    if (updateStatus.checkFailed) {
      console.log("Update check failed (offline?). Not claiming up to date.");
      await showMessage(
        "UPDATE CHECK FAILED",
        "Could not reach the update server.\n\nCheck your internet connection and try again.",
        "error"
      );
    } else if (updateStatus.needsForceUpdate) {
      const force = updateStatus.forceVersion;
      const requiredVersion = `${force.major}.${force.minor}`;
      console.log("Force update needed. Required version:", requiredVersion);
      await showUpdateDialog({
        force: true,
        currentVersion: APP_VERSION,
        newVersion: requiredVersion
      });
    } else if (updateStatus.needsRecentUpdate) {
      const recent = updateStatus.recentVersion;
      const availableVersion = `${recent.major}.${recent.minor}.${recent.patch}`;
      console.log("Recent update available. New version:", availableVersion);

      await showUpdateDialog({
        force: false,
        currentVersion: APP_VERSION,
        newVersion: availableVersion
      });
    } else {
      console.log("App is up to date");
      await showMessage("APP UP TO DATE", "You are using the latest version!", "info");
    }
  } catch (err) {
    console.error("Error checking updates:", err);
    await showMessage("UPDATE CHECK FAILED", "Failed to check for updates. Please try again.", "error");
  } finally {
    checkUpdateBtn.disabled = false;
    checkUpdateBtn.style.opacity = "1";
  }
});

export function initSettings() {
  const settingsBtnEl = document.getElementById("settingsBtn");
  settingsBtnEl?.addEventListener("click", () => {
    settingsOverlay.classList.add("open");
    const settingsBody = settingsOverlay?.querySelector(".settings-body");
    if (settingsBody) settingsBody.scrollTop = 0;
    // Soft colour pulse on click — drop-zone feel, no ring.
    settingsBtnEl.classList.remove("hype-click");
    void settingsBtnEl.offsetWidth;
    settingsBtnEl.classList.add("hype-click");
  });

  document.getElementById("settingsClose")
    ?.addEventListener("click", () => {
      settingsOverlay.classList.remove("open");
    });

  settingsOverlay?.addEventListener("click", e => {
    if (e.target === settingsOverlay) {
      settingsOverlay.classList.remove("open");
    }
  });

  proxyToggle?.addEventListener("change", () => {
    proxyCustomRow.classList.toggle("visible", proxyToggle.checked);
  });

  proxyUrl?.addEventListener("input", saveSettings);
  proxyUrl?.addEventListener("change", saveSettings);
  proxyUrl?.addEventListener("blur", saveSettings);

  initNumberSteppers();
}

export function initNumberSteppers() {
  document.querySelectorAll('input[type=number].setting-input').forEach(input => {
    if (input.parentElement?.classList.contains('setting-input-wrap')) return;
    const wrap = document.createElement('span');
    wrap.className = 'setting-input-wrap';
    input.parentElement?.insertBefore(wrap, input);
    wrap.appendChild(input);

    const stepper = document.createElement('span');
    stepper.className = 'setting-stepper';

    const up = document.createElement('button');
    up.type = 'button';
    up.className = 'setting-stepper-btn';
    up.innerHTML = '&#9650;';
    up.tabIndex = -1;

    const down = document.createElement('button');
    down.type = 'button';
    down.className = 'setting-stepper-btn';
    down.innerHTML = '&#9660;';
    down.tabIndex = -1;

    const step = parseFloat(input.step) || 1;

    up.addEventListener('click', () => {
      const max = input.max !== '' ? parseFloat(input.max) : Infinity;
      const val = parseFloat(input.value) || 0;
      const next = Math.min(val + step, max);
      input.value = String(next);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    down.addEventListener('click', () => {
      const min = input.min !== '' ? parseFloat(input.min) : -Infinity;
      const val = parseFloat(input.value) || 0;
      const next = Math.max(val - step, min);
      if (input.id === 'speedLimitInput' && next <= 0) {
        input.value = '';
      } else {
        input.value = String(next);
      }
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    stepper.appendChild(up);
    stepper.appendChild(down);
    wrap.appendChild(stepper);
  });
}

export function initOutputPath() {
  const chooseBtn = document.getElementById("chooseDirBtn");
  const resetBtn = document.getElementById("resetOutputDirBtn");

  const refreshDirUI = () => {
    const dir = window._outputDir || "";
    if (chooseBtn) {
      resolveOutputDirLabel().then(label => {
        chooseBtn.textContent = label;
        chooseBtn.title = label;
      });
    }
    // Reset button only appears when a custom folder has been chosen.
    if (resetBtn) resetBtn.hidden = !dir;
  };

  chooseBtn?.addEventListener("click", async () => {
    try {
      // Open a native folder picker (Tauri dialog API).
      const picked = await open({ directory: true, multiple: false });
      const dir = Array.isArray(picked) ? picked[0] : picked;
      if (typeof dir === "string" && dir.trim()) {
        window._outputDir = dir.trim();
        await saveSettings();
        refreshDirUI();
      }
    } catch (err) {
      console.error("[output dir] folder picker failed:", err);
      alert("Could not open the folder picker: " + (err?.message || String(err)));
    }
  });

  // Reset back to the default folder (downloads/vid-dl — empty string on
  // disk means "use the default").
  resetBtn?.addEventListener("click", async () => {
    window._outputDir = "";
    await saveSettings();
    refreshDirUI();
  });

  refreshDirUI();
}
