const ROLL_DURATION = 220;
const ROLL_STAGGER = 100;
const MIN_ROLL_INTERVAL = 300;
const NUMBER_PATTERN = /[+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)/g;

const buttonAnimations = new WeakMap();
const pressedButtons = new Set();
const pointerButtons = new Map();
const keyButtons = new Map();
const rollingValues = new WeakMap();

function prefersReducedMotion() {
  return typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function readScale(element) {
  const scale = getComputedStyle(element).scale;
  return scale === "none" ? "1" : scale;
}

function startButtonPress(button) {
  if (
    !button ||
    button.disabled ||
    button.getAttribute("aria-disabled") === "true" ||
    prefersReducedMotion() ||
    typeof button.animate !== "function" ||
    pressedButtons.has(button)
  ) return false;

  const previous = buttonAnimations.get(button);
  const startScale = previous ? readScale(button) : "1";
  const isHomeButton = button.matches(".logo");
  previous?.cancel();
  const animation = button.animate(
    [{ scale: startScale }, { scale: isHomeButton ? "0.985" : "0.95" }],
    {
      duration: isHomeButton ? 110 : 85,
      easing: isHomeButton ? "ease-out" : "cubic-bezier(.3, 0, .2, 1)",
      fill: "forwards"
    }
  );
  buttonAnimations.set(button, animation);
  pressedButtons.add(button);
  return true;
}

function finishButtonPress(button) {
  if (!button) return;
  pressedButtons.delete(button);

  const previous = buttonAnimations.get(button);
  if (!previous) return;
  const currentScale = readScale(button);
  previous.cancel();

  if (prefersReducedMotion() || !button.isConnected) {
    buttonAnimations.delete(button);
    return;
  }

  const animation = button.animate(
    [{ scale: currentScale }, { scale: "1" }],
    {
      duration: button.matches(".logo") ? 190 : 210,
      easing: button.matches(".logo")
        ? "cubic-bezier(.22, 1, .36, 1)"
        : "cubic-bezier(.22, 1.35, .36, 1)"
    }
  );
  buttonAnimations.set(button, animation);
  animation.onfinish = () => {
    if (buttonAnimations.get(button) !== animation) return;
    animation.cancel();
    buttonAnimations.delete(button);
  };
}

function stillPressed(button) {
  return [...pointerButtons.values(), ...keyButtons.values()].includes(button);
}

function releaseIfUnpressed(button) {
  if (!stillPressed(button)) finishButtonPress(button);
}

function releaseAllButtons() {
  pointerButtons.clear();
  keyButtons.clear();
  [...pressedButtons].forEach(finishButtonPress);
}

export function initButtonPressMotion() {
  document.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.isPrimary === false) return;
    const button = event.target.closest?.("button");
    if (startButtonPress(button)) pointerButtons.set(event.pointerId, button);
  }, true);

  const releasePointer = (event) => {
    const button = pointerButtons.get(event.pointerId);
    if (!button) return;
    pointerButtons.delete(event.pointerId);
    releaseIfUnpressed(button);
  };
  window.addEventListener("pointerup", releasePointer, true);
  window.addEventListener("pointercancel", releasePointer, true);

  document.addEventListener("keydown", (event) => {
    if (event.repeat || (event.key !== "Enter" && event.key !== " ")) return;
    const button = event.target.closest?.("button");
    if (startButtonPress(button)) keyButtons.set(event.code, button);
  }, true);

  document.addEventListener("keyup", (event) => {
    const button = keyButtons.get(event.code);
    if (!button) return;
    keyButtons.delete(event.code);
    releaseIfUnpressed(button);
  }, true);

  window.addEventListener("blur", releaseAllButtons);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) releaseAllButtons();
  });
}

