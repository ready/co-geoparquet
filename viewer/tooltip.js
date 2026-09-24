/**
 * Tooltips for the HUD, from `data-tip` attributes.
 *
 * The HUD used to carry its explanations as paragraphs of prose sitting permanently under
 * the controls they described. They are the same sentences, but a reader who already knows
 * what `budget` does should not have to scroll past the definition every time, so they moved
 * behind the label instead.
 *
 * Built on the Popover API (`popover="hint"`), which gives the three things a hand-rolled
 * tooltip has to reimplement badly: promotion to the top layer, so a tip never clips against
 * a panel's `overflow`; light dismiss; and Escape to close, which is WCAG 1.4.13's
 * "dismissible" clause for free. `hint` rather than `auto` so opening one closes the previous
 * one without closing anything else on the page.
 *
 * Positioned from `getBoundingClientRect()` rather than with CSS anchor positioning, which is
 * still Chrome-only for this purpose and would need the polyfill; the HUD's triggers are all
 * small and inside a fixed panel, so the arithmetic is four lines and works everywhere the
 * Popover API does. Where even that is missing (pre-2023 browsers), `show`/`hide` fall back to
 * toggling a class and the tip renders as an ordinary absolutely-positioned element.
 *
 * Accessibility: each trigger gets `aria-describedby`, and a trigger that is not already
 * focusable gets `tabindex="0"` so a keyboard reaches the explanation too. The tip itself is
 * hoverable -- the pointer can move onto it without it closing -- which is 1.4.13's other
 * clause, for anyone reading at magnification.
 */
const SUPPORTS_POPOVER = "popover" in HTMLElement.prototype;

/** Distance between the trigger and the tip, in px. */
const GAP = 8;

/** Trigger elements that already take keyboard focus on their own. */
const FOCUSABLE = new Set(["BUTTON", "A", "INPUT", "SELECT", "TEXTAREA", "SUMMARY"]);

let tip = null;
let openFor = null;
/** Set while the pointer is over the tip itself, so leaving the TRIGGER does not close it. */
let overTip = false;
let closeTimer = 0;

function ensureTip() {
  if (tip) return tip;
  tip = document.createElement("div");
  tip.id = "tip";
  tip.className = "tip";
  if (SUPPORTS_POPOVER) tip.popover = "hint";
  else tip.hidden = true;
  // `role="tooltip"` is implicit for `popover="hint"`; it is set only on the fallback path,
  // where there is no popover semantics to inherit from.
  if (!SUPPORTS_POPOVER) tip.setAttribute("role", "tooltip");
  tip.addEventListener("pointerenter", () => {
    overTip = true;
    clearTimeout(closeTimer);
  });
  tip.addEventListener("pointerleave", () => {
    overTip = false;
    scheduleHide();
  });
  document.body.appendChild(tip);
  return tip;
}

function show(trigger) {
  const text = trigger.dataset.tip;
  if (!text) return;
  clearTimeout(closeTimer);
  const el = ensureTip();
  el.textContent = text;

  if (SUPPORTS_POPOVER) {
    // Re-showing an already-open popover throws, so close first when moving between triggers.
    if (openFor && openFor !== trigger) el.hidePopover();
    if (!el.matches(":popover-open")) el.showPopover();
  } else {
    el.hidden = false;
  }
  openFor = trigger;

  // Measure after the content is in, so the tip's own height is known. Placed above the
  // trigger by default and flipped below when there is no room -- the HUD sits at the top of
  // the viewport, so the flip is the common case there rather than the exception.
  const t = trigger.getBoundingClientRect();
  const box = el.getBoundingClientRect();
  const above = t.top - box.height - GAP;
  const top = above >= 4 ? above : t.bottom + GAP;
  const left = Math.min(
    Math.max(4, t.left + t.width / 2 - box.width / 2),
    window.innerWidth - box.width - 4,
  );
  el.style.top = `${Math.round(top)}px`;
  el.style.left = `${Math.round(left)}px`;
}

function hide() {
  if (!tip || !openFor) return;
  if (SUPPORTS_POPOVER) {
    if (tip.matches(":popover-open")) tip.hidePopover();
  } else {
    tip.hidden = true;
  }
  openFor = null;
}

/** Deferred so that moving the pointer from a trigger onto the tip does not close it. */
function scheduleHide() {
  clearTimeout(closeTimer);
  closeTimer = setTimeout(() => {
    if (!overTip) hide();
  }, 120);
}

/**
 * Wire every `[data-tip]` under `root`. Idempotent, so it is safe to call again after the
 * HUD rebuilds part of itself (`renderDatasetButtons`, the attribute-column picker).
 */
export function initTooltips(root = document) {
  ensureTip();
  for (const trigger of root.querySelectorAll("[data-tip]")) {
    if (trigger.dataset.tipBound) continue;
    trigger.dataset.tipBound = "1";
    trigger.setAttribute("aria-describedby", "tip");
    if (!FOCUSABLE.has(trigger.tagName) && !trigger.hasAttribute("tabindex")) {
      trigger.tabIndex = 0;
    }
    trigger.addEventListener("pointerenter", () => show(trigger));
    trigger.addEventListener("pointerleave", scheduleHide);
    trigger.addEventListener("focus", () => show(trigger));
    trigger.addEventListener("blur", hide);
  }
}

// Escape closes the tip on the fallback path too; the Popover API already binds it natively.
if (!SUPPORTS_POPOVER) {
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hide();
  });
}
