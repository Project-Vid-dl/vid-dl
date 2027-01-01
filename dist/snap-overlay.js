// WIN11 SNAP LAYOUT — bridge for the Rust overlay child window
//
// snap_overlay.rs plants a small child window over #max-btn so Windows 11
// shows the Snap Layouts flyout on hover (WebView2 owns hit-testing in the
// client area, so the host window can't do it itself). The overlay owns
// the mouse while it is up, which means the DOM button never sees hover —
// it reports its state through the "snap-overlay://hover" event instead.
//
// This module pushes the button's rect to Rust whenever it can move or
// become irrelevant: first paint, layout shifts, window resize (incl.
// maximize/snap), sidebar collapse (titlebar width), native/traffic mode
// switches (body.native-window), DPI changes — and occlusion: while a
// layer covers the titlebar (advanced settings, dialogs), the button is
// invisible, so the overlay must be hidden or the flyout would pop up for
// a button nobody can see. Pushes are signature-deduped: invoke only when
// something actually changed. A stale rect only degrades to "no flyout"
// until the next sync, never to a broken window.

import { invoke } from "./vendor/core.js";
import { listen } from "./vendor/event.js";

let syncFrame = 0;
let lastSig = null;

function buttonRect(btn) {
  if (!btn) return null;
  const r = btn.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  // Topmost element at the button's center: if that isn't the button (or
  // its child), a layer sits above the titlebar and hides it.
  const top = document.elementFromPoint(
    r.left + r.width / 2,
    r.top + r.height / 2
  );
  if (top !== btn && !btn.contains(top)) return null;
  return r;
}

function pushRect() {
  syncFrame = 0;
  const nativeMode = document.body.classList.contains("native-window");
  const r = nativeMode ? null : buttonRect(document.getElementById("max-btn"));
  const sig = r
    ? `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)},${Math.round(r.height)}`
    : "hidden";
  if (sig === lastSig) return;
  lastSig = sig;
  invoke("set_snap_hit_rect", {
    x: r ? Math.round(r.left) : 0,
    y: r ? Math.round(r.top) : 0,
    w: r ? Math.round(r.width) : 0,
    h: r ? Math.round(r.height) : 0,
  }).catch(() => {
    lastSig = null; // failed push: retry on the next sync
  });
}

export function syncSnapOverlay() {
  if (syncFrame) return;
  syncFrame = requestAnimationFrame(pushRect);
}

export function initSnapOverlay() {
  listen("snap-overlay://hover", (e) => {
    document
      .getElementById("max-btn")
      ?.classList.toggle("snap-hover", !!e.payload);
  });

  if (window.ResizeObserver) {
    const btn = document.getElementById("max-btn");
    const titlebar = document.querySelector(".titlebar");
    // Button: size changes. Titlebar: width changes with its `left` offset,
    // which moves the controls even when the button itself doesn't resize.
    if (btn) new ResizeObserver(syncSnapOverlay).observe(btn);
    if (titlebar) new ResizeObserver(syncSnapOverlay).observe(titlebar);
  }

  // Controls mode toggles body.native-window from settings code anywhere
  // in the app (settings panel or advanced tab) — one observer covers all.
  new MutationObserver(syncSnapOverlay).observe(document.body, {
    attributes: true,
    attributeFilter: ["class"],
  });

  // Viewport changes: window resize, maximize, snap-layout moves.
  window.addEventListener("resize", syncSnapOverlay);

  // Moving to a monitor with a different DPI changes the physical scale
  // behind the same CSS-pixel rect; re-arm the listener after every flip.
  const watchDpr = () => {
    matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener(
      "change",
      () => {
        syncSnapOverlay();
        watchDpr();
      },
      { once: true }
    );
  };
  watchDpr();

  // Cover/uncover (settings, dialogs) fires no other event — poll cheaply;
  // the signature dedupe means this costs one elementFromPoint per tick
  // and no IPC unless the answer changed.
  setInterval(syncSnapOverlay, 350);

  syncSnapOverlay();
  // Late first-paint shifts (fonts, sidebar restore) settle after this.
  setTimeout(syncSnapOverlay, 600);
}
