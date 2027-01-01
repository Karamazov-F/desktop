"use strict";

// One instance per execution of a wait, including each pass through a repeat.
// DISPLAYED may arm it early. Only the wait itself runs the clock and advances
// playback. A pause revokes the listener, but keeps an already claimed gesture.
function createInteractionRound(step, signal, { timers, now }) {
  let answer, released = false, finish, timer, deadline;
  function accepts(kind) {
    return !signal.aborted && !answer && step.accept.includes(kind) && (deadline == null || now() < deadline);
  }
  function claim(kind) {
    if (!accepts(kind)) return false;
    answer = kind;
    timers.clearTimeout(timer);
    if (kind !== "grab") finish?.(kind);
    return true;
  }
  function release() {
    released = true;
    finish?.("grab");
  }
  function wait(seconds, context) {
    signal = context.signal;
    if (signal.aborted) return Promise.resolve(false);
    deadline = now() + seconds * 1000;
    return new Promise(resolve => {
      const cancel = () => finish(false);
      finish = result => {
        timers.clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        finish = null;
        if (result) context.applied(result);
        resolve(result);
      };
      signal.addEventListener("abort", cancel, { once: true });
      if (!answer) timer = timers.setTimeout(() => {
        answer = "timeout";
        finish(answer);
      }, seconds * 1000);
      else if (answer !== "grab" || released) finish(answer);
    });
  }
  return { step, accepts, claim, release, wait, deadline: () => deadline ?? now() + step.seconds * 1000 };
}

module.exports = { createInteractionRound };
