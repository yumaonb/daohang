// toast.js - shared top-right transient feedback.
(function () {
  "use strict";

  const STACK_ID = "app-toast-stack";
  const MOTION_MS = 240;
  const MAX_STACK = 5;
  const DURATION = {
    success: 3500,
    info: 4500,
    error: 6000
  };
  const ICONS = {
    info:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/></svg>',
    success:
      '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm4.6 7.3-5.4 5.4a1 1 0 0 1-1.4 0l-2.4-2.4 1.4-1.4 1.7 1.7 4.7-4.7Z"/></svg>',
    error:
      '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm3.5 12.1-1.4 1.4-2.1-2.1-2.1 2.1-1.4-1.4 2.1-2.1-2.1-2.1 1.4-1.4 2.1 2.1 2.1-2.1 1.4 1.4-2.1 2.1Z"/></svg>'
  };

  const items = [];
  const buttonStates = new WeakMap();
  let stack = null;

  function getStack() {
    if (stack && stack.isConnected) return stack;
    stack = document.getElementById(STACK_ID);
    if (stack) return stack;
    if (!document.body) return null;

    stack = document.createElement("div");
    stack.id = STACK_ID;
    stack.className = "app-toast-stack";
    stack.setAttribute("role", "region");
    stack.setAttribute("aria-label", "页面提示");
    stack.setAttribute("aria-live", "polite");
    stack.setAttribute("aria-relevant", "additions");
    document.body.appendChild(stack);
    return stack;
  }

  function reducedMotion() {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  function start(item) {
    item.startedAt = Date.now();
    item.timer = window.setTimeout(() => dismiss(item), item.remaining);
  }

  function pause(item) {
    if (item.timer === null) return;
    item.remaining -= Date.now() - item.startedAt;
    window.clearTimeout(item.timer);
    item.timer = null;
    item.element.classList.add("is-paused");
  }

  function resume(item) {
    if (item.timer !== null) return;
    item.element.classList.remove("is-paused");
    if (item.remaining <= 0) {
      dismiss(item);
      return;
    }
    start(item);
  }

  function dismiss(item, instant) {
    const index = items.indexOf(item);
    if (index < 0) return;
    items.splice(index, 1);
    if (item.timer !== null) window.clearTimeout(item.timer);
    item.timer = null;

    const element = item.element;
    if (instant || reducedMotion()) {
      element.remove();
      return;
    }

    element.style.height = element.offsetHeight + "px";
    void element.offsetHeight;
    element.style.height = "0px";
    element.classList.add("is-leaving");
    window.setTimeout(() => element.remove(), MOTION_MS + 20);
  }

  function show(message, kind, options) {
    const text = String(message || "").trim();
    if (!text) return;

    const type = kind === "error" ? "error" : kind === "info" ? "info" : "success";
    const settings = options || {};
    const requestedDuration = Number(settings.duration);
    const duration =
      Number.isFinite(requestedDuration) && requestedDuration > 0
        ? requestedDuration
        : DURATION[type];
    const container = getStack();
    if (!container) return;

    const element = document.createElement("div");
    element.className = "app-toast is-" + type;
    element.setAttribute("role", type === "error" ? "alert" : "status");

    const body = document.createElement("div");
    body.className = "app-toast-body";

    const icon = document.createElement("span");
    icon.className = "app-toast-icon";
    icon.innerHTML = ICONS[type];

    const textElement = document.createElement("span");
    textElement.className = "app-toast-text";
    textElement.textContent = text;

    const progress = document.createElement("span");
    progress.className = "app-toast-progress";
    progress.style.animationDuration = duration + "ms";

    body.appendChild(icon);
    body.appendChild(textElement);
    body.appendChild(progress);
    element.appendChild(body);

    const item = {
      element,
      remaining: duration,
      startedAt: 0,
      timer: null
    };

    element.addEventListener("mouseenter", () => pause(item));
    element.addEventListener("mouseleave", () => resume(item));
    element.addEventListener("focusin", () => pause(item));
    element.addEventListener("focusout", (event) => {
      if (!element.contains(event.relatedTarget)) resume(item);
    });

    items.push(item);
    while (items.length > MAX_STACK) dismiss(items[0]);
    container.appendChild(element);
    start(item);
  }

  function busy(button, label) {
    if (!button) return function () {};

    const existing = buttonStates.get(button);
    if (existing) return existing.cleanup;

    const nodes = Array.from(button.childNodes);
    const original = {
      disabled: button.disabled,
      ariaBusy: button.getAttribute("aria-busy"),
      ariaDisabled: button.getAttribute("aria-disabled"),
      minWidth: button.style.minWidth
    };
    const width = button.getBoundingClientRect().width;
    if (width > 0) button.style.minWidth = Math.ceil(width) + "px";

    const spinner = document.createElement("span");
    spinner.className = "app-button-spinner";
    spinner.setAttribute("aria-hidden", "true");

    const text = document.createElement("span");
    text.className = "app-button-busy-label";
    text.textContent = String(label || "处理中");

    button.replaceChildren(spinner, text);
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.setAttribute("aria-disabled", "true");
    button.classList.add("is-busy");

    const state = { cleanup: null };

    function cleanup() {
      if (buttonStates.get(button) !== state) return;
      buttonStates.delete(button);
      button.replaceChildren(...nodes);
      button.disabled = original.disabled;
      button.style.minWidth = original.minWidth;
      button.classList.remove("is-busy");

      if (original.ariaBusy === null) button.removeAttribute("aria-busy");
      else button.setAttribute("aria-busy", original.ariaBusy);
      if (original.ariaDisabled === null) button.removeAttribute("aria-disabled");
      else button.setAttribute("aria-disabled", original.ariaDisabled);
    }

    state.cleanup = cleanup;
    buttonStates.set(button, state);
    return cleanup;
  }

  function idle(button) {
    if (!button) return;
    const state = buttonStates.get(button);
    if (state) state.cleanup();
  }

  window.AppToast = Object.freeze({
    show,
    busy,
    idle
  });
})();
