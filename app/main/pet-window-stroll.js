"use strict";

// An idle opportunity borrows a single binding. Never follow focus to another
// window, or let a stopped walk finish the next owner's visit.
async function strollWindow({ perch, signal, random, ready, position, moveTo, wait }) {
  if (!perch || signal.aborted || !ready() || perch.busy() || random() >= 0.2) return false;
  if (!await perch.perch("window", signal, { minimumWidth: 64 })) return false;
  const loss = perch.lossSignal();
  if (!loss) return false;
  const standing = AbortSignal.any([signal, loss]);
  const current = () => !standing.aborted && perch.lossSignal() === loss && ready();
  async function walk(to, expected) {
    if (!current()) return false;
    let direction;
    const arrived = await moveTo({ to, run: false }, {
      signal: standing, resolvedMotion: value => { direction = value; },
    });
    // The stage may acknowledge an already-reached destination without moving.
    return arrived && direction === expected && current();
  }
  let completed = false, landed = false;
  try {
    const from = position();
    if (Number.isFinite(from) && from >= 0 && from <= 1) {
      const right = from <= 0.5;
      completed = await walk(right ? 0.85 : 0.15, right ? "right" : "left") &&
        await wait({ minMs: 1000, maxMs: 2000 }, { signal: standing }) &&
        await walk(right ? 0.15 : 0.85, right ? "left" : "right");
    }
  } finally {
    if (!standing.aborted && perch.lossSignal() === loss) landed = await perch.ensureGround(signal);
  }
  return completed && landed && !signal.aborted;
}

module.exports = { strollWindow };