function splitNumberParts(value) {
  const parts = [];
  let cursor = 0;
  NUMBER_PATTERN.lastIndex = 0;
  let match;
  while ((match = NUMBER_PATTERN.exec(value)) !== null) {
    if (match.index > cursor) {
      parts.push({ type: "text", value: value.slice(cursor, match.index) });
    }
    parts.push({ type: "number", value: match[0] });
    cursor = match.index + match[0].length;
  }
  if (cursor < value.length) {
    parts.push({ type: "text", value: value.slice(cursor) });
  }
  return parts;
}

function hasChangedDigits(previousValue, nextValue) {
  const previousDigits = previousValue.match(/\d/g) || [];
  const nextDigits = nextValue.match(/\d/g) || [];
  return nextDigits.some((digit, index) =>
    previousDigits[previousDigits.length - nextDigits.length + index] !== digit
  );
}

function appendRollingNumber(container, previousValue, nextValue, duration) {
  const previousDigits = previousValue.match(/\d/g) || [];
  const nextDigits = nextValue.match(/\d/g) || [];
  let digitIndex = 0;

  for (const character of nextValue) {
    if (!/\d/.test(character)) {
      container.appendChild(document.createTextNode(character));
      continue;
    }

    const previousIndex = previousDigits.length - nextDigits.length + digitIndex;
    const previousDigit = previousIndex >= 0 ? previousDigits[previousIndex] : "";
    if (previousDigit === character) {
      container.appendChild(document.createTextNode(character));
    } else {
      const digit = document.createElement("span");
      digit.className = "rolling-digit";
      const stack = document.createElement("span");
      stack.className = "rolling-digit__stack";
      stack.style.animationDelay =
        `${(nextDigits.length - digitIndex - 1) * ROLL_STAGGER}ms`;

      const oldValue = document.createElement("span");
      oldValue.textContent = previousDigit;
      const newValue = document.createElement("span");
      newValue.textContent = character;
      stack.append(oldValue, newValue);
      digit.appendChild(stack);
      container.appendChild(digit);
      duration.maxStagger = Math.max(
        duration.maxStagger,
        (nextDigits.length - digitIndex - 1) * ROLL_STAGGER
      );
    }
    digitIndex++;
  }
}

export function setRollingText(element, value) {
  if (!element) return;
  const nextValue = String(value);
  const now = performance.now();
  const previousState = rollingValues.get(element) || {
    value: element.textContent || "",
    updatedAt: now - MIN_ROLL_INTERVAL,
    animatingUntil: 0
  };
  if (previousState?.value === nextValue) return;

  const oldParts = previousState ? splitNumberParts(previousState.value) : [];
  const newParts = splitNumberParts(nextValue);
  const canRoll =
    previousState &&
    oldParts.length === newParts.length &&
    oldParts.every((part, index) => part.type === newParts[index].type) &&
    oldParts.some((part, index) =>
      part.type === "number" && hasChangedDigits(part.value, newParts[index].value)
    ) &&
    now - previousState.updatedAt >= MIN_ROLL_INTERVAL &&
    now >= previousState.animatingUntil &&
    !prefersReducedMotion();

  const visual = document.createElement("span");
  visual.className = "rolling-visual";
  visual.setAttribute("aria-hidden", "true");
  const duration = { maxStagger: 0 };

  if (canRoll) {
    newParts.forEach((part, index) => {
      if (part.type === "text") {
        visual.appendChild(document.createTextNode(part.value));
      } else {
        const token = document.createElement("span");
        token.className = "rolling-number";
        appendRollingNumber(token, oldParts[index].value, part.value, duration);
        visual.appendChild(token);
      }
    });
  } else {
    visual.textContent = nextValue;
  }

  const accessible = document.createElement("span");
  accessible.className = "dlfx-live";
  accessible.textContent = nextValue;
  element.replaceChildren(visual, accessible);

  rollingValues.set(element, {
    value: nextValue,
    updatedAt: now,
    animatingUntil: canRoll ? now + duration.maxStagger + ROLL_DURATION : 0
  });
}
