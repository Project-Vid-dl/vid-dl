import { invoke } from "./vendor/core.js";
import { listen } from "./vendor/event.js";

export async function initProtocolLinks(onUrl, waitUntilReady) {
  let ready = false;
  let draining = false;
  let drainRequested = false;

  const drain = async () => {
    if (!ready) {
      drainRequested = true;
      return;
    }
    if (draining) {
      drainRequested = true;
      return;
    }

    draining = true;
    try {
      do {
        drainRequested = false;
        const batch = await invoke("take_pending_protocol_urls");
        if (!batch || !Array.isArray(batch.urls) || !Array.isArray(batch.errors)) {
          throw new Error("The protocol URL queue returned an invalid response");
        }
        for (const error of batch.errors) {
          alert(`Invalid Vid-dl link: ${error}`);
        }
        for (const url of batch.urls) {
          try {
            await onUrl(url);
          } catch (error) {
            console.error("Could not process protocol URL:", error);
            alert(`Could not process link: ${error?.message || String(error)}`);
          }
        }
      } while (drainRequested);
    } catch (error) {
      console.error("Could not read queued protocol URLs:", error);
    } finally {
      draining = false;
      if (drainRequested) void drain();
    }
  };

  await listen("viddl-url-queued", () => {
    void drain();
  });
  await waitUntilReady();
  ready = true;
  await drain();
}
