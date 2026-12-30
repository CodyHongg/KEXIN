// PC mouse look. Clicking the canvas captures the cursor (Pointer Lock); Esc or
// release() frees it. Where locking is refused (host sandbox, Chrome's re-lock
// cooldown after Esc), a held-button drag on the canvas still turns the view.
// Only mouse pointers are handled; touch and pen stay with the game.
const MAX_EVENT_DELTA = 300; // Drops the spikes some browsers emit on lock entry.

export function createMouseLook(element, options = {}) {
  if (!element || typeof element.addEventListener !== "function")
    throw new TypeError(
      "Mouse look requires a DOM element such as the game canvas",
    );
  const doc = element.ownerDocument;
  const hideCursor = options.hideCursor ?? true;
  let savedCursor = null;
  function syncCursor() {
    const hidden =
      hideCursor && enabled && !disposed && (locked || dragPointer !== null);
    if (hidden) {
      if (!savedCursor)
        savedCursor = {
          value: element.style.getPropertyValue("cursor"),
          priority: element.style.getPropertyPriority("cursor"),
        };
      element.style.setProperty("cursor", "none", "important");
    } else if (savedCursor) {
      if (savedCursor.value)
        element.style.setProperty(
          "cursor",
          savedCursor.value,
          savedCursor.priority,
        );
      else element.style.removeProperty("cursor");
      savedCursor = null;
    }
  }
  let sensitivity = finite(options.sensitivity ?? 0.0025, "sensitivity");
  let invertY = Boolean(options.invertY);
  const onLock = options.onLock;
  const onUnlock = options.onUnlock;
  let enabled = options.enabled ?? true;
  let dx = 0,
    dy = 0,
    locked = false,
    dragPointer = null,
    skipNextMove = false,
    releasing = false,
    lockRequested = false,
    disposed = false;

  function finite(value, name) {
    if (!Number.isFinite(value) || value <= 0)
      throw new RangeError(
        `Mouse look ${name} must be a positive finite number`,
      );
    return value;
  }
  function accumulate(x, y) {
    if (skipNextMove) {
      skipNextMove = false;
      return;
    }
    if (Math.abs(x) > MAX_EVENT_DELTA || Math.abs(y) > MAX_EVENT_DELTA) return;
    dx += x;
    dy += y;
  }
  function clear() {
    dx = 0;
    dy = 0;
  }
  function endDrag() {
    if (dragPointer === null) return;
    const id = dragPointer;
    dragPointer = null;
    if (element.hasPointerCapture?.(id)) element.releasePointerCapture(id);
    syncCursor();
  }
  function requestLock() {
    lockRequested = true;
    try {
      // Newer browsers return a promise; older ones report through pointerlockerror.
      const pending = element.requestPointerLock();
      if (pending && typeof pending.then === "function") {
        pending
          .then(() => {
            if (
              (!enabled || disposed || !lockRequested) &&
              doc.pointerLockElement === element
            ) {
              if (locked) releasing = true;
              doc.exitPointerLock?.();
            }
          })
          .catch(() => {});
      }
    } catch {
      // Treated like pointerlockerror: the drag already started keeps working.
    }
  }

  function onPointerDown(event) {
    if (!enabled || event.pointerType !== "mouse" || event.button !== 0) return;
    if (locked) return;
    // Drag immediately so the view also turns if the lock is refused.
    dragPointer = event.pointerId;
    element.setPointerCapture?.(event.pointerId);
    syncCursor();
    requestLock();
  }
  function onPointerMove(event) {
    if (!enabled || event.pointerType !== "mouse") return;
    if (locked) accumulate(event.movementX || 0, event.movementY || 0);
    else if (event.pointerId === dragPointer)
      accumulate(event.movementX || 0, event.movementY || 0);
  }
  function onPointerUp(event) {
    if (event.pointerId === dragPointer) endDrag();
  }
  function onLockChange() {
    const now = doc.pointerLockElement === element;
    if (now && (!enabled || disposed || !lockRequested)) {
      locked = false;
      releasing = false;
      syncCursor();
      doc.exitPointerLock?.();
      return;
    }
    if (now === locked) {
      releasing = false;
      return;
    }
    locked = now;
    if (!locked) lockRequested = false;
    syncCursor();
    clear();
    if (locked) {
      releasing = false;
      endDrag();
      skipNextMove = true;
      onLock?.();
      return;
    }
    const byGame = releasing;
    releasing = false;
    // Esc or a browser/OS interruption: let the game open its pause menu.
    if (!byGame && !disposed) onUnlock?.();
  }
  function onBlur() {
    endDrag();
    clear();
  }
  function onVisibility() {
    if (doc.visibilityState === "hidden") onBlur();
  }

  element.addEventListener("pointerdown", onPointerDown);
  element.addEventListener("pointermove", onPointerMove);
  element.addEventListener("pointerup", onPointerUp);
  element.addEventListener("pointercancel", onPointerUp);
  element.addEventListener("lostpointercapture", onPointerUp);
  doc.addEventListener("pointerlockchange", onLockChange);
  doc.defaultView?.addEventListener("blur", onBlur);
  doc.addEventListener("visibilitychange", onVisibility);

  return {
    /** Returns this frame's look and clears it: pass straight to rig.rotate(yaw, pitch). */
    consume() {
      const yaw = -dx * sensitivity || 0;
      const pitch = (invertY ? dy : -dy) * sensitivity || 0;
      clear();
      return { yaw, pitch };
    },
    /** Free the cursor for menus, dialogs or results without triggering onUnlock. */
    release() {
      lockRequested = false;
      endDrag();
      clear();
      // Restore immediately for menus, even before pointerlockchange arrives.
      const previous = savedCursor;
      if (previous) {
        if (previous.value)
          element.style.setProperty(
            "cursor",
            previous.value,
            previous.priority,
          );
        else element.style.removeProperty("cursor");
        savedCursor = null;
      }
      if (locked || doc.pointerLockElement === element) {
        releasing = true;
        doc.exitPointerLock?.();
      }
    },
    /** Request capture again, e.g. from a Resume button click. Must run inside a user gesture. */
    lock() {
      if (!enabled || disposed) return;
      if (releasing && doc.pointerLockElement !== element) {
        locked = false;
        releasing = false;
      }
      if (!locked || releasing) requestLock();
    },
    get enabled() {
      return enabled;
    },
    /** false releases the cursor and ignores clicks until re-enabled. */
    set enabled(value) {
      enabled = Boolean(value);
      if (!enabled) this.release();
    },
    get locked() {
      return locked;
    },
    get dragging() {
      return dragPointer !== null;
    },
    setSensitivity(value) {
      sensitivity = finite(value, "sensitivity");
    },
    setInvertY(value) {
      invertY = Boolean(value);
    },
    dispose() {
      if (disposed) return;
      enabled = false;
      this.release();
      disposed = true;
      element.removeEventListener("pointerdown", onPointerDown);
      element.removeEventListener("pointermove", onPointerMove);
      element.removeEventListener("pointerup", onPointerUp);
      element.removeEventListener("pointercancel", onPointerUp);
      element.removeEventListener("lostpointercapture", onPointerUp);
      doc.removeEventListener("pointerlockchange", onLockChange);
      doc.defaultView?.removeEventListener("blur", onBlur);
      doc.removeEventListener("visibilitychange", onVisibility);
    },
  };
}
