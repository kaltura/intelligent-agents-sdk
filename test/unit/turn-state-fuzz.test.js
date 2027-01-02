/**
 * Property tests for the turn state machines. Seeded random frame sequences, so a failure repeats.
 *  - `TurnBoundary` is compared with an independent model of its written rule, written as a pure function over an event
 *    log (the class keeps running state instead), at every start of every sequence.
 *  - `TurnMonitor` is checked for invariants that must hold for any input: it never throws, every time it reports is a
 *    non-negative number or null, it only raises the warning codes it documents, and what it remembers stays bounded.
 *  - Both cost O(1) per frame.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TurnBoundary, TURN_QUIET_MS } from '../../src/experience/turn-boundary.js';
import { TurnMonitor } from '../../src/experience/turn-monitor.js';

/** Small deterministic PRNG (mulberry32). */
function prng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pick = (r, xs) => xs[Math.floor(r() * xs.length)];

/**
 * The rule, from the log of everything that happened since the last reset. Not the class's code.
 * @param {{t:number, op:string, id?:string|null, isNewTurn?:boolean, type?:string}[]} log  Events in order, ending with the start being decided.
 */
const wordsOf = (id) => (/^[A-Za-z0-9]+-transcript-(.*)$/s.exec(String(id))?.[1] ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
/** What the next reply's words add to the previous reply's words: nothing of the kind, a repeat only, or something new. */
const added = (prevId, nextId) => {
  const [a, b] = [wordsOf(prevId), wordsOf(nextId)];
  if (a === '' || !b.startsWith(a) || b === a) return 'other';
  const rest = b.slice(a.length);
  // A repeat: some ending of the previous words, said one or more times.
  for (let n = 1; n <= a.length; n++) {
    const tail = a.slice(-n);
    if (rest.length % n === 0 && tail.repeat(rest.length / n) === rest) return 'again';
  }
  return 'more';
};

function decide(log) {
  const cur = log[log.length - 1];
  const earlier = log.slice(0, -1);
  const lastStart = [...earlier].reverse().find((e) => e.op === 'start' && e.fresh !== undefined);
  if (!lastStart) return true;
  if (cur.id !== null && lastStart.id === cur.id) return false;
  if (cur.isNewTurn === true) return true;
  const since = earlier.slice(earlier.lastIndexOf(lastStart) + 1);
  const mine = since.filter((e) => e.id === undefined || e.id === lastStart.id);
  const ended = mine.filter((e) => e.op === 'ended' && e.id === lastStart.id).at(-1);
  const before = (i, test) => since.slice(0, i).some(test);
  const own = (x) => x.id === lastStart.id;
  // The end of audio names no reply: it counts once this reply's audio began or its generation ended.
  const counts = (i) => before(i, (x) => x.op === 'talking' || (x.op === 'ended' && own(x)));
  // Played out: the audio ended and nothing had interrupted it by then (a later interrupt changes nothing), or there is
  // nothing to play (segments, none spoken, at the end of generation), or the reply failed.
  const speaks = (x) => own(x) && (x.op === 'speech' || (x.op === 'segment' && x.type === 'avatar'));
  const playedOut = since.some((e, i) => (e.op === 'finished' && counts(i) && !before(i, (x) => x.op === 'interrupted'))
    || (e.op === 'ended' && own(e) && before(i, (x) => x.op === 'segment' && own(x)) && !before(i, speaks) && !before(i, (x) => x.op === 'talking'))
    || (e.op === 'failed' && own(e)));
  if (playedOut) return true;
  const lastSend = [...earlier].reverse().find((e) => e.op === 'sent');
  if (ended && lastSend && lastSend.t >= ended.t) return true;
  // The user spoke over it: a new request, unless this reply answers the same words with new ones added.
  const what = added(lastStart.id, cur.id);
  if (since.some((e) => e.op === 'interrupted') && what !== 'more') return true;
  // Said again before the answer was spoken: the same words plus a repeat, and the SDK sent nothing since that reply began.
  if (what === 'again' && !(lastSend && lastSend.t >= lastStart.t)) return true;
  // A frame of the previous reply refreshes it.
  const alive = since.filter((e, i) => (['activity', 'speech', 'ended', 'talking', 'interrupted'].includes(e.op) || (e.op === 'finished' && counts(i))) && (e.id === undefined || e.id === lastStart.id));
  const lastActivity = Math.max(lastStart.t, ...alive.map((e) => e.t));
  return cur.t - lastActivity >= TURN_QUIET_MS;
}

test('TurnBoundary agrees with an independent model of the rule on 400 random sequences', () => {
  let starts = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const r = prng(seed);
    let t = 1000;
    const b = new TurnBoundary({ now: () => t });
    /** @type {any[]} */ let log = [];
    const ids = ['a-transcript-Go', 'b-transcript-Go on', 'c-transcript-Go on now.', 'd-transcript-Stop', 'e-transcript-Go go', 'f', 'g-transcript-Go on, on, on', 'h-transcript-Go. Go! Go?'];
    for (let i = 0; i < 120; i++) {
      t += pick(r, [0, 0, 5, 200, 900, 2500, 7000, TURN_QUIET_MS - 100, TURN_QUIET_MS, TURN_QUIET_MS + 100, 40000]);
      const op = pick(r, ['start', 'start', 'activity', 'ended', 'talking', 'finished', 'interrupted', 'sent', 'reset', 'start', 'segment', 'speech', 'failed']);
      const id = pick(r, ids);
      if (op === 'start') {
        const isNewTurn = pick(r, [true, false, undefined]);
        const entry = { t, op, id, isNewTurn };
        const expected = decide([...log, entry]);
        const got = b.start({ speechId: id, isNewTurn });
        assert.equal(got, expected, `seed ${seed} step ${i}: start ${id} isNewTurn=${isNewTurn}`);
        starts++;
        // The class replaces its previous reply unless the frame repeats the reply in flight.
        const lastStart = [...log].reverse().find((e) => e.op === 'start');
        log.push({ ...entry, fresh: got });
        if (lastStart && lastStart.id === id) log.pop();
      } else if (op === 'activity') { b.activity(id); log.push({ t, op, id }); }
      else if (op === 'ended') { b.ended(id); log.push({ t, op, id }); }
      else if (op === 'talking') { b.startedTalking(); log.push({ t, op }); }
      else if (op === 'finished') { b.finishedTalking(); log.push({ t, op }); }
      else if (op === 'interrupted') { b.interrupted(); log.push({ t, op }); }
      else if (op === 'sent') { b.sent(); log.push({ t, op }); }
      else if (op === 'segment') { const type = pick(r, ['text', 'tool', 'avatar']); b.segment(id, type); log.push({ t, op, id, type }); }
      else if (op === 'speech') { b.speech(id); log.push({ t, op, id }); }
      else if (op === 'failed') { b.failed(id); log.push({ t, op, id }); }
      else { b.reset(); log = []; }
    }
  }
  assert.ok(starts > 10000, `compared ${starts} decisions`);
});

