import { invoke } from "./vendor/core.js";
import { getRecentHistory, previewHistoryItem } from "./history.js";
import { formatFileSizeLabel } from "./units.js";
import { getDeveloperNotice } from "./firebase-db.js";
import { initDownloadStatistics } from "./statistics.js";

const $ = id => document.getElementById(id);
const HOME_USERNAME_CACHE_KEY = "vid-dl-home-username";
const HOME_USERNAME_CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_HOME_ANNOUNCEMENT = "Pick up where you left off or start something new.";
let homeUsername = "";
let announcementTransitionTimer = null;
let ytdlpUpdateAnnouncement = "";

function greetingForDate(date = new Date()) {
  const month = date.getMonth();
  const day = date.getDate();
  if ((month === 11 && day === 31) || (month === 0 && day <= 2)) return "Happy New Year";
  const hour = date.getHours();
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

function updateGreeting() {
  const greeting = $("homeGreeting");
  if (greeting) greeting.textContent = `${greetingForDate()}, ${homeUsername}`;
}

function readCachedHomeUsername() {
  try {
    const raw = localStorage.getItem(HOME_USERNAME_CACHE_KEY);
    if (!raw) return null;

    const cached = JSON.parse(raw);
    if (
      typeof cached.username !== "string"
      || !Number.isFinite(cached.cachedAt)
      || cached.cachedAt <= 0
      || cached.cachedAt > Date.now()
    ) {
      console.warn("Ignoring invalid cached Home username.");
      return null;
    }

    return { username: cached.username.trim(), cachedAt: cached.cachedAt };
  } catch (error) {
    console.warn("Unable to read the cached Home username:", error);
    return null;
  }
}

function cacheHomeUsername(username) {
  try {
    localStorage.setItem(HOME_USERNAME_CACHE_KEY, JSON.stringify({
      username,
      cachedAt: Date.now()
    }));
  } catch (error) {
    console.warn("Unable to cache the Home username in browser storage:", error);
  }
}

async function fetchHomeUsername() {
  try {
    const username = (await invoke("get_home_username"))?.trim() || "";
    homeUsername = username;
    cacheHomeUsername(username);
    updateGreeting();
    return { username, error: null };
  } catch (error) {
    console.error("Unable to load the local Home username:", error);
    return { username: homeUsername, error };
  }
}

const cachedHomeUsername = readCachedHomeUsername();
homeUsername = cachedHomeUsername?.username || "";
const homeUsernameRefresh = !cachedHomeUsername
  || Date.now() - cachedHomeUsername.cachedAt >= HOME_USERNAME_CACHE_TTL
  ? fetchHomeUsername()
  : Promise.resolve({ username: cachedHomeUsername.username, error: null });

updateGreeting();

function updateHomeAnnouncement(message) {
  const announcement = $("homeAnnouncement");
  if (!announcement || announcement.textContent === message) return;

  if (announcementTransitionTimer !== null) {
    window.clearTimeout(announcementTransitionTimer);
    announcementTransitionTimer = null;
  }

  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    announcement.textContent = message;
    announcement.classList.remove("is-leaving", "is-entering");
    return;
  }

  announcement.classList.remove("is-entering");
  announcement.classList.add("is-leaving");
  announcementTransitionTimer = window.setTimeout(() => {
    announcement.textContent = message;
    announcement.classList.remove("is-leaving");
    announcement.classList.add("is-entering");
    announcement.addEventListener("animationend", () => {
      announcement.classList.remove("is-entering");
    }, { once: true });
    announcementTransitionTimer = null;
  }, 180);
}

window.addEventListener("ytdlp-updated", event => {
  const version = String(event.detail?.version || "").trim();
  if (!version) return;
  ytdlpUpdateAnnouncement = `yt-dlp has successfully updated to ${version}.`;
  updateHomeAnnouncement(ytdlpUpdateAnnouncement);
});

