"use strict";

const { capabilityTable } = require("./capability-table");
const { lineIndex, timingTexts, usesExpandedHistory, windowScriptAllowed } = require("./script-library");
const { isIdleRest, weighted } = require("./script-picker");
const { pickPoolLine } = require("./script-speech-pool");
const { analyzeSteps, conditionsMatch, hasBucketContract, fulfills, nextState, stepProblem, repeatCount,
  CONDITION_POLL_MS } = require("./script-steps");

const PAUSE_BODY_MS = 3000;
const TIMEOUT = Symbol("script timeout");
const PAUSE = Symbol("script paused");
const FAILED = Symbol("parallel step failed");
const HANDOFF = Symbol("interaction canceled");

// A host may fail to settle. Revocation also releases the caller and ignores
// late replies, while the signal tells cooperative hosts to release resources.
function runAbortable(signal, run) {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const abort = () => finish(false);
    function finish(ok) {
      signal.removeEventListener("abort", abort);
      resolve(ok);
    }
    signal.addEventListener("abort", abort, { once: true });
    try { Promise.resolve(run()).then(finish, () => finish(false)); }
    catch { finish(false); }
  });
}

// Pack reloads supply a new library. Keep no strong references to old roles.
const playbackIndexes = new WeakMap();
function playbackLines(library, locale) {
  const language = library.locales.includes(locale) ? locale : library.locales[0];
  const cached = playbackIndexes.get(library);
  if (cached?.source === library.lines && cached.language === language) return cached;
  const index = lineIndex(library);
  const textFor = line => line[language] ?? line[library.locales[0]];
  const result = { ...index, source: library.lines, language, textFor, texts: timingTexts(index, [language]),
    get: id => { const line = index.lines.get(id); return line && textFor(line); } };
  playbackIndexes.set(library, result);
  return result;
}