test('TurnBoundary properties that hold for any input', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const r = prng(seed * 7);
    let t = 0;
    const b = new TurnBoundary({ now: () => t });
    let currentId = null;
    for (let i = 0; i < 150; i++) {
      t += pick(r, [0, 1, 300, 7000, 16000]);
      const op = pick(r, ['start', 'start', 'activity', 'ended', 'talking', 'finished', 'interrupted', 'sent', 'reset']);
      if (op === 'start') {
        const id = pick(r, ['p', 'q', 'r', undefined, null, '', 7]);
        const isNewTurn = pick(r, [true, false, undefined]);
        const wasFirst = currentId === null && b._prev === null;
        const out = b.start({ speechId: id, isNewTurn });
        assert.equal(typeof out, 'boolean');
        if (wasFirst) assert.equal(out, true, 'the first reply after a reset is a new request');
        const sameId = typeof id === 'string' && id && id === currentId;
        if (sameId) assert.equal(out, false, 'a repeat of the reply in flight is not a new request');
        else if (isNewTurn === true) assert.equal(out, true, 'the server\'s true is believed');
        currentId = typeof id === 'string' && id ? id : null;
      } else if (op === 'reset') { b.reset(); currentId = null; }
      else if (op === 'activity') b.activity(pick(r, ['p', 'q', undefined]));
      else if (op === 'ended') b.ended(pick(r, ['p', 'q', undefined]));
      else if (op === 'talking') b.startedTalking();
      else if (op === 'finished') b.finishedTalking();
      else if (op === 'interrupted') b.interrupted();
      else b.sent();
      assert.ok(Object.keys(b).length <= 6, 'a fixed number of fields');
      assert.ok(b._prev === null || Object.keys(b._prev).length === 10, 'one record for the previous reply, nothing accumulates');
    }
  }
});

