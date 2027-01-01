// ─────────────────────────────────────────────
// STARTUP MANAGER
// ─────────────────────────────────────────────
// Coordinates background initialization so the window becomes interactive
// as fast as possible. Instead of one long sequential await chain in app.js,
// startup is split into independent tasks with three priorities:
//
//   CRITICAL (1)  — must finish before the UI is usable. Run sequentially.
//   IMPORTANT (2) — run immediately after critical, in parallel with each other.
//   BACKGROUND (3) — never block the UI (Firebase, update checks, stats…).
//
// Every task is isolated: a failure logs, marks the task as failed, and lets
// the rest of startup continue. Slow/optional online services (Firebase,
// update checks) never delay anything else — they simply resolve later.

export const STARTUP_PRIORITY = {
  CRITICAL: 1,
  IMPORTANT: 2,
  BACKGROUND: 3
};

const tasks = [];

let _statusEl = null;
let _running = false;
let _resolvers = [];

/**
 * Register a startup task.
 * @param {object} opts
 * @param {string} opts.name        unique id, used for logs
 * @param {string} opts.label       human label shown in the status indicator
 * @param {number} opts.priority    STARTUP_PRIORITY value
 * @param {boolean} [opts.silent]   run without showing in the status indicator
 * @param {Function} opts.fn        async (or sync) function to run
 */
export function registerStartupTask({ name, label, priority, silent = false, fn }) {
  tasks.push({ name, label: label || name, priority: priority || STARTUP_PRIORITY.IMPORTANT, silent, fn });
}

/**
 * Bind the status indicator element. Called once by app.js when the DOM is
 * ready. Falls back to console-only status if no element exists.
 */
export function initStartupStatus() {
  _statusEl = document.getElementById("startupStatus");
  // Status bar is currently hidden by design (kept wired in the background
  // for logs, but never shown to the user).
  if (_statusEl) {
    _statusEl.hidden = true;
  }
}

function renderStatus(runningLabel, doneLabels, errorLabels) {
  if (!_statusEl) return;
  const parts = [];
  doneLabels.forEach(l => parts.push(`<span class="startup-done">✓ ${l}</span>`));
  errorLabels.forEach(l => parts.push(`<span class="startup-error">✗ ${l}</span>`));
  if (runningLabel) parts.push(`<span class="startup-running">⟳ ${runningLabel}</span>`);
  const text = _statusEl.querySelector(".startup-status-text");
  if (text) text.innerHTML = parts.join(" &nbsp; ") || "Starting…";
}

function finishStartupUi() {
  if (!_statusEl) return;
  _statusEl.classList.add("startup-done");
  setTimeout(() => { _statusEl.hidden = true; }, 1200);
}

/**
 * Run all registered startup tasks. Critical tasks run first (sequentially),
 * then important + background tasks run in parallel. Resolves when every
 * task has settled (success or failure). Safe to call once.
 */
export async function runStartupTasks() {
  if (_running) return;
  _running = true;

  const critical = tasks.filter(t => t.priority === STARTUP_PRIORITY.CRITICAL);
  const rest = tasks.filter(t => t.priority !== STARTUP_PRIORITY.CRITICAL);

  const results = [];
  const statusState = { done: [], errors: [], running: [] };

  const render = () => {
    renderStatus(
      statusState.running[0] || null,
      statusState.done,
      statusState.errors
    );
  };

  const runOne = async (task) => {
    statusState.running.push(task.label);
    if (!task.silent) render();

    const start = performance.now();
    try {
      await task.fn();
      console.log(`[startup] ✓ ${task.name} (${(performance.now() - start).toFixed(0)}ms)`);
      results.push({ label: task.label, ok: true });
      statusState.done.push(task.label);
    } catch (err) {
      console.error(`[startup] ✗ ${task.name} failed:`, err);
      results.push({ label: task.label, ok: false });
      statusState.errors.push(task.label);
    }
    statusState.running = statusState.running.filter(l => l !== task.label);
    if (!task.silent) render();
  };

  // CRITICAL — sequential, since later critical tasks may depend on earlier ones.
  for (const task of critical) {
    await runOne(task);
  }

  // IMPORTANT + BACKGROUND — fully independent, run in parallel.
  await Promise.all(rest.map(runOne));

  const visible = (label) => tasks.find(t => t.label === label)?.silent !== true;
  renderStatus(
    null,
    results.filter(r => r.ok && visible(r.label)).map(r => r.label),
    results.filter(r => !r.ok && visible(r.label)).map(r => r.label)
  );
  finishStartupUi();

  console.log(`[startup] complete: ${results.filter(r => r.ok).length}/${results.length} tasks succeeded`);
  _resolvers.forEach(r => r());
  _resolvers = [];
}

/**
 * Resolves once startup has fully settled (all tasks done, success or failure).
 * If called after startup finished, resolves immediately.
 */
export function onStartupComplete() {
  if (!_running) return Promise.resolve();
  return new Promise(resolve => _resolvers.push(resolve));
}
