/**
 * Observes mouse-button edges without taking the click.
 * A capturing overlay would eat the press that should still hit the pet
 * or whatever window is underneath.
 */
let getAsyncKeyState = null;
let getSystemMetrics = null;
let user32 = null;

function userLibrary() {
  return user32 ??= require("koffi").load("user32.dll");
}

function keyState() {
  if (!getAsyncKeyState) {
    getAsyncKeyState = userLibrary().func("int16 __stdcall GetAsyncKeyState(int)");
  }
  return getAsyncKeyState;
}

function isDown(vk) {
  return (keyState()(vk) & 0x8000) !== 0;
}

function watchPresses(onPress) {
  let left = false;
  let right = false;
  try {
    left = isDown(0x01);
    right = isDown(0x02);
  } catch (err) {
    console.warn("pointer watch unavailable", err && err.message);
    return () => {};
  }
  const timer = setInterval(() => {
    let nextLeft = left;
    let nextRight = right;
    try {
      nextLeft = isDown(0x01);
      nextRight = isDown(0x02);
    } catch (_) {
      return;
    }
    if ((nextLeft && !left) || (nextRight && !right)) onPress();
    left = nextLeft;
    right = nextRight;
  }, 30);
  return () => clearInterval(timer);
}

function chordDown(groups, read = isDown) {
  if (!Array.isArray(groups) || !groups.length) throw new Error("unknown hotkey");
  return groups.every((group) => Array.isArray(group) && group.some((vk) => read(vk)));
}

function watchRelease(isHeld, onRelease, onError, options, intervalMs) {
  const startTimer = options.setInterval || setInterval;
  const stopTimer = options.clearInterval || clearInterval;
  let released = 0;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    stopTimer(timer);
  };
  const timer = startTimer(() => {
    if (stopped) return;
    try {
      released = isHeld() ? 0 : released + 1;
    } catch (err) {
      stop();
      onError(err);
      return;
    }
    if (released < 2) return;
    stop();
    onRelease();
  }, intervalMs);
  return stop;
}

function watchKeyRelease(groups, onRelease, onError, options = {}) {
  return watchRelease(() => chordDown(groups, options.read), onRelease, onError, options, 30);
}

function watchPrimaryMouseRelease(onRelease, onError, options = {}) {
  let key = options.key;
  const read = options.read || isDown;
  return watchRelease(() => {
    if (key === undefined) {
      getSystemMetrics ??= userLibrary().func("int __stdcall GetSystemMetrics(int)");
      key = getSystemMetrics(23) ? 0x02 : 0x01; // SM_SWAPBUTTON: physical key for the logical primary button
    }
    return read(key);
  }, onRelease, onError, options, 100);
}

module.exports = { watchPresses, chordDown, watchKeyRelease, watchPrimaryMouseRelease };
