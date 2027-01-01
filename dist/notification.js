import { invoke } from "./vendor/core.js";
import { isPermissionGranted, requestPermission } from "./vendor/plugin-notification/dist-js/index.js";
import { settings } from "./state.js";

let _permChecked = false;


function getNotificationSettings() {
  const s = settings || {};
  return {
    enabled: s.notifications_enabled ?? false,
    sound_enabled: s.notify_sound_enabled ?? true,
    queue_added: s.notify_queue_added ?? true,
    milestone: s.notify_milestone ?? true,
    download_complete: s.notify_download_complete ?? true,
    done: s.notify_done ?? true,
    error: s.notify_error ?? true,
    queue_done: s.notify_queue_done ?? false,
    playlist_done: s.notify_playlist_done ?? true,
    app_update: s.notify_app_update ?? true,
    dependency_update: s.notify_dependency_update ?? false
  };
}

function isCategoryEnabled(category) {
  const n = getNotificationSettings();
  return n.enabled && n[category] === true;
}

export function isNotificationCategoryEnabled(category) {
  return isCategoryEnabled(category);
}

export async function requestNotificationPermission() {
  if (_permChecked) return true;
  try {
    let granted = await isPermissionGranted();
    if (!granted) {
      const result = await requestPermission();
      granted = result === "granted";
    }
    _permChecked = true;
    return granted;
  } catch (e) {
    console.error("Notification permission request failed:", e);
    _permChecked = true;
    return false;
  }
}

async function sendNotification({ type, title, body }) {
  if (!isCategoryEnabled(type)) return;
  const n = getNotificationSettings();
  try {
    await invoke("native_notify", { title, body, sound: n.sound_enabled });
  } catch (e) {
    console.warn("Native notification failed:", e);
  }
}

export function notifyQueueAdded() {
  sendNotification({ type: "queue_added", title: "Added to Queue", body: "Video queued for download" });
}

export function notifyMilestone(percent, filename) {
  sendNotification({ type: "milestone", title: `Download ${percent}%`, body: `${filename || "Video"} is ${percent}% downloaded` });
}

export function notifyDownloadComplete(filename) {
  sendNotification({ type: "download_complete", title: "Download Complete", body: `${filename || "Video"} has been downloaded` });
}

export function notifyDone(filename) {
  sendNotification({ type: "done", title: "Processing Done", body: `${filename || "Video"} is ready` });
}

export function notifyError(errorMsg) {
  sendNotification({ type: "error", title: "Download Error", body: errorMsg || "An error occurred during download" });
}

export function notifyQueueDone() {
  sendNotification({ type: "queue_done", title: "Queue Complete", body: "All downloads in the queue have finished" });
}

export function notifyPlaylistDone(playlistTitle, successful, total) {
  const failed = Math.max(0, total - successful);
  const result = failed
    ? `${successful} of ${total} videos downloaded; ${failed} failed or cancelled.`
    : `All ${total} videos downloaded successfully.`;
  sendNotification({
    type: "playlist_done",
    title: "Playlist Complete",
    body: `${playlistTitle || "Playlist"}: ${result}`
  });
}

export function notifyAppUpdate() {
  sendNotification({ type: "app_update", title: "App Update Available", body: "A new version of vid-dl is available" });
}

export function notifyDependencyUpdate() {
  sendNotification({ type: "dependency_update", title: "Dependency Update", body: "Updates available for app dependencies" });
}

