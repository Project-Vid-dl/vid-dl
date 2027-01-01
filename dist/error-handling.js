import { invoke } from "./vendor/core.js";
import { listen } from "./vendor/event.js";
import { ask, confirm, message as nativeMessage } from "./vendor/plugin-dialog/dist-js/index.js";
import { exit, relaunch } from "./vendor/plugin-process/dist-js/index.js";

export async function showMessage(title, message, kind = "info") {
  await nativeMessage(message, { title, kind });
}

export async function showConfirm(title, message) {
  return confirm(title + "\n" + message);
}

export function showToast(message, type) {
  const toast = document.createElement("div");
  toast.className = type === "error" ? "toast toast-error" : "toast";
  toast.textContent = message;
  document.body.appendChild(toast);

  // Trigger reflow for transition
  void toast.offsetWidth;

  toast.style.opacity = "1";

  // Auto-hide (error toasts stay longer — they carry full messages)
  setTimeout(() => {
    toast.style.opacity = "0";
    setTimeout(() => toast.remove(), 300);
  }, type === "error" ? 4500 : 1500);
}

// ─────────────────────────────────────────────
// APP-UPDATE PROMPT AND PROGRESS
// ─────────────────────────────────────────────
// The availability prompt uses a native dialog. The in-app modal is retained
// only for update progress and retry controls.
export async function showUpdateDialog({ force = false, currentVersion = "", newVersion = "" }) {
  const prompt = force
    ? `Your current version (${currentVersion}) is outdated.\n\nYou must update to version ${newVersion} or later to keep using the app.`
    : `A new version (${newVersion}) is available.\nYour current version: ${currentVersion}\n\nWould you like to update now?`;
  const shouldUpdate = await ask(prompt, {
    title: force ? "CRITICAL UPDATE REQUIRED" : "NEW UPDATE AVAILABLE",
    kind: force ? "warning" : "info",
    okLabel: "Update",
    cancelLabel: force ? "Exit" : "Cancel"
  });
  if (!shouldUpdate) {
    if (force) await exit(0);
    return false;
  }

  return new Promise((resolve) => {
    const modal = document.getElementById("updateModal");
    const titleEl = document.getElementById("updateModalTitle");
    const msgEl = document.getElementById("updateModalMessage");
    const cancelBtn = document.getElementById("updateCancelBtn");
    const updateBtn = document.getElementById("updateConfirmBtn");

    if (!modal || !titleEl || !msgEl || !cancelBtn || !updateBtn) {
      resolve(false);
      return;
    }

    let unlistenProgress = null;
    let unlistenFailed = null;

    const releaseListeners = () => {
      if (unlistenProgress) { unlistenProgress(); unlistenProgress = null; }
      if (unlistenFailed) { unlistenFailed(); unlistenFailed = null; }
    };

    const failUpdate = (message) => {
      releaseListeners();
      updateBtn.textContent = "Update";
      updateBtn.disabled = false;
      cancelBtn.disabled = false;
      msgEl.textContent = message;
    };

    const updateNow = async () => {
      if (force) {
        // Force flow: run winget OUTSIDE the app (detached). The Rust side
        // streams "update-progress" events and quits the process itself once
        // the download finishes, so the installer can replace the exe.
        updateBtn.disabled = true;
        cancelBtn.disabled = true;
        updateBtn.textContent = "Starting\u2026";

        try {
          unlistenProgress = await listen("update-progress", (e) => {
            const pct = e.payload?.percent ?? 0;
            msgEl.textContent = pct >= 90
              ? "Download complete \u2014 finishing up.\n\n" +
                "The app will close automatically to finish the update.\n" +
                "Reopen it afterwards."
              : `Downloading update\u2026 ${pct}%\n\n` +
                "The app will close automatically once the download finishes.";
          });
          unlistenFailed = await listen("update-failed", (e) => {
            failUpdate(
              "Update failed:\n\n" + (e.payload?.message || "winget error") +
              "\n\nTry again, or cancel."
            );
          });
          await invoke("start_external_update");
          msgEl.textContent =
            "Downloading update\u2026\n" +
            "The app will close automatically once the download finishes.";
        } catch (err) {
          failUpdate("Update failed:\n\n" + err + "\n\nTry again, or cancel.");
        }
        return;
      }

      // Optional (recent) update — in-app upgrade + restart, unchanged.
      const originalText = updateBtn.textContent;
      updateBtn.disabled = true;
      cancelBtn.disabled = true;
      updateBtn.textContent = "Updating\u2026";

      try {
        await invoke("run_winget_upgrade");
        msgEl.textContent = "Update installed.\n\nThe app will now restart.";
        cancelBtn.hidden = true;
        updateBtn.textContent = "Restart";
        updateBtn.disabled = false;
        updateBtn.onclick = () => { cleanup(); resolve(true); relaunch(); };
      } catch (err) {
        updateBtn.textContent = originalText;
        updateBtn.disabled = false;
        cancelBtn.disabled = false;
        msgEl.textContent = "Update failed:\n\n" + err + "\n\nTry again, or cancel.";
      }
    };

    const cancelNow = () => {
      cleanup();
      resolve(false);
      // A force update is mandatory — there is no "keep using the old version".
      if (force) exit(0);
    };

    const cleanup = () => {
      releaseListeners();
      modal.classList.remove("open");
      updateBtn.onclick = null;
      cancelBtn.onclick = null;
      cancelBtn.hidden = false;
      updateBtn.disabled = false;
      cancelBtn.disabled = false;
    };

    titleEl.textContent = "UPDATING VID-DL";
    msgEl.textContent = "Starting the updater…";
    updateBtn.onclick = updateNow;
    cancelBtn.onclick = cancelNow;

    modal.classList.add("open");
    updateBtn.focus();
    void updateNow();
  });
}

window.onerror = function(msg, src, line, col, err) {
  console.error("WINDOW ERROR:", msg, err);
};
