import { invoke } from "./vendor/core.js";

function setExtensionStatus(message, isError = false) {
  const status = document.getElementById("extensionLabStatus");
  if (!status) return;
  status.textContent = message;
  status.style.color = isError ? "var(--error)" : "";
}

export function initExtensionLab() {
  const registerButton = document.getElementById("extensionRegisterBtn");
  const speedTestButton = document.getElementById("internetSpeedTestBtn");
  const speedTestResult = document.getElementById("internetSpeedTestResult");
  let lastConnected = null;
  let checking = false;

  async function refreshConnectionStatus() {
    if (checking) return;
    checking = true;
    try {
      const connected = await invoke("is_native_host_connected");
      registerButton.textContent = connected ? "Connected" : "Connect Browser Companion";
      registerButton.disabled = connected;
      if (connected) {
        setExtensionStatus("Browser companion connected.");
      } else if (lastConnected === true) {
        setExtensionStatus("Browser companion disconnected. Reconnect from the browser extension.");
      }
      lastConnected = connected;
    } catch (error) {
      setExtensionStatus(`Unable to check browser companion connection: ${error}`, true);
    } finally {
      checking = false;
    }
  }

  registerButton?.addEventListener("click", async () => {
    setExtensionStatus("Registering the native messaging host…");
    try {
      const result = await invoke("register_native_host");
      setExtensionStatus(`${result} Restart your browser to connect.`);
      await refreshConnectionStatus();
    } catch (error) {
      setExtensionStatus(String(error), true);
    }
  });

  speedTestButton?.addEventListener("click", async () => {
    speedTestButton.disabled = true;
    speedTestResult.textContent = "Testing download speed…";
    speedTestResult.style.color = "";
    try {
      const sourceAdapter = document.getElementById("sourceAddressSelect")?.value || null;
      const multiNetworkEnabled = document.getElementById("multiNetworkToggle")?.checked || false;
      const result = await invoke("run_internet_speed_test", {
        sourceAdapter,
        multiNetworkEnabled
      });
      speedTestResult.textContent =
        `${result.megabitsPerSecond.toFixed(2)} Mbps · ${(result.bytesDownloaded / 1_000_000).toFixed(1)} MB in ${result.elapsedSeconds.toFixed(1)} s · ${result.networkLabel}`;
    } catch (error) {
      console.error("Internet speed test failed:", error);
      speedTestResult.textContent = `Speed test failed: ${error}`;
      speedTestResult.style.color = "var(--error)";
    } finally {
      speedTestButton.disabled = false;
    }
  });

  refreshConnectionStatus();
  window.setInterval(refreshConnectionStatus, 2000);
}