export async function resolveHomeAnnouncement(appUpdateStatus, ytdlpStatus) {
  if (!appUpdateStatus || appUpdateStatus.checkFailed) {
    console.warn("Home announcement left at its default because the app update check did not complete.");
    return;
  }
  if (!ytdlpStatus || ytdlpStatus.error || !ytdlpStatus.current || ytdlpStatus.latestCheckFailed) {
    console.warn("Home announcement left at its default because the yt-dlp update check did not complete.");
    return;
  }

  if (appUpdateStatus.needsForceUpdate || appUpdateStatus.needsRecentUpdate) {
    const version = appUpdateStatus.needsForceUpdate
      ? appUpdateStatus.forceVersion
      : appUpdateStatus.recentVersion;
    const versionLabel = [version?.major, version?.minor, version?.patch]
      .filter(part => part !== undefined)
      .join(".");
    updateHomeAnnouncement(
      appUpdateStatus.needsForceUpdate
        ? `A required vid-dl update is available${versionLabel ? `: ${versionLabel}` : ""}.`
        : `A vid-dl update is available${versionLabel ? `: ${versionLabel}` : ""}.`
    );
    return;
  }

  if (ytdlpStatus.latest && ytdlpStatus.latest !== ytdlpStatus.current) {
    updateHomeAnnouncement(`A yt-dlp update is available: ${ytdlpStatus.latest}.`);
    return;
  }

  if (ytdlpUpdateAnnouncement) {
    updateHomeAnnouncement(ytdlpUpdateAnnouncement);
    return;
  }

  try {
    const notice = await getDeveloperNotice();
    if (notice?.availability && notice.notice) {
      updateHomeAnnouncement(notice.notice);
    } else {
      updateHomeAnnouncement(DEFAULT_HOME_ANNOUNCEMENT);
    }
  } catch (error) {
    console.error("Unable to load the developer Home announcement:", error);
    updateHomeAnnouncement(DEFAULT_HOME_ANNOUNCEMENT);
  }
}

const PLATFORM_ICON_RULES = [
  { test: /youtube|youtu\.be/, icon: "youtube.svg" },
  { test: /facebook|fb\.watch/, icon: "facebook.svg" },
  { test: /instagram/, icon: "instagram.svg" },
  { test: /tiktok|tik-tok/, icon: "tiktok.svg" },
  { test: /vimeo/, icon: "vimeo.svg" },
  { test: /twitch/, icon: "twitch.svg" },
  { test: /twitter|(^|\.)x\.com|\bx\b/, icon: "x.svg" },
  { test: /torrent|magnet|bittorrent/, icon: "torrent.svg" },
];

function getPlatformIconUrl(platform) {
  const normalized = String(platform || "").toLowerCase();
  const match = PLATFORM_ICON_RULES.find(rule => rule.test.test(normalized));
  return `./icons/${match?.icon || "generic.svg"}`;
}

function renderRecentDownloads(items) {
  const list = $("homeRecentDownloads");
  const empty = $("homeRecentEmpty");
  if (!list || !empty) return;

  list.replaceChildren();
  empty.hidden = items.length > 0;
  for (const item of items) {
    const row = document.createElement("div");
    row.className = "home-recent-item";
    row.setAttribute("tabindex", "0");

    const iconWrap = document.createElement("span");
    iconWrap.className = "home-recent-icon";
    iconWrap.setAttribute("aria-hidden", "true");
    const icon = document.createElement("img");
    icon.alt = "";
    icon.src = getPlatformIconUrl(item.platform);
    iconWrap.appendChild(icon);

    const copy = document.createElement("span");
    copy.className = "home-recent-copy";

    const title = document.createElement("strong");
    title.textContent = item.title || item.file_name || item.url || "Untitled download";
    title.title = title.textContent;

    const details = [item.platform, item.quality, item.format, formatFileSizeLabel(item.filesize || 0)]
      .filter(Boolean)
      .join(" · ");
    const meta = document.createElement("small");
    meta.textContent = details || "Download complete";

    copy.append(title, meta);
    row.append(iconWrap, copy);
    list.appendChild(row);

    row.addEventListener("click", () => {
      list.querySelectorAll(".home-recent-item.preview-focused").forEach(focused => {
        focused.classList.remove("preview-focused");
      });
      row.classList.add("preview-focused");
      row.focus({ preventScroll: true });
    });
    row.addEventListener("keydown", event => {
      if (event.code !== "Space") return;
      event.preventDefault();
      if (event.repeat) return;
      void previewHistoryItem(item);
    });

    row.addEventListener("dblclick", async () => {
      try {
        let path = item.file_path || "";
        if (!path || !await invoke("path_exists", { path })) {
          path = await invoke("find_history_file", {
            downloadId: item.download_id || "",
            fileName: item.file_name || "",
            originalPath: item.file_path || ""
          });
        }
        if (!path) {
          showToast("The downloaded file could not be found.", "error");
          return;
        }
        await invoke("open_file", { path });
      } catch (error) {
        console.error("Could not open the recent download:", error);
        showToast("Could not open the downloaded file.", "error");
      }
    });
    row.addEventListener("contextmenu", event => {
      event.preventDefault();
      event.stopPropagation();
    });
  }
}

