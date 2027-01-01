// Extra themes (Aurora, Legacy Dark) and the holiday snow.
// Both themes sit on top of the app's dark theme, so settings-sidepanel.js
// keeps handling Dark / Light / System as before.

import { invoke } from "./vendor/core.js";

const STORAGE_KEY = "vidl.skin";
const SKINS = ["aurora", "legacy"];

function readSkin() {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return SKINS.includes(value) ? value : "";
  } catch {
    return "";
  }
}

let skin = readSkin();
let passThrough = false;
let titlebarState = "|false";

// Tells Rust which colour the native Windows title bar should be.
function syncTitlebar() {
  const state = `${skin}|${isLight()}`;
  if (state === titlebarState) return;
  titlebarState = state;
  invoke("set_titlebar_skin", { skin, isDark: !isLight() })
    .catch(err => console.error("Could not set title bar colour:", err));
}

const darkCard = () => document.querySelector('.theme-card[data-theme="dark"]');
const auroraCard = () => document.querySelector('[data-skin-card="aurora"]');
const isLight = () => document.body.classList.contains("light-theme");

function setSkin(next) {
  skin = next;
  try { localStorage.setItem(STORAGE_KEY, next); } catch { /* lasts until restart */ }
  syncSkin();
}

function setActive(card, on) {
  if (card && card.classList.contains("active") !== on) card.classList.toggle("active", on);
}

function syncSkin() {
  if ((document.body.dataset.skin || "") !== skin) {
    if (skin) document.body.dataset.skin = skin;
    else delete document.body.dataset.skin;
  }

  const label = darkCard()?.querySelector(".theme-card-label");
  const text = skin === "legacy" ? "Legacy Dark" : "Dark";
  if (label && label.textContent !== text) label.textContent = text;

  syncTitlebar();

  setActive(auroraCard(), skin === "aurora" && !isLight());
  if (skin && !isLight()) {
    setActive(darkCard(), skin === "legacy");
    document.querySelectorAll('.theme-card[data-theme="light"], .theme-card[data-theme="system"]')
      .forEach(card => setActive(card, false));
  }
}

// Let the app's own handler switch to (and save) its dark theme.
function applyBaseDark() {
  passThrough = true;
  darkCard()?.click();
  passThrough = false;
}

function chooseOverDark(event, next) {
  event.preventDefault();
  event.stopImmediatePropagation();
  applyBaseDark();
  setSkin(next);
}

// Capture phase, so this runs before the app's theme card handlers.
document.addEventListener("click", event => {
  if (passThrough) return;
  const card = event.target.closest?.(".theme-card");
  if (!card) return;

  if (card.dataset.skinCard) {
    chooseOverDark(event, card.dataset.skinCard);
  } else if (card.dataset.theme === "dark" && (event.ctrlKey || event.metaKey)) {
    chooseOverDark(event, "legacy");
  } else {
    setSkin("");
    setTimeout(() => {
      document.querySelectorAll(".theme-card").forEach(el => setActive(el, el === card));
    });
  }
}, true);

// On macOS, Ctrl+click arrives as a context menu event instead of a click.
document.addEventListener("contextmenu", event => {
  if (event.ctrlKey && event.target.closest?.('.theme-card[data-theme="dark"]')) {
    chooseOverDark(event, "legacy");
  }
}, true);

// ─────────────────────────────────────────────
// SNOW: signature dark theme only, 20–31 December
// ─────────────────────────────────────────────

const REACH = 110; // px around the pointer that pushes flakes away
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const pointer = { x: -999, y: -999 };

let canvas = null;
let ctx = null;
let flakes = [];
let frame = 0;
let lastTime = 0;

function snowWanted() {
  const now = new Date();
  return now.getMonth() === 11 && now.getDate() >= 20
    && !skin && !isLight() && !reducedMotion.matches;
}

