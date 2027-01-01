"use strict";

const { RECENT_LIMIT } = require("./script-picker");
const REPEAT_WINDOW_MS = 60 * 60_000;

function pickPoolLine(lines = [], lastSpokenAt, now, random, expanded = false) {
  if (!lines.length) return;
  const fresh = [], eligible = [], latest = [];
  const limit = expanded ? Math.min(RECENT_LIMIT, Math.ceil(lines.length / 2), lines.length - 1) : 0;
  let oldestLine, oldestAt = Infinity;
  for (const line of lines) {
    const at = lastSpokenAt(line.id);
    if (at === undefined) {
      // Legacy packs draw unseen and expired lines together, in source order.
      (expanded ? fresh : eligible).push(line);
      continue;
    }
    if (fresh.length) continue;
    if (now - at < REPEAT_WINDOW_MS) {
      if (at < oldestAt) { oldestLine = line; oldestAt = at; }
      continue;
    }
    eligible.push(line);
    // Retain at most 64 recent indexes, without sorting the whole pool.
    if (!limit || (latest.length === limit && at <= latest[0].at)) continue;
    if (latest.length === limit) latest.shift();
    let pos = latest.length;
    while (pos && latest[pos - 1].at > at) pos--;
    latest.splice(pos, 0, { at, index: eligible.length - 1 });
  }
  if (fresh.length) return fresh.length === 1 ? fresh[0] : fresh[Math.floor(random() * fresh.length)];
  if (!eligible.length) return oldestLine;
  // Lines within the last hour already count towards the recent window.
  const count = Math.min(eligible.length, lines.length - limit);
  let choice = count === 1 ? 0 : Math.floor(random() * count);
  if (count < eligible.length) {
    const skip = latest.slice(count - eligible.length).map(item => item.index).sort((a, b) => a - b);
    for (const index of skip) if (index <= choice) choice++;
  }
  return eligible[choice];
}

module.exports = { pickPoolLine, REPEAT_WINDOW_MS };
