// ─────────────────────────────────────────────
// DOWNLOAD BUTTON FEEDBACK
//
// A tiny state machine that lives on #downloadBtn:
//
//   idle ──click──▶ pending ──queue accepted──▶ success ──hold──▶ idle
//                      └──────queue failed────▶ error   ──hold──▶ idle
//
// • It is driven by the real queue operation (see app.js / download-queue.js),
//   not by the click itself.
// • `begin()` returns null while a previous click is still being queued, which
//   is what blocks accidental double-queues. Once the button has settled
//   (success / error) it accepts clicks again, so several qualities of the
//   same fetch can be queued back to back.
// • Pure DOM + CSS (see the "Download button feedback" block in style.css).
//   No timers run while the button is idle.
// ─────────────────────────────────────────────

const MIN_PENDING_MS = 260;    // keeps the "Adding…" beat brief
const SUCCESS_HOLD_MS = 1100;  // a short confirmation is enough
const ERROR_HOLD_MS = 2600;    // failures stay a little longer so they get read
const SAFETY_MS = 8000;        // never leave the button locked if a signal is lost

const LABELS = {
  pending: "Adding to queue",
  success: "Added to queue",
  error: "Couldn\u2019t add to queue",
  idle: "",
};

const controllers = new WeakMap();
const reducedMotion = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function el(tag, className, html) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (html != null) node.innerHTML = html;
  return node;
}

const ICON_CHECK =
  '<svg class="dlfx-ico" viewBox="0 0 24 24" aria-hidden="true">' +
  '<circle class="dlfx-ico-ring" cx="12" cy="12" r="9.5" pathLength="1"/>' +
  '<path d="M7.8 12.4l3 3 5.6-6.2" pathLength="1"/></svg>';

const ICON_ERROR =
  '<svg class="dlfx-ico" viewBox="0 0 24 24" aria-hidden="true">' +
  '<circle class="dlfx-ico-ring" cx="12" cy="12" r="9.5" pathLength="1"/>' +
  '<path d="M9 9l6 6M15 9l-6 6" pathLength="1"/></svg>';

/**
 * Wraps an existing #downloadBtn with the feedback layers and returns its
 * controller. Safe to call repeatedly for the same element (page swaps call
 * bindPageEvents again): the same controller is returned and nothing is
 * duplicated. A brand-new element (new page) gets a fresh controller.
 */