function makeFlake(y = Math.random() * innerHeight) {
  const depth = Math.random(); // 0 = far, 1 = near
  return {
    x: Math.random() * innerWidth,
    y,
    r: 1 + depth * depth * 3,
    speed: 12 + depth * 26, // px per second
    alpha: 0.18 + depth * 0.28,
    phase: Math.random() * Math.PI * 2,
    vx: 0,
    vy: 0
  };
}

function resize() {
  if (!canvas) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = innerWidth * ratio;
  canvas.height = innerHeight * ratio;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  // Set here because changing the canvas size resets them.
  ctx.fillStyle = ctx.strokeStyle = "#dbe9ff";
  const count = Math.min(70, Math.round(innerWidth * innerHeight / 18000));
  flakes = Array.from({ length: count }, () => makeFlake());
}

function drawFlake(f) {
  ctx.globalAlpha = f.alpha;
  ctx.beginPath();
  if (f.r < 2.3) {
    ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  // Larger flakes get six arms and turn slowly.
  for (let i = 0; i < 3; i++) {
    const angle = f.phase * 0.3 + i * Math.PI / 3;
    const dx = Math.cos(angle) * f.r * 1.4;
    const dy = Math.sin(angle) * f.r * 1.4;
    ctx.moveTo(f.x - dx, f.y - dy);
    ctx.lineTo(f.x + dx, f.y + dy);
  }
  ctx.stroke();
}

function tick(time) {
  const dt = Math.min((time - lastTime) / 1000, 0.05);
  lastTime = time;
  ctx.clearRect(0, 0, innerWidth, innerHeight);

  for (const f of flakes) {
    const dx = f.x - pointer.x;
    const dy = f.y - pointer.y;
    const distance = Math.hypot(dx, dy);
    if (distance > 0 && distance < REACH) {
      const push = (1 - distance / REACH) * 260 * dt;
      f.vx += dx / distance * push;
      f.vy += dy / distance * push;
    }
    const drag = Math.pow(0.2, dt);
    f.vx *= drag;
    f.vy *= drag;
    f.phase += dt;
    f.x += (Math.sin(f.phase) * 8 + f.vx) * dt;
    f.y += (f.speed + f.vy) * dt;

    if (f.y > innerHeight + 6) Object.assign(f, makeFlake(-6));
    if (f.x < -6) f.x = innerWidth + 6;
    if (f.x > innerWidth + 6) f.x = -6;
    drawFlake(f);
  }
  frame = requestAnimationFrame(tick);
}

function startSnow() {
  canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  // Clicks pass through; stays below the settings overlay and dialogs.
  canvas.style.cssText = "position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:90";
  document.body.appendChild(canvas);
  ctx = canvas.getContext("2d");
  resize();
  lastTime = performance.now();
  frame = requestAnimationFrame(tick);
}

function stopSnow() {
  cancelAnimationFrame(frame);
  canvas?.remove();
  canvas = ctx = null;
}

function syncSnow() {
  const wanted = snowWanted();
  if (wanted && !canvas) startSnow();
  else if (!wanted && canvas) stopSnow();
}

window.addEventListener("resize", resize);
window.addEventListener("pointermove", e => { pointer.x = e.clientX; pointer.y = e.clientY; }, { passive: true });
document.documentElement.addEventListener("pointerleave", () => { pointer.x = pointer.y = -999; });
reducedMotion.addEventListener("change", syncSnow);
setInterval(syncSnow, 60_000); // picks up the 20 Dec start and 1 Jan end

// ─────────────────────────────────────────────
// START
// ─────────────────────────────────────────────

function refresh() {
  syncSkin();
  syncSnow();
}

new MutationObserver(refresh).observe(document.body, { attributes: true, attributeFilter: ["class", "data-skin"] });
document.querySelectorAll(".theme-card").forEach(card => {
  new MutationObserver(syncSkin).observe(card, { attributes: true, attributeFilter: ["class"] });
});
refresh();