function monitorRig() {
  let t = 1000;
  const out = [];
  const timers = [];
  const m = new TurnMonitor({
    emit: (name, payload) => out.push({ name, ...payload }),
    isAudioOnly: () => false, isPaused: () => false, now: () => t,
    setTimer: (fn, ms) => { const h = { fn, ms, live: true }; timers.push(h); return h; }, clearTimer: (h) => { h.live = false; },
  });
  return { m, out, advance: (ms) => { t += ms; }, fire: () => { for (const h of timers.splice(0)) if (h.live) { h.live = false; h.fn(); } } };
}

test('TurnMonitor never throws, reports only sane numbers and documented warnings, and stays bounded, on 300 random sequences', () => {
  const CODES = new Set(['speech_not_started', 'slow_turn', 'tool_heavy_turn', 'config_language_differs', 'reply_language_differs_from_config']);
  for (let seed = 1; seed <= 300; seed++) {
    const r = prng(seed * 13);
    const { m, out, advance, fire } = monitorRig();
    const ids = Array.from({ length: 6 }, (_, i) => `n${i}00-transcript-w${i}`).concat(['ab12-wake-up', 'ab12-hangup-message', 'x-external', undefined]);
    for (let i = 0; i < 250; i++) {
      advance(pick(r, [0, 1, 80, 900, 4000, 12000, 130000]));
      const id = pick(r, ids);
      const op = pick(r, ['sent', 'userStartedTalking', 'turnStart', 'turnStart', 'segment', 'toolCall', 'speechChunk', 'startedTalking', 'finishedGenerating', 'quiet', 'reset', 'speechId', 'fire']);
      assert.doesNotThrow(() => {
        if (op === 'sent') m.sent();
        else if (op === 'userStartedTalking') m.userStartedTalking();
        else if (op === 'turnStart') m.turnStart({ turnId: `t${i}`, speechId: id, isNewTurn: pick(r, [true, false, undefined]) });
        else if (op === 'segment') m.segment(pick(r, ['Hello', '', undefined, 'שלום']), pick(r, [id, undefined]));
        else if (op === 'toolCall') m.toolCall(pick(r, [id, undefined]));
        else if (op === 'speechChunk') m.speechChunk();
        else if (op === 'startedTalking') m.startedTalking();
        else if (op === 'finishedGenerating') m.finishedGenerating(pick(r, [id, undefined]));
        else if (op === 'quiet') m.quiet();
        else if (op === 'reset') m.reset();
        else if (op === 'speechId') m.speechId(id);
        else fire();
      }, `seed ${seed} step ${i}: ${op}`);
      assert.ok(m._retired.size <= 64);
    }
    for (const e of out) {
      assert.ok(e.name === 'turnTimings' || (e.name === 'warning' && CODES.has(e.code)), `${e.name} ${e.code}`);
      if (e.name === 'turnTimings') for (const k of ['firstSegmentMs', 'firstSpeechChunkMs', 'startedTalkingMs', 'finishedMs']) assert.ok(e[k] === null || (Number.isFinite(e[k]) && e[k] >= 0), `seed ${seed}: ${k}=${e[k]}`);
      if (e.code === 'slow_turn') assert.ok(Number.isFinite(e.elapsedMs) && e.elapsedMs > e.limitMs, 'slow_turn is only raised over the limit');
    }
  }
});

test('both state machines cost constant time per frame', () => {
  const b = new TurnBoundary({ now: () => 5 });
  const { m } = monitorRig();
  const t0 = globalThis.performance.now();
  for (let i = 0; i < 200000; i++) {
    const id = `n${i}`;
    b.start({ speechId: id, isNewTurn: false }); b.activity(id); b.ended(id); b.startedTalking(); b.finishedTalking();
    m.turnStart({ turnId: 't', speechId: id, isNewTurn: true }); m.segment('x', id); m.startedTalking(); m.finishedGenerating(id);
  }
  const ms = globalThis.performance.now() - t0;
  assert.ok(ms < 5000, `${ms.toFixed(0)} ms for 200000 replies`);
  assert.ok(m._retired.size <= 64, 'what the monitor remembers did not grow with the number of replies');
});