export function mountDownloadFx(btn) {
  if (!btn) return null;
  const existing = controllers.get(btn);
  if (existing) return existing;

  // ── Build the layers once ────────────────────────────────────────────
  const stage = el("span", "dlfx-stage");

  // The original label (icon + "Download") becomes the idle face untouched.
  const idleFace = el("span", "dlfx-face dlfx-face--idle");
  while (btn.firstChild) idleFace.appendChild(btn.firstChild);

  const faces = {
    idle: idleFace,
    pending: el("span", "dlfx-face dlfx-face--pending",
      '<span class="dlfx-spinner" aria-hidden="true"></span><span>Adding\u2026</span>'),
    success: el("span", "dlfx-face dlfx-face--success",
      ICON_CHECK + "<span>Added to queue</span>"),
    error: el("span", "dlfx-face dlfx-face--error",
      ICON_ERROR + "<span>Couldn\u2019t add</span>"),
  };
  Object.values(faces).forEach((f) => stage.appendChild(f));

  const glow = el("span", "dlfx-glow");
  glow.setAttribute("aria-hidden", "true");
  const live = el("span", "dlfx-live");
  live.setAttribute("role", "status");
  live.setAttribute("aria-live", "polite");

  btn.classList.add("dl-fx");
  btn.append(glow, stage, live);

  // ── State ────────────────────────────────────────────────────────────
  let state = "idle";
  let busy = false;          // true from click until the queue reports back
  let seq = 0;
  let current = null;        // the in-flight operation
  let holdTimer = 0;
  let safetyTimer = 0;
  let settleTimer = 0;

  function setState(next) {
    state = next;
    btn.dataset.fx = next;
    for (const [name, face] of Object.entries(faces)) {
      face.setAttribute("aria-hidden", name === next ? "false" : "true");
    }
    live.textContent = LABELS[next] || "";
    if (next === "success" || next === "error") replay(faces[next]);
  }

  // Restart the face's CSS animations (check / cross drawing).
  function replay(face) {
    face.classList.remove("is-play");
    void face.offsetWidth;
    face.classList.add("is-play");
  }

  function pulseGlow() {
    if (reducedMotion()) return;
    // Only keep a restrained single pulse; success should not dominate the UI.
    glow.removeAttribute("data-on");
    void glow.offsetWidth;
    glow.setAttribute("data-on", "");
  }

  // Ripple that grows from the click point (centre for keyboard / Enter).
  function ripple(evt) {
    if (reducedMotion()) return;
    const r = btn.getBoundingClientRect();
    let x = r.width / 2;
    let y = r.height / 2;
    if (evt && evt.detail !== 0 && Number.isFinite(evt.clientX)) {
      x = evt.clientX - r.left;
      y = evt.clientY - r.top;
    }
    const diameter =
      Math.hypot(Math.max(x, r.width - x), Math.max(y, r.height - y)) * 2;
    const rip = el("span", "dlfx-ripple");
    rip.setAttribute("aria-hidden", "true");
    rip.style.left = x + "px";
    rip.style.top = y + "px";
    rip.style.width = rip.style.height = diameter + "px";
    const active = btn.querySelectorAll(".dlfx-ripple");
    if (active.length > 2) active[0].remove();   // cap rapid-fire clicks
    btn.appendChild(rip);
    const drop = () => rip.remove();
    rip.addEventListener("animationend", drop, { once: true });
    setTimeout(drop, 900);
  }

  function clearTimers() {
    clearTimeout(holdTimer);
    clearTimeout(safetyTimer);
    clearTimeout(settleTimer);
  }

  function hold(ms) {
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      if (!busy) setState("idle");
    }, ms);
  }

  function unlock() {
    busy = false;
    btn.removeAttribute("aria-busy");
  }

  // Resolve the in-flight operation with an outcome. First call wins.
  function settle(op, outcome) {
    if (op !== current || op.settled) return;
    op.settled = true;
    clearTimeout(safetyTimer);

    // Keep the "Adding…" face on screen for a minimum beat so the transition
    // reads as intentional even when the queue answers instantly. When the
    // button is already showing "Added to queue" (a repeat click) there is no
    // pending face to protect, so it settles straight away.
    const elapsed = performance.now() - op.t0;
    const wait =
      reducedMotion() || op.fromSuccess ? 0 : Math.max(0, MIN_PENDING_MS - elapsed);

    settleTimer = setTimeout(() => {
      if (op !== current) return;
      unlock();
      if (outcome === "success") {
        if (state === "success") replay(faces.success);
        else setState("success");
        pulseGlow();
        hold(SUCCESS_HOLD_MS);
      } else {
        setState("error");
        hold(ERROR_HOLD_MS);
      }
    }, wait);
  }

  // Leave quietly (no success / error claim). Used by the safety net.
  function release(op) {
    if (op !== current || op.settled) return;
    op.settled = true;
    clearTimers();
    unlock();
    setState("idle");
  }

  function reset() {
    seq++;
    current = null;
    clearTimers();
    unlock();
    btn.querySelectorAll(".dlfx-ripple").forEach((r) => r.remove());
    if (state !== "idle") setState("idle");
  }

  // ── Public API ───────────────────────────────────────────────────────
  function begin(evt) {
    if (busy) return null;               // duplicate-click guard
    busy = true;
    clearTimeout(holdTimer);
    clearTimeout(settleTimer);
    btn.setAttribute("aria-busy", "true");

    const op = { seq: ++seq, t0: performance.now(), settled: false, fromSuccess: state === "success" };
    current = op;

    ripple(evt);
    // From "Added to queue" we stay on that face (no flicker through pending);
    // from anywhere else we show the brief "Adding…" face.
    if (state !== "success") setState("pending");

    safetyTimer = setTimeout(() => release(op), SAFETY_MS);

    return {
      succeed: () => settle(op, "success"),
      fail: () => settle(op, "error"),
      release: () => release(op),
    };
  }

  // The button is hidden again whenever a new fetch starts (fetch-formats.js
  // removes `.visible`). Drop any leftover state so it never reappears
  // showing a stale "Added to queue".
  new MutationObserver(() => {
    if (!btn.classList.contains("visible") && (state !== "idle" || busy)) reset();
  }).observe(btn, { attributes: true, attributeFilter: ["class"] });

  setState("idle");

  const controller = {
    begin,
    reset,
    isBusy: () => busy,
    get state() { return state; },
  };
  controllers.set(btn, controller);
  return controller;
}