function playScript({ script, library, durations, facts, execute, waitInteraction, signal: externalSignal, random = Math.random,
  timers = globalThis, now = () => performance.now(), wallNow = Date.now, locale = library.locales[0], speechRecent = () => undefined,
  onSpeech = () => {}, onPresented, onIncomplete, onStep, prepareClip, journal, caller = "script", legacy = false }) {
  const table = capabilityTable;
  const signal = externalSignal ?? new AbortController().signal;
  const vocabulary = library.liveVocabulary ?? library.vocabulary;
  const { lines, pools, textFor, texts } = playbackLines(library, locale);
  const bucket = script.when.event;
  const initial = facts();
  const seconds = analyzeSteps(script.steps, { vocabulary, space: initial.space, onWindow: initial.onWindow,
    durations, caller, texts, checkRepeatTiming: false }).seconds;
  const budget = Math.max(60_000, seconds * 1500);
  let remaining = budget, started, hardTimer, timedOut = false;
  let pauseRequest, wake, pauseTimer, finished = false, active = [];
  let progress = { space: initial.space, onWindow: initial.onWindow, meals: 0 };
  let receipt, interaction, handedOff = false;

  // A hint has no effect on script progress, timing, RNG or playback receipts.
  let withdraw;
  function clearHint() {
    const cancel = withdraw;
    withdraw = undefined;
    try { cancel?.(); } catch { /* The stage may have closed. */ }
  }
  function hintAfter(step, next) {
    clearHint();
    if (!prepareClip || signal.aborted || pauseRequest || legacy || caller !== "script" ||
        script.author === "model" || !["wait", "say", "pose", "act"].includes(step.op)) return;
    const clip = next?.op === "pose" ? next.posture : next?.op === "act" ? next.performance : null;
    if (typeof clip !== "string") return;
    try { withdraw = prepareClip(clip); } catch { /* Cold playback is always available. */ }
  }

  function arm() {
    started = now();
    hardTimer = timers.setTimeout(() => {
      timedOut = true;
      for (const entry of active) entry.controller?.abort(TIMEOUT);
    }, remaining);
  }

  function* batches(steps, reportStep) {
    for (const [index, step] of steps.entries()) {
      // Only the outer traversal reports progress. A control block owns its child batches.
      reportStep?.(index, step);
      switch (step.op) {
        case "branch": {
          const current = facts();
          const matched = conditionsMatch(step.if, step.if.some(item => item.fact === "interaction") ? { ...current, interaction } : current);
          journal?.choice("branch", matched);
          yield* batches((matched ? step.then : step.else) ?? []);
          break;
        }
        case "choose": {
          const selected = weighted(step.options, random);
          journal?.choice("choose", step.options.indexOf(selected));
          yield* batches(selected.steps);
          break;
        }
        case "repeat": {
          const times = repeatCount(step, random);
          journal?.choice("repeat", times);
          for (let index = 0; index < times; index++) yield* batches(step.steps);
          break;
        }
        case "together": yield { steps: step.steps }; break;
        default: yield { steps: [step], next: steps[index + 1] };
      }
    }
  }

  function wait(entry, stepSignal) {
    const { step } = entry;
    const spread = (step.secondsMax ?? step.seconds) - step.seconds;
    entry.waitMs ??= 1000 * (step.seconds + (spread ? random() * spread : 0));
    const start = now();
    return new Promise(resolve => {
      let timer;
      function finish(ok) {
        timers.clearTimeout(timer);
        stepSignal.removeEventListener("abort", abort);
        entry.waitMs = Math.max(0, entry.waitMs - (now() - start));
        resolve(ok);
      }
      const abort = () => finish(false);
      function check() {
        const left = entry.waitMs - (now() - start);
        try {
          if (left <= 0 || (step.until && conditionsMatch(step.until, facts()))) return finish(true);
        } catch { return finish(false); }
        timer = timers.setTimeout(check, step.until ? Math.min(left, CONDITION_POLL_MS) : left);
      }
      stepSignal.addEventListener("abort", abort, { once: true });
      check();
    });
  }

  async function perform(entry) {
    const { step, row, controller } = entry;
    if (step.op === "waitWindowClose" && (legacy || caller !== "script" || script.author === "model" ||
        library.schemaVersion !== 2 || library.v1ScriptIds?.includes(script.id) || active.length !== 1 ||
        step.onFail === "skip")) return false;
    const stepSignal = AbortSignal.any([signal, controller.signal]);
    const startMs = journal && now();
    // An immediate pause may win the Promise race after the host consumed a gesture.
    function acceptResponse(value) {
      if (entry.applied || stepSignal.aborted || !table.facts.interaction.values.includes(value) ||
          (value !== "timeout" && !step.accept.includes(value))) return false;
      interaction = value;
      if (journal) entry.interaction = value;
      entry.applied = true;
      return true;
    }
    function applied(line, painted = false) {
      if (entry.applied || stepSignal.aborted) return;
      entry.applied = true;
      progress = nextState(step, progress, row);
      // A completed say is not presentation evidence. Only the host calls
      // applied on DISPLAYED, including for schedule steps with inline text.
      if (painted && step.op === "say") onPresented?.("script", line ? textFor(line) : step.text);
      if (line) onSpeech(line.pool, line.id, wallNow(), textFor(line), ...(entry.invite ? [entry.invite, stepSignal] : []));
    }

    let line, narration;
    const value = await runAbortable(stepSignal, () => {
      const current = facts();
      if (journal) { entry.space = current.space; entry.onWindow = Boolean(current.onWindow); }
      if (!legacy && stepProblem(step, current, vocabulary, table, "")) return false;
      if (step.narration && !(step.posture === "sleep" && current.asleep) &&
          !(step.posture === "idle" && current.atIdle && isIdleRest(script))) narration = textFor(step.narration);
      if (entry.invite && stepProblem(entry.invite, current, vocabulary, table, "")) return false;
      if (step.op === "wait") return wait(entry, stepSignal);
      if (step.op === "waitInteraction") {
        interaction = undefined;
        if (caller !== "script" || script.author === "model" || active.length !== 1 || !waitInteraction) return false;
        entry.waitStarted = now();
        const request = entry.waitMs === undefined ? step : { ...step, seconds: entry.waitMs / 1000 };
        return Promise.resolve(waitInteraction(request, { signal: stepSignal, sourceStep: step, applied: acceptResponse }))
          .then(response => response === false ? HANDOFF : response);
      }
      if (step.op === "say" && step.text === undefined) {
        line = step.line ? lines.get(step.line)
          : pickPoolLine(pools.get(step.pool), id => speechRecent(step.pool, id), wallNow(), random, usesExpandedHistory(library));
        if (!line) return false;
      }
      return execute(step, { signal: stepSignal, applied: () => applied(line, true), ...(line && { text: textFor(line) }),
        ...(journal && { resolvedMotion: (dir, toRatio) => { entry.motion = { dir, toRatio }; } }) });
    });
    if (journal) {
      entry.durationMs = (entry.durationMs ?? 0) + Math.max(0, Math.round(now() - startMs));
      entry.line = line;
      entry.narration = narration;
      if (stepSignal.aborted && entry.applied && step.op !== "waitInteraction") journal.miss();
    }
    if (legacy) receipt = value;
    const ok = value === true || (legacy && value?.ok === true);
    entry.controller = null;
    if (stepSignal.aborted) {
      if (stepSignal.reason === TIMEOUT) onIncomplete?.();
      if (step.op === "waitWindowClose") return false;
      entry.done = stepSignal.reason !== PAUSE || entry.applied;
      if (!entry.done && step.op === "waitInteraction") {
        entry.waitMs = Math.max(0, (entry.waitMs ?? step.seconds * 1000) - (now() - entry.waitStarted));
      }
      return stepSignal.reason !== TIMEOUT || step.onFail === "skip";
    }
    if (step.op === "waitInteraction") {
      entry.done = true;
      if (value === HANDOFF) { handedOff = true; return false; }
      return entry.applied || acceptResponse(value);
    }
    // A skipped failure still lets playback continue. An accepted line is
    // only known to have appeared when the host has reported DISPLAYED.
    if (!ok || (step.op === "say" && !entry.applied)) onIncomplete?.();
    if (ok) {
      applied(line);
      if (narration) onPresented?.("script-action", narration);
    }
    entry.done = true;
    return ok || step.onFail === "skip";
  }

  async function park() {
    if (!pauseRequest || signal.aborted) return;
    clearHint();
    timers.clearTimeout(pauseTimer);
    timers.clearTimeout(hardTimer);
    remaining -= now() - started;
    await new Promise(resolve => {
      wake = resolve;
      signal.addEventListener("abort", resolve, { once: true });
      pauseRequest.resolve(true);
    });
    signal.removeEventListener("abort", wake);
    wake = pauseRequest = null;
    if (!signal.aborted) arm();
  }

  async function run() {
    const abortResult = () => ({ ok: !signal.aborted && !handedOff && hasBucketContract(bucket) && fulfills(bucket, progress),
      completed: false, reason: signal.aborted || handedOff ? "canceled" : timedOut ? "timeout" : "failed", ...(legacy && { receipt }) });
    try {
      if (signal.aborted) return abortResult();
      if (script.when.onWindow !== undefined || script.stayOnWindow !== undefined) {
        if (legacy || caller !== "script" || library.schemaVersion !== 2 || library.v1ScriptIds?.includes(script.id) ||
            !windowScriptAllowed(script) || initial.space !== "desktop" ||
            (script.when.onWindow !== undefined && script.when.onWindow !== Boolean(initial.onWindow))) return abortResult();
      }
      arm();
      for (const { steps, next } of batches(script.steps, onStep)) {
        const invite = steps[0].op === "say" && next?.op === "waitInteraction" &&
          caller === "script" && script.author !== "model" ? next : undefined;
        const entries = steps.map(step => ({ step, row: table.capabilities[step.op], invite }));
        do {
          active = entries.filter(entry => !entry.done);
          for (const entry of active) entry.controller = new AbortController();
          const performing = active.map(async entry => {
            if (await perform(entry)) return true;
            for (const sibling of active) sibling.controller?.abort(FAILED);
            return false;
          });
          // Dispatch this step first so it can claim the previous prefix.
          hintAfter(steps[0], next);
          const results = await Promise.all(performing);
          active = [];
          if (signal.aborted || results.includes(false)) return abortResult();
          if (timedOut) {
            // Every timed-out step opted into skip. Give the remaining steps a fresh deadline.
            timedOut = false;
            remaining = budget;
            arm();
          }
          await park();
          if (signal.aborted) return abortResult();
        } while (entries.some(entry => !entry.done));
        journal?.batch(entries);
      }
      return { ok: true, completed: true, ...(legacy && { receipt }) };
    } finally {
      finished = true;
      clearHint();
      timers.clearTimeout(hardTimer);
      timers.clearTimeout(pauseTimer);
      pauseRequest?.resolve(false);
    }
  }

  return {
    done: run(),
    handingOff: () => active.some(entry => entry.row.transition === "space"),
    pause({ immediate = false } = {}) {
      if (pauseRequest) return pauseRequest.promise;
      if (finished || active.some(entry => entry.row.transition === "space")) return Promise.resolve(false);
      let resolve;
      const promise = new Promise(done => { resolve = done; });
      pauseRequest = { promise, resolve };
      clearHint();
      // A close belongs to this uninterrupted wait. Never replay it after another actor takes over.
      for (const entry of active) {
        if (immediate || entry.row.channel !== "body" || entry.step.op === "waitWindowClose") entry.controller?.abort(PAUSE);
      }
      pauseTimer = timers.setTimeout(() => {
        for (const entry of active) entry.controller?.abort(PAUSE);
      }, PAUSE_BODY_MS);
      return promise;
    },
    resume() {
      if (!wake || signal.aborted || pauseRequest.resuming) return false;
      pauseRequest.resuming = true;
      wake();
      return true;
    },
  };
}

module.exports = { playbackLines, playScript };
