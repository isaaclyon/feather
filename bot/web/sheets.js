/** Should letting go here close the sheet? `dy` is how far it was pulled, `speed` is in px per ms. */
export const dismisses = (dy, speed) => dy > 110 || (dy > 24 && speed > 0.5);

/**
 * Bottom sheets: one at a time. Everything behind an open sheet is inert, and
 * it closes with Escape, a tap outside, a close button, or a downward swipe.
 */
export function createSheets(app, backdrops) {
  let current = null;
  let opener = null;

  function open(backdrop) {
    if (current && current !== backdrop) current.classList.add("hidden");
    else if (!current) opener = document.activeElement;
    current = backdrop;
    backdrop.classList.remove("hidden");
    app.inert = true;
    const sheet = backdrop.querySelector(".sheet");
    sheet.scrollTop = 0;
    // Start at the title, so screen readers announce the sheet
    const heading = sheet.querySelector("h2");
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }

  function close() {
    if (!current) return;
    current.classList.add("hidden");
    current = null;
    app.inert = false;
    if (opener?.isConnected) opener.focus({ preventScroll: true });
    opener = null;
  }

  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && current) close();
  });

  for (const backdrop of backdrops) {
    const sheet = backdrop.querySelector(".sheet");
    let drag = null;
    const settle = () => {
      sheet.style.transition = "transform .18s ease-out";
      sheet.style.transform = "";
      const clear = () => { sheet.style.transition = ""; };
      sheet.addEventListener("transitionend", clear, { once: true });
    };
    const cancelDrag = () => {
      if (!drag) return;
      const wasActive = drag.active;
      drag = null;
      if (wasActive) settle();
    };
    window.addEventListener("blur", cancelDrag);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) cancelDrag();
    });
    backdrop.addEventListener("click", e => {
      if (e.target === backdrop || e.target.closest("[data-close-modal]")) close();
    });
    sheet.addEventListener("touchstart", e => {
      drag = null;
      if (e.touches.length > 1 || sheet.scrollTop > 0) return;
      // Leave lists that can still scroll up, and text being edited, alone
      for (let el = e.target; el && el !== sheet; el = el.parentElement) {
        if (el.scrollTop > 0 || el === document.activeElement && el.matches("input, textarea")) return;
      }
      const { clientX: x, clientY: y } = e.touches[0];
      drag = { x, y, dy: 0, active: false, at: e.timeStamp, last: y, speed: 0 };
    }, { passive: true });
    sheet.addEventListener("touchmove", e => {
      if (!drag) return;
      const { clientX, clientY } = e.touches[0];
      drag.dy = clientY - drag.y;
      if (!drag.active) {
        if (Math.abs(clientX - drag.x) > Math.abs(drag.dy) || drag.dy < 0) return void (drag = null);
        if (drag.dy < 6) return;
        drag.active = true;
        sheet.style.transition = "none";
      }
      if (e.cancelable) e.preventDefault();
      drag.speed = (clientY - drag.last) / Math.max(1, e.timeStamp - drag.at);
      drag.last = clientY;
      drag.at = e.timeStamp;
      sheet.style.transform = `translateY(${Math.max(0, drag.dy)}px)`;
    }, { passive: false });
    const end = e => {
      const done = drag;
      drag = null;
      if (!done?.active) return;
      if (e.type === "touchend" && dismisses(done.dy, done.speed)) {
        sheet.style.transform = sheet.style.transition = "";
        close();
      } else settle();
    };
    sheet.addEventListener("touchend", end);
    sheet.addEventListener("touchcancel", end);
  }

  return { open, close };
}