export async function refreshHomeRecentDownloads() {
  try {
    renderRecentDownloads(await getRecentHistory(5));
  } catch (error) {
    console.error("Unable to load recent downloads for Home:", error);
    const empty = $("homeRecentEmpty");
    if (empty) {
      empty.textContent = "Recent downloads could not be loaded.";
      empty.hidden = false;
    }
  }
}

export async function initHome() {
  window.addEventListener("history-updated", refreshHomeRecentDownloads);
  refreshHomeRecentDownloads();
  initDownloadStatistics();

  document.querySelectorAll("[data-home-page]").forEach(button => {
    button.addEventListener("click", () => window.switchPage(button.dataset.homePage));
  });
  document.querySelectorAll("[data-home-processor]").forEach(button => {
    button.addEventListener("click", async () => {
      await window.switchPage("video-processor");
      document.querySelector(`[data-processor-tab="${button.dataset.homeProcessor}"]`)?.click();
    });
  });
  $("homePlaylist")?.addEventListener("click", async () => {
    await window.switchPage("playlist");
  });
  $("homeViewHistory")?.addEventListener("click", () => window.switchPage("history"));

  homeUsernameRefresh.then(({ username, error }) => {
    if (error) {
      if (!username) showHomeUsernameLoadError();
    } else if (!username) {
      setupUsernamePrompt();
    }
  }).catch(error => {
    console.error("Unable to initialize the Home username prompt:", error);
  });
}

function showHomeUsernameLoadError() {
  const modal = $("homeUsernameModal");
  const message = $("homeUsernameError");
  if (modal && message) {
    modal.hidden = false;
    modal.classList.add("open");
    message.textContent = "Could not load your local profile. Please restart the app and try again.";
    message.hidden = false;
  }
}

function setupUsernamePrompt() {
  const modal = $("homeUsernameModal");
  const form = $("homeUsernameForm");
  const input = $("homeUsernameInput");
  const error = $("homeUsernameError");
  if (!modal || !form || !input || !error) {
    throw new Error("The welcome name form is unavailable.");
  }

  modal.hidden = false;
  modal.classList.add("open");
  requestAnimationFrame(() => input.focus());

  form.addEventListener("submit", async event => {
    event.preventDefault();
    const username = input.value.trim();
    if (!username) {
      error.textContent = "Enter a name to continue.";
      error.hidden = false;
      input.focus();
      return;
    }

    const submit = form.querySelector('button[type="submit"]');
    submit.disabled = true;
    error.hidden = true;
    try {
      homeUsername = await invoke("save_home_username", { username });
      cacheHomeUsername(homeUsername);
      modal.classList.remove("open");
      modal.hidden = true;
      updateGreeting();
    } catch (saveError) {
      console.error("Unable to save the local Home username:", saveError);
      error.textContent = "Could not save your name on this device. Please try again.";
      error.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });
}
