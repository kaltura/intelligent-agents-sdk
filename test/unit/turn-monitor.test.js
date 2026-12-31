/**
 * TurnMonitor: `speech_not_started`, `slow_turn`, `tool_heavy_turn`, `turnTimings`,
 * `config_language_differs` and `reply_language_differs_from_config`.
 * The unit tests use a fake clock and fake timers. The session tests replay socket
 * event orders over the fake socket.
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { TurnMonitor } from '../../src/experience/turn-monitor.js';
import { KalturaAvatarSession } from '../../src/experience/index.js';
import { FakeSocket, scriptHappyPath } from '../fakes/socket.js';
import { FakeRTCPeerConnection, FakeVideoEl, FakeMediaStreamCtor, fakeGetUserMedia } from '../fakes/rtc.js';

function rig(opts = {}) {
  const out = [];
  let t = 1000;
  const timers = [];
  const state = { audioOnly: false, paused: false };
  const m = new TurnMonitor({
    emit: (name, payload) => out.push({ name, ...payload }),
    isAudioOnly: () => state.audioOnly, isPaused: () => state.paused,
    now: () => t, setTimer: (fn, ms) => { const h = { fn, ms, live: true }; timers.push(h); return h; }, clearTimer: (h) => { h.live = false; },
    ...opts,
  });
  return {
    m, out, state, timers,
    advance: (ms) => { t += ms; },
    fire: () => { for (const h of timers.splice(0)) if (h.live) { h.live = false; h.fn(); } },
    warns: (code) => out.filter((e) => e.name === 'warning' && e.code === code),
  };
}
const turn = (r, { speech = 's1', send = true } = {}) => {
  if (send) r.m.sent();
  r.m.turnStart({ turnId: 't1', speechId: speech, isNewTurn: true });
};

test('speech_not_started: the reply completed, no audio began, one warning after the grace', () => {
  const r = rig();
  turn(r);
  r.m.segment('Hello there, how can I help you today');
  r.advance(900);
  r.m.finishedGenerating();
  assert.equal(r.timers[0].ms, 3000);
  r.advance(3000);
  r.fire();
  const [w] = r.warns('speech_not_started');
  assert.equal(r.warns('speech_not_started').length, 1);
  assert.deepEqual([w.turnId, w.replyChars, w.elapsedMs], ['t1', 37, 3900]);
});

test('speech_not_started: names the cause. A reply of text segments only has nothing to say, a reply with avatar segments and no audio has a playback problem', () => {
  const textOnly = rig();
  turn(textOnly); textOnly.m.segment('Done, moving on', 's1', 'text'); textOnly.m.segment('And more', 's1', 'text'); textOnly.m.finishedGenerating();
  textOnly.advance(3000); textOnly.fire();
  const [a] = textOnly.warns('speech_not_started');
  assert.equal(a.cause, 'no_avatar_segment');
  assert.match(a.message, /text segments only/);
  for (const type of ['avatar', 'avatar-filler', undefined]) {
    const r = rig();
    turn(r); r.m.segment('Hello there', 's1', 'text'); r.m.segment('Hello there friend', 's1', type); r.m.finishedGenerating();
    r.advance(3000); r.fire();
    const [w] = r.warns('speech_not_started');
    assert.equal(w.cause, 'no_audio', String(type));
    assert.match(w.message, /no audio started/);
  }
});

test('speech_not_started: silent when audio started before or during the grace', () => {
  const a = rig(); turn(a); a.m.segment('Hello there friend'); a.m.startedTalking(); a.m.finishedGenerating();
  assert.equal(a.timers.length, 0, 'audio before the end of generation: no timer');
  const b = rig(); turn(b); b.m.segment('Hello there friend'); b.m.finishedGenerating(); b.m.speechChunk(); b.fire();
  assert.equal(b.warns('speech_not_started').length, 0, 'a caption chunk cancels it');
  const c = rig(); turn(c); c.m.segment('Hello there friend'); c.m.finishedGenerating(); c.m.startedTalking(); c.fire();
  assert.equal(c.warns('speech_not_started').length, 0, 'talking cancels it');
});

test('speech_not_started: silent on interrupt, pause, reconnect, silent opening, check-in, no reply text, audio-only, several speech ids', () => {
  const cases = {
    interrupt: (r) => { turn(r); r.m.segment('Hello there friend'); r.m.quiet(); r.m.finishedGenerating(); },
    'interrupt during the grace': (r) => { turn(r); r.m.segment('Hello there friend'); r.m.finishedGenerating(); r.m.quiet(); },
    pause: (r) => { turn(r); r.m.segment('Hello there friend'); r.state.paused = true; r.m.finishedGenerating(); },
    'pause during the grace': (r) => { turn(r); r.m.segment('Hello there friend'); r.m.finishedGenerating(); r.state.paused = true; },
    reconnect: (r) => { turn(r); r.m.segment('Hello there friend'); r.m.finishedGenerating(); r.m.reset(); },
    'tool-only turn': (r) => { turn(r); r.m.toolCall(); r.m.finishedGenerating(); },
    'audio-only': (r) => { r.state.audioOnly = true; turn(r); r.m.segment('Hello there friend'); r.m.finishedGenerating(); },
    'two speech ids': (r) => { turn(r); r.m.speechId('s2'); r.m.segment('Hello there friend'); r.m.finishedGenerating(); },
    'grace off': (r) => { r.m._grace = 0; turn(r); r.m.segment('Hello there friend'); r.m.finishedGenerating(); },
  };
  for (const [name, setup] of Object.entries(cases)) {
    const r = rig();
    setup(r);
    r.advance(10000);
    r.fire();
    assert.equal(r.warns('speech_not_started').length, 0, name);
  }
});

test('speech_not_started: a new turn drops the pending warning of the old one', () => {
  const r = rig();
  turn(r); r.m.segment('Hello there friend'); r.m.finishedGenerating();
  r.m.turnStart({ turnId: 't2', speechId: 's2', isNewTurn: true });
  r.fire();
  assert.equal(r.warns('speech_not_started').length, 0);
});

test('slow_turn: names the stage that was slow, and only for a turn the user began', () => {
  const brain = rig();
  turn(brain); brain.advance(11000); brain.m.segment('Hi there my friend'); brain.advance(500); brain.m.startedTalking();
  const [w] = brain.warns('slow_turn');
  assert.deepEqual([w.stage, w.elapsedMs, w.limitMs], ['first_segment', 11500, 10000]);

  const speech = rig();
  turn(speech); speech.advance(800); speech.m.segment('Hi there my friend'); speech.advance(10500); speech.m.startedTalking();
  assert.equal(speech.warns('slow_turn')[0].stage, 'speech_start');

  const fast = rig(); turn(fast); fast.advance(4900); fast.m.startedTalking();
  assert.equal(fast.warns('slow_turn').length, 0);

  const server = rig(); turn(server, { send: false, speech: 'ab12-wake-up' }); server.advance(20000); server.m.startedTalking();
  assert.equal(server.warns('slow_turn').length, 0, 'a check-in is the server\'s own line');

  const once = rig(); turn(once); once.advance(12000); once.m.startedTalking(); once.m.startedTalking();
  assert.equal(once.warns('slow_turn').length, 1);

  const off = rig({ slowTurnMs: 0 }); turn(off); off.advance(60000); off.m.startedTalking();
  assert.equal(off.warns('slow_turn').length, 0);
});

// What the server really sends (captured on prod, see scripts/live-verify-turn-timing.mjs): one `agent_start_speech` for
// every input it answers, each with a new speech id `<nonce>-<descriptor>` (`transcript-<words>`, `tap-to-talk-<words>`),
// and `agentTurnToTalk` only after the reply has started. `isNewTurn` is `false` for the first reply after an opening and
// for a question asked again.
const id = (nonce, words = 'What can you do?') => `${nonce}-transcript-${words}`;
const spoken = (r, turnId, { latency = 900, userMs = 4000, words = 'What can you do?', isNewTurn = true } = {}) => {
  r.advance(userMs);
  r.m.turnStart({ turnId, speechId: id(turnId.padEnd(4, '_'), words), isNewTurn });
  r.advance(latency / 2); r.m.segment('A short answer to the question');
  r.advance(latency / 2); r.m.startedTalking();
  r.advance(1500); r.m.finishedGenerating(id(turnId.padEnd(4, '_'), words));
};
const timingsOf = (r) => r.out.filter((e) => e.name === 'turnTimings');

test('slow_turn: spoken turns are timed from their own start, not from an earlier turn', () => {
  const r = rig();
  r.advance(12000);                        // the opening has no agent_start_speech, so it is never a turn
  spoken(r, 't1', { isNewTurn: false });   // the first reply after an opening is reported as a continuation
  r.advance(9000); spoken(r, 't2', { words: 'And more?' });
  r.advance(30000); spoken(r, 't3', { words: 'And more still?' });
  assert.equal(r.warns('slow_turn').length, 0);
  assert.deepEqual(timingsOf(r).map((x) => [x.origin, x.startedTalkingMs]), [['turn_start', 900], ['turn_start', 900], ['turn_start', 900]]);
});

test('slow_turn: a spoken turn that is slow is flagged, counted from its own start', () => {
  const r = rig();
  spoken(r, 't1', { latency: 12000 });
  const [w] = r.warns('slow_turn');
  assert.deepEqual([w.turnId, w.elapsedMs, w.limitMs, w.stage], ['t1', 12000, 10000, 'first_segment']);
});

test('slow_turn: the time the user spends talking is never counted, however long', () => {
  const r = rig();
  spoken(r, 't1', { userMs: 45000, latency: 900 });
  assert.equal(r.warns('slow_turn').length, 0);
  assert.equal(timingsOf(r)[0].startedTalkingMs, 900);
});

test('slow_turn: the same words asked again are a new reply, although the server reports isNewTurn false', () => {
  // Captured live: "What can you help me with?" twice. The second start has isNewTurn false, the same words and a new id.
  const r = rig();
  spoken(r, 'a1__', { words: 'Yes.', isNewTurn: false });
  r.advance(20000); spoken(r, 'b2__', { words: 'Yes.', isNewTurn: false, latency: 12000 });
  assert.deepEqual(timingsOf(r).map((x) => [x.turnId, x.startedTalkingMs]), [['a1__', 900], ['b2__', 12000]]);
  assert.deepEqual(r.warns('slow_turn').map((w) => [w.turnId, w.elapsedMs]), [['b2__', 12000]]);
});

test('slow_turn: a turn the user began is any reply that is not the server\'s own line', () => {
  for (const speechId of [id('ab12'), 'ab12-tap-to-talk-Hi', 'ab12-html-element-click-Buy', 'ab12-iframe-completed']) {
    const r = rig();
    r.m.turnStart({ turnId: 't1', speechId, isNewTurn: true });
    r.advance(11000); r.m.startedTalking();
    assert.equal(r.warns('slow_turn').length, 1, speechId);
  }
});

test('slow_turn: a server line is never judged', () => {
  for (const speechId of ['ab12-wake-up', 'ab12-hangup-message', 'ab12-approved-permissions']) {
    const r = rig();
    r.m.turnStart({ turnId: 'ts', speechId, isNewTurn: true });
    r.advance(30000); r.m.startedTalking();
    assert.equal(r.warns('slow_turn').length, 0, speechId);
  }
});

test('slow_turn: the user\'s words that end like a server line are still the user\'s', () => {
  for (const words of ['wake-up', 'my-hangup-message', 'approved-permissions']) {
    const r = rig();
    r.m.sent(); r.advance(200);
    r.m.turnStart({ turnId: 't1', speechId: id('ab12', words), isNewTurn: true });
    r.advance(13000); r.m.startedTalking();
    assert.deepEqual([r.warns('slow_turn')[0]?.elapsedMs, r.m._turn.origin], [13200, 'sent'], words);
  }
});

test('slow_turn: a send is for the next reply to the user, never for a line the server began', () => {
  const r = rig();
  r.m.sent();                                        // a typed text or a tap that the server never answers
  r.advance(1000);
  for (const speechId of ['ab12-wake-up', 'ab12-hangup-message', 'ab12-approved-permissions']) {
    r.m.turnStart({ turnId: `srv-${speechId}`, speechId, isNewTurn: true });
    r.advance(5000); r.m.startedTalking();
    assert.equal(r.warns('slow_turn').length, 0, `${speechId} is not judged`);
  }
  r.m.turnStart({ turnId: 't2', speechId: id('cd34', 'Typed question'), isNewTurn: true });
  r.advance(500); r.m.segment('Sure'); r.m.startedTalking(); r.m.finishedGenerating();
  assert.deepEqual([timingsOf(r).pop().origin, r.warns('slow_turn').length], ['sent', 1], 'the send still dates the next reply to the user');
});

test('slow_turn: a tap-to-talk reply is timed from the release, however long the hold', () => {
  const r = rig();
  r.advance(25000); r.m.sent();                      // the release
  r.advance(700); r.m.turnStart({ turnId: 't1', speechId: 'ab12-tap-to-talk-What can you do?', isNewTurn: false });
  r.advance(600); r.m.segment('Sure'); r.m.startedTalking(); r.m.finishedGenerating();
  assert.equal(r.warns('slow_turn').length, 0);
  assert.deepEqual([timingsOf(r)[0].origin, timingsOf(r)[0].startedTalkingMs], ['sent', 1300]);
});

test('slow_turn: a send that got no reply does not date the speech that follows it', () => {
  const r = rig();
  r.m.sent();                                        // a tap released with nothing captured
  r.advance(40000); r.m.userStartedTalking(); r.advance(3000);
  r.m.turnStart({ turnId: 't1', speechId: id('ab12'), isNewTurn: true });
  r.advance(800); r.m.segment('Sure'); r.m.startedTalking(); r.m.finishedGenerating();
  assert.equal(r.warns('slow_turn').length, 0);
  assert.equal(timingsOf(r)[0].origin, 'turn_start');
});

test('slow_turn: a send older than the echo window does not date the speech that follows it', () => {
  const kept = rig();
  kept.m.sent(); kept.advance(1500); kept.m.userStartedTalking();
  kept.m.turnStart({ turnId: 't1', speechId: id('ab12', 'Typed'), isNewTurn: true });
  kept.advance(10000); kept.m.startedTalking();
  assert.equal(kept.warns('slow_turn')[0]?.elapsedMs, 11500, 'an echo within 2 s keeps the send, so the wait counts from the send');
  const dead = rig();
  dead.m.sent(); dead.advance(4000); dead.m.userStartedTalking(); dead.advance(8000);   // a tap with nothing heard, then 8 s of speech
  dead.m.turnStart({ turnId: 't1', speechId: id('ab12', 'A long question'), isNewTurn: true });
  dead.advance(1500); dead.m.startedTalking();
  assert.equal(dead.warns('slow_turn').length, 0);
  assert.equal(dead.m._turn.origin, 'turn_start');
});

test('slow_turn: a typed send keeps its origin when the server echoes userStartedTalking a moment later', () => {
  const r = rig();
  r.m.sent(); r.advance(80); r.m.userStartedTalking(); r.advance(20);
  r.m.turnStart({ turnId: 't1', speechId: id('ab12', 'Typed'), isNewTurn: false });
  r.advance(11000); r.m.startedTalking();
  assert.deepEqual([r.warns('slow_turn')[0]?.elapsedMs, r.warns('slow_turn')[0]?.limitMs], [11100, 10000]);
});

test('slow_turn: a send that has had no start for 30 s got no reply and dates nothing', () => {
  const r = rig();
  r.m.sent(); r.advance(40000);
  r.m.turnStart({ turnId: 't1', speechId: id('ab12', 'Hi'), isNewTurn: true });
  r.advance(500); r.m.startedTalking();
  assert.deepEqual([r.warns('slow_turn').length, r.m._turn.origin], [0, 'turn_start']);
  const live = rig();
  live.m.sent(); live.advance(25000);                                    // a slow start is still the send's
  live.m.turnStart({ turnId: 't1', speechId: id('ab12', 'Hi'), isNewTurn: true });
  live.advance(500); live.m.startedTalking();
  assert.deepEqual([live.warns('slow_turn')[0]?.elapsedMs, live.m._turn.origin], [25500, 'sent']);
});

test('segments and tool calls of another reply are not counted for the turn in flight', () => {
  const r = rig({ toolHeavyLimit: 3 });
  r.m.turnStart({ turnId: 't1', speechId: id('p0__', 'I would'), isNewTurn: false });
  r.advance(1000); r.m.turnStart({ turnId: 't1', speechId: id('p1__', 'I would like'), isNewTurn: false });
  for (let i = 0; i < 5; i++) r.m.toolCall(id('p0__', 'I would'));               // late tool calls of the replaced reply
  r.m.segment('Old text', id('p0__', 'I would'));                               // and its text
  r.m.segment('Pushed message', 'm-17-external');                               // a message pushed from elsewhere
  assert.equal(r.warns('tool_heavy_turn').length, 0);
  assert.deepEqual([r.m._turn.firstSegmentAt, r.m._turn.replyChars, r.m._turn.toolCalls], [null, 0, 0]);
  r.m.toolCall(id('p1__', 'I would like')); r.m.segment('Real text', id('p1__', 'I would like'));
  assert.deepEqual([r.m._turn.toolCalls, r.m._turn.replyChars], [1, 9]);
  r.m.segment('No id on the frame');                                            // a frame that cannot say which reply still counts
  assert.equal(r.m._turn.replyChars, 9 + 18);
});

test('slow_turn: a send that never got a reply does not make a later turn look slow', () => {
  const r = rig();
  r.m.sent(); r.advance(300000);
  r.m.turnStart({ turnId: 't2', speechId: id('ab12'), isNewTurn: true });
  r.m.segment('Hello'); r.m.startedTalking(); r.m.finishedGenerating();
  assert.equal(r.warns('slow_turn').length, 0);
  assert.equal(timingsOf(r)[0].origin, 'turn_start');
});

test('slow_turn: a long question that arrives in parts is timed from the last part', () => {
  const r = rig();
  // Captured live: six agent_start_speech frames over 14 s, each with a new id carrying the words so far, the reply 0.9 s after the last.
  let words = 'I would like';
  r.advance(2700); r.m.turnStart({ turnId: 't1', speechId: id('p0', words), isNewTurn: false });
  [2500, 3900, 1000, 5600, 1300].forEach((gap, i) => { r.advance(gap); words += ` and more ${i}`; r.m.turnStart({ turnId: 't1', speechId: id(`p${i + 1}`, words), isNewTurn: false }); });
  r.advance(600); r.m.segment('Sure thing'); r.advance(300); r.m.startedTalking(); r.m.finishedGenerating(id('p5', words));
  assert.equal(r.warns('slow_turn').length, 0);
  assert.deepEqual(timingsOf(r).map((x) => [x.origin, x.startedTalkingMs]), [['turn_start', 900]]);
});

test('slow_turn: a reply that really is slow after the last part is still flagged', () => {
  const r = rig();
  r.m.turnStart({ turnId: 't1', speechId: id('p0', 'I would like'), isNewTurn: false });
  r.advance(3000); r.m.turnStart({ turnId: 't1', speechId: id('p1', 'I would like to know'), isNewTurn: false });
  r.advance(11000); r.m.segment('Here'); r.m.startedTalking();
  assert.deepEqual([r.warns('slow_turn')[0]?.elapsedMs, r.warns('slow_turn')[0]?.stage], [11000, 'first_segment']);
});

test('a repeated frame with the same speech id changes nothing and hides nothing', () => {
  const typed = rig();
  typed.m.sent(); typed.advance(300);
  typed.m.turnStart({ turnId: 't1', speechId: id('ab12', 'Hi'), isNewTurn: true });
  typed.advance(12000); typed.m.segment('Here you go');
  typed.m.turnStart({ turnId: 't1', speechId: id('ab12', 'Hi'), isNewTurn: false });   // the same frame again
  typed.advance(500); typed.m.startedTalking();
  assert.deepEqual([typed.warns('slow_turn')[0]?.elapsedMs, typed.warns('slow_turn')[0]?.stage], [12800, 'first_segment']);
  assert.equal(typed.m._turn.speechIds.size, 1);
});

test('a superseded reply leaves nothing behind: its text, ids, finish frame and silence timer', () => {
  const r = rig();
  r.m.turnStart({ turnId: 't1', speechId: id('ab12', 'I would'), isNewTurn: false });
  r.advance(300); r.m.segment('Partial answer'); r.advance(200); r.m.finishedGenerating(id('ab12', 'I would'));   // arms the grace timer
  r.advance(2500); r.m.turnStart({ turnId: 't1', speechId: id('cd34', 'I would like more'), isNewTurn: false });
  r.m.speechId(id('ab12', 'I would'));                 // a late generatingSpeech of the old reply
  assert.equal(r.m._turn.quiet, false, 'a late frame of a replaced reply does not quiet the new one');
  r.advance(500); r.fire();
  assert.equal(r.warns('speech_not_started').length, 0, 'the old reply\'s timer is gone');
  r.advance(100); r.m.finishedGenerating(id('ab12', 'I would'));   // a late finish of the old reply
  r.advance(200); r.m.segment('Final answer'); r.advance(500); r.m.startedTalking(); r.m.finishedGenerating(id('cd34', 'I would like more'));
  const t = timingsOf(r);
  assert.deepEqual([t.length, t[1].firstSegmentMs, t[1].startedTalkingMs], [2, 800, 1300]);
  assert.equal(r.m._turn.speechIds.size, 1, 'the old id does not count towards the new reply');
});

test('speech_not_started: a silent final reply is still flagged after a superseded one', () => {
  const r = rig();
  r.m.turnStart({ turnId: 't1', speechId: id('ab12', 'I would'), isNewTurn: false });
  r.advance(2000); r.m.turnStart({ turnId: 't1', speechId: id('cd34', 'I would like more'), isNewTurn: false });
  r.advance(100); r.m.segment('A final answer'); r.m.finishedGenerating(id('cd34', 'I would like more'));
  r.advance(3100); r.fire();
  assert.equal(r.warns('speech_not_started').length, 1);
});

test('an interrupt before any audio does not hide a slow reply to the user\'s next words', () => {
  const r = rig();
  r.m.turnStart({ turnId: 't1', speechId: id('ab12', 'One'), isNewTurn: true });
  r.advance(500); r.m.segment('Partial'); r.m.quiet();
  r.advance(2000); r.m.turnStart({ turnId: 't1', speechId: id('cd34', 'One two'), isNewTurn: false });
  r.advance(12000); r.m.segment('Final'); r.m.startedTalking(); r.m.finishedGenerating();
  assert.equal(r.warns('slow_turn')[0]?.elapsedMs, 12000);
});

test('slow_turn: the user\'s input after a turn the server began is a new judged turn, whatever isNewTurn says', () => {
  const r = rig();
  r.m.turnStart({ turnId: 't0', speechId: 'ab12-wake-up', isNewTurn: true });          // a check-in
  r.m.segment('Are you still there?'); r.advance(500); r.m.startedTalking(); r.m.finishedGenerating();
  r.advance(15000);
  r.m.turnStart({ turnId: 't1', speechId: id('cd34'), isNewTurn: false });
  r.advance(400); r.m.segment('Sure thing'); r.advance(400); r.m.startedTalking(); r.m.finishedGenerating();
  assert.equal(r.warns('slow_turn').length, 0);
  assert.deepEqual(timingsOf(r).map((x) => [x.turnId, x.origin, x.startedTalkingMs]), [['t0', 'turn_start', 500], ['t1', 'turn_start', 800]]);
});

test('slow_turn: new input after a reply that already played is a new turn even when reported as a continuation', () => {
  const r = rig();
  spoken(r, 't1', { words: 'First question' });
  r.advance(20000);
  r.m.turnStart({ turnId: 't1', speechId: id('zz99', 'Second question'), isNewTurn: false });
  r.advance(11000); r.m.segment('Late'); r.m.startedTalking();
  assert.equal(r.warns('slow_turn')[0]?.elapsedMs, 11000);
});

test('slow_turn: text typed while the agent is thinking restarts the wait from the newest send', () => {
  const r = rig();
  r.m.sent(); r.m.turnStart({ turnId: 't1', speechId: id('s1__', 'First'), isNewTurn: true });
  r.advance(8000); r.m.sent(); r.m.turnStart({ turnId: 't1', speechId: id('s2__', 'First\nSecond'), isNewTurn: false });
  r.advance(4000); r.m.segment('Both answered'); r.m.startedTalking(); r.m.finishedGenerating();
  assert.equal(r.warns('slow_turn').length, 0);
  assert.deepEqual([timingsOf(r)[0].origin, timingsOf(r)[0].startedTalkingMs], ['sent', 4000]);
});

test('slow_turn: speech after a typed send, answered by a later start, is timed from that start and labelled turn_start', () => {
  const r = rig();
  r.m.sent(); r.m.turnStart({ turnId: 't1', speechId: id('s1__', 'Typed'), isNewTurn: true });
  r.advance(8000); r.m.turnStart({ turnId: 't1', speechId: id('s2__', 'Typed and spoken'), isNewTurn: false });
  r.advance(1000); r.m.segment('Both answered'); r.m.startedTalking(); r.m.finishedGenerating();
  assert.equal(r.warns('slow_turn').length, 0);
  assert.deepEqual([timingsOf(r)[0].origin, timingsOf(r)[0].startedTalkingMs], ['turn_start', 1000]);
});

test('slow_turn: a duplicate frame while the reply plays does not take a send made since', () => {
  const r = rig();
  r.m.turnStart({ turnId: 't1', speechId: id('ab12', 'Hi'), isNewTurn: true });
  r.advance(800); r.m.segment('Hello'); r.m.startedTalking();
  r.advance(1000); r.m.sent();                                                                  // the user types while it plays
  r.advance(100); r.m.turnStart({ turnId: 't1', speechId: id('ab12', 'Hi'), isNewTurn: false });  // a repeat of the frame in flight
  r.advance(4000); r.m.turnStart({ turnId: 't2', speechId: id('cd34', 'My typed question'), isNewTurn: true });
  r.advance(11000); r.m.startedTalking();
  assert.deepEqual([r.warns('slow_turn')[0]?.elapsedMs, r.m._turn.origin], [15100, 'sent'], 'the typed question is still timed from its send');
});

test('without a speech id, isNewTurn decides, as before', () => {
  const r = rig();
  r.m.sent(); r.m.turnStart({ turnId: 't1', isNewTurn: true });
  r.advance(8000); r.m.turnStart({ turnId: 't1', isNewTurn: false });          // a continuation: one turn
  r.advance(4000); r.m.segment('Answer'); r.m.startedTalking(); r.m.finishedGenerating();
  assert.deepEqual([timingsOf(r).length, timingsOf(r)[0].origin, r.warns('slow_turn')[0]?.elapsedMs], [1, 'sent', 12000]);
  r.m.turnStart({ turnId: 't2', isNewTurn: true });                            // judged only when sent
  r.advance(30000); r.m.startedTalking();
  assert.equal(r.warns('slow_turn').length, 1);
});

test('a reconnect drops a pending send and the ids it replaced', () => {
  const r = rig();
  r.m.turnStart({ turnId: 't1', speechId: id('ab12', 'One'), isNewTurn: true });
  r.m.turnStart({ turnId: 't2', speechId: id('cd34', 'Two'), isNewTurn: true });
  r.m.sent(); r.m.reset(); r.advance(500);
  assert.equal(r.m._retired.size, 0);
  r.m.turnStart({ turnId: 't3', speechId: 'ab12-wake-up', isNewTurn: true });
  r.advance(30000); r.m.startedTalking();
  assert.equal(r.warns('slow_turn').length, 0);
  assert.equal(r.m._turn.origin, 'turn_start');
});

test('the list of replaced speech ids stays bounded', () => {
  const r = rig();
  for (let i = 0; i < 300; i++) r.m.turnStart({ turnId: `t${i}`, speechId: id(`n${i}`, `w${i}`), isNewTurn: true });
  assert.ok(r.m._retired.size <= 64, String(r.m._retired.size));
  assert.ok(r.m._retired.has('n298-transcript-w298') && !r.m._retired.has('n0-transcript-w0'));
});

test('a late start for a part the monitor already replaced is ignored', () => {
  const r = rig();
  r.m.turnStart({ turnId: 't1', speechId: id('p0__', 'what is'), isNewTurn: false });
  r.advance(1000); r.m.turnStart({ turnId: 't1', speechId: id('p1__', 'what is a webinar'), isNewTurn: false });
  r.advance(500); r.m.turnStart({ turnId: 't1', speechId: id('p0__', 'what is'), isNewTurn: false });     // out of order
  r.advance(500); r.m.segment('A webinar is a talk'); r.m.startedTalking(); r.m.finishedGenerating(id('p1__', 'what is a webinar'));
  assert.deepEqual([timingsOf(r).length, timingsOf(r)[0].startedTalkingMs, [...r.m._turn.speechIds][0]], [1, 1000, id('p1__', 'what is a webinar')]);
});

test('a server check-in that follows a user turn cannot close it or join its speech ids', () => {
  const r = rig();
  r.m.turnStart({ turnId: 't1', speechId: id('ab12', 'Hi'), isNewTurn: true });
  r.advance(100); r.m.speechId('wxyz-wake-up'); r.m.finishedGenerating('wxyz-wake-up');     // generatingSpeech and finish of the check-in
  assert.equal(timingsOf(r).length, 0);
  assert.equal(r.m._turn.speechIds.size, 1);
  r.advance(900); r.m.segment('Hello'); r.m.startedTalking(); r.m.finishedGenerating(id('ab12', 'Hi'));
  assert.deepEqual([timingsOf(r).length, timingsOf(r)[0].startedTalkingMs], [1, 1000]);
  r.m.turnStart({ turnId: 't2', speechId: 'wxyz-wake-up', isNewTurn: true });                // a check-in that does start a turn keeps its id
  r.m.speechId('wxyz-wake-up');
  assert.equal(r.m._turn.speechIds.size, 1);
});

test('slow_turn: a pushed server message that plays while a user turn never talked is not blamed on that turn', () => {
  const r = rig();
  r.m.turnStart({ turnId: 't1', speechId: id('ab12', 'Do the long task'), isNewTurn: true });      // the reply never came
  r.advance(40000); r.m.speechId('m-17-external'); r.m.startedTalking();
  assert.equal(r.warns('slow_turn').length, 0);
  // A user turn that already talked is left alone.
  const talked = rig();
  talked.m.turnStart({ turnId: 't1', speechId: id('ab12', 'Hi'), isNewTurn: true });
  talked.advance(500); talked.m.startedTalking(); talked.m.speechId('m-17-external');
  assert.equal(talked.m._turn.quiet, false);
});

test('a finish frame for a speech id that is not in the turn does not close it', () => {
  const r = rig();
  r.m.turnStart({ turnId: 't1', speechId: id('ab12', 'Hi'), isNewTurn: true });
  r.advance(100); r.m.finishedGenerating('wxyz-wake-up');
  assert.equal(timingsOf(r).length, 0);
  r.advance(900); r.m.segment('Hello'); r.m.startedTalking(); r.m.finishedGenerating(id('ab12', 'Hi'));
  assert.deepEqual([timingsOf(r).length, timingsOf(r)[0].startedTalkingMs], [1, 1000]);
});

test('tool_heavy_turn: one warning when the count reaches the limit, counted per turn', () => {
  const r = rig({ toolHeavyLimit: 3 });
  turn(r);
  for (let i = 0; i < 6; i++) r.m.toolCall();
  assert.equal(r.warns('tool_heavy_turn').length, 1);
  assert.deepEqual([r.warns('tool_heavy_turn')[0].count, r.warns('tool_heavy_turn')[0].limit], [3, 3]);
  r.m.turnStart({ turnId: 't2', speechId: 's2', isNewTurn: true });
  for (let i = 0; i < 2; i++) r.m.toolCall();
  assert.equal(r.warns('tool_heavy_turn').length, 1, 'the count starts over');
  assert.equal(rig({ toolHeavyLimit: 0 }).m.toolCall(), undefined);
});

test('a repeated agent_start_speech frame for a turn in flight does not restart it', () => {
  const r = rig();
  turn(r); r.m.toolCall();
  r.m.turnStart({ turnId: 't1', speechId: 's1', isNewTurn: false });          // the same frame again
  r.m.segment('Hello there friend'); r.m.finishedGenerating();
  assert.equal(timingsOf(r).length, 1);
  assert.equal(timingsOf(r)[0].toolCalls, 1);
});

test('turnTimings: offsets from the send time, null for what did not happen, once per turn', () => {
  const r = rig();
  turn(r);
  r.advance(700); r.m.segment('Hello there friend');
  r.advance(400); r.m.speechChunk();
  r.advance(300); r.m.startedTalking();
  r.advance(900); r.m.finishedGenerating(); r.m.finishedGenerating();
  const timings = r.out.filter((e) => e.name === 'turnTimings');
  assert.equal(timings.length, 1);
  assert.deepEqual({ ...timings[0], name: undefined }, {
    name: undefined, turnId: 't1', origin: 'sent', firstSegmentMs: 700, firstSpeechChunkMs: 1100, startedTalkingMs: 1400, finishedMs: 2300, toolCalls: 0,
  });
  const silent = rig(); turn(silent, { send: false }); silent.m.finishedGenerating();
  const [t] = silent.out.filter((e) => e.name === 'turnTimings');
  assert.deepEqual([t.origin, t.firstSegmentMs, t.startedTalkingMs], ['turn_start', null, null]);
});

test('timings and warnings carry no reply text', () => {
  const r = rig();
  turn(r); r.m.segment('SECRET-REPLY-TEXT here we go'); r.m.finishedGenerating(); r.advance(3000); r.fire();
  assert.equal(JSON.stringify(r.out).includes('SECRET'), false);
});

test('config_language_differs: once, only when both languages are known and differ', () => {
  const r = rig();
  r.m.configReady({ languageCode: 'en', asr: { language: 'he' } });
  r.m.configReady({ languageCode: 'en', asr: { language: 'he' } });
  assert.equal(r.warns('config_language_differs').length, 1);
  assert.deepEqual([r.warns('config_language_differs')[0].languageCode, r.warns('config_language_differs')[0].asrLanguage], ['en', 'he']);
  for (const cc of [{ languageCode: 'he', asr: { language: 'iw' } }, { languageCode: 'en' }, { asr: { language: 'he' } }, { languageCode: 'zz', asr: { language: 'he' } }, null, undefined]) {
    const q = rig(); q.m.configReady(cc);
    assert.equal(q.warns('config_language_differs').length, 0, JSON.stringify(cc));
  }
});

test('reply_language_differs_from_config: a Hebrew reply on an English session warns once; es vs en, short and interrupted replies do not', () => {
  const r = rig();
  r.m.configReady({ languageCode: 'en', asr: { language: 'en' } });
  for (let i = 0; i < 2; i++) { turn(r); r.m.segment('שלום, אני העוזר שלך היום'); r.m.startedTalking(); r.m.finishedGenerating(); }
  assert.equal(r.warns('reply_language_differs_from_config').length, 1);
  const w = r.warns('reply_language_differs_from_config')[0];
  assert.deepEqual([w.replyScript, w.languageScript], ['Hebrew', 'Latin']);

  const cases = [
    ['es on en', { languageCode: 'en' }, 'Hola, bienvenido a nuestra tienda', false],
    ['short', { languageCode: 'en' }, 'שלום', false],
    ['no language', {}, 'שלום, אני העוזר שלך היום', false],
    ['interrupted', { languageCode: 'en' }, 'שלום, אני העוזר שלך היום', true],
  ];
  for (const [name, cc, text, quiet] of cases) {
    const q = rig(); q.m.configReady(cc); turn(q); q.m.segment(text); if (quiet) q.m.quiet(); q.m.finishedGenerating();
    assert.equal(q.warns('reply_language_differs_from_config').length, 0, name);
  }
});

// ─────────────────────────── session replay ───────────────────────────

const CONV_KS = 'djJ8' + Buffer.from('v2|123|geniegpcid:1222').toString('base64url');
async function connected(cfg = {}, scriptOpts = {}) {
  FakeRTCPeerConnection.reset();
  const socket = new FakeSocket();
  const session = new KalturaAvatarSession({
    token: CONV_KS, srsBaseUrl: 'https://srs.example', turnServerUrl: 'turn.example.com',
    videoEl: new FakeVideoEl({ autoCanPlay: true }), socketFactory: () => socket, rtcConstructor: FakeRTCPeerConnection,
    fetch: async () => ({ ok: true, status: 201, text: async () => 'v=0\r\nanswer\r\n', headers: { get: () => 'https://srs/whep/resource/1' } }),
    getUserMedia: fakeGetUserMedia(), mediaStreamConstructor: FakeMediaStreamCtor, networkAware: false, ...cfg,
  });
  scriptHappyPath(socket, scriptOpts);
  const warnings = [];
  const timings = [];
  session.on('warning', (w) => warnings.push(w));
  session.on('turnTimings', (t) => timings.push(t));
  await session.connect();
  return { session, socket, warnings, timings };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const codes = (warnings) => warnings.map((w) => w.code).filter((c) => c === 'speech_not_started');
const reply = (socket, text = 'Happy to help with that today') => {
  socket.server('agent_start_speech', { turnId: 'T1', speechId: 'sp1', isNewTurn: true });
  socket.server('agent_raw_text', { speechId: 'sp1', delta: JSON.stringify({ type: 'avatar', content: text }) });
};

test('session: the incident order (reply text, no audio) gives one speech_not_started', async () => {
  const { socket, warnings, timings } = await connected({ speechStartGraceMs: 30 });
  reply(socket);
  socket.server('agent_end_turn', { turnId: 'T1', speechId: 'sp1' });
  socket.server('stvFinishedGenerating', { speechId: 'sp1' });
  await sleep(80);
  assert.equal(codes(warnings).length, 1);
  assert.equal(warnings.find((w) => w.code === 'speech_not_started').turnId, 'T1');
  assert.equal(timings.length, 1);
});

test('session: the healthy order gives no warning', async () => {
  const { socket, warnings } = await connected({ speechStartGraceMs: 30 });
  reply(socket);
  socket.server('stvSpeechChunk', { speechId: 'sp1', text: 'Happy to help', durationMs: 900 });
  socket.server('stvStartedTalking', {});
  socket.server('stvFinishedGenerating', { speechId: 'sp1' });
  socket.server('stvFinishedTalking', { agentContent: 'Happy to help' });
  await sleep(80);
  assert.deepEqual(codes(warnings), []);
});

test('session: interrupt, pause and disconnect stay quiet', async () => {
  const a = await connected({ speechStartGraceMs: 30 });
  reply(a.socket); a.socket.server('agentInterrupted', {}); a.socket.server('stvFinishedGenerating', { speechId: 'sp1' });
  await sleep(80);
  assert.deepEqual(codes(a.warnings), [], 'interrupt');

  const b = await connected({ speechStartGraceMs: 30 });
  reply(b.socket); b.socket.server('stvFinishedGenerating', { speechId: 'sp1' }); b.session.pause();
  await sleep(80);
  assert.deepEqual(codes(b.warnings), [], 'pause');

  const c = await connected({ speechStartGraceMs: 30 });
  reply(c.socket); c.socket.server('stvFinishedGenerating', { speechId: 'sp1' }); await c.session.disconnect();
  await sleep(80);
  assert.deepEqual(codes(c.warnings), [], 'disconnect');
});

test('session: a silent opening and a server check-in stay quiet', async () => {
  const a = await connected({ speechStartGraceMs: 30 });
  const opening = 'abcd-approved-permissions';
  a.socket.server('agent_start_speech', { turnId: 'T0', speechId: opening, isNewTurn: true });
  a.socket.server('stvSpeechChunk', { speechId: opening, text: '-', durationMs: 0 });
  a.socket.server('stvFinishedGenerating', { speechId: opening });
  await sleep(80);
  assert.deepEqual(codes(a.warnings), []);
});

// Replays what the server sends, with the clock under the test's control: the monitor reads Date.now.
const frame = (socket, ev, payload = {}) => socket.server(ev, payload);
const wordsId = (nonce, words) => `${nonce}-transcript-${words}`;
const tapId = (nonce, words) => `${nonce}-tap-to-talk-${words}`;
/** One reply to the user's words, in the order captured on prod. */
function userReply(socket, { nonce, words, isNewTurn = true, turnId = 'T1', text = 'Sure thing.' }) {
  const speechId = wordsId(nonce, words);
  frame(socket, 'agent_start_speech', { turnId, speechId, isNewTurn });
  frame(socket, 'generatingSpeech', { speechId, text });
  frame(socket, 'agentTurnToTalk', { userTranscription: words });
  frame(socket, 'stvStartedTalking');
  frame(socket, 'stvFinishedGenerating', { speechId });
  frame(socket, 'stvFinishedTalking', { agentContent: text });
  return speechId;
}
function openingFrames(socket) {
  const opening = 'abcd-approved-permissions';
  frame(socket, 'generatingSpeech', { speechId: opening, text: 'Hello there.' });
  frame(socket, 'agentTurnToTalk', { userTranscription: '' });
  frame(socket, 'stvStartedTalking');
  frame(socket, 'stvFinishedGenerating', { speechId: opening });
  frame(socket, 'stvFinishedTalking', { agentContent: 'Hello there.' });
}
/** Connect with the real clock (connect() polls it), then freeze Date.now for the replay. */
async function withClock(setup, fn) {
  const ctx = await setup();
  let now = 1_000_000;
  const m = mock.method(Date, 'now', () => now);
  try { return await fn({ ...ctx, advance: (ms) => { now += ms; } }); } finally { m.mock.restore(); }
}
const slow = (warnings) => warnings.filter((w) => w.code === 'slow_turn');

test('session: spoken turns after an opening are timed from their own start, not from the opening', async () => {
  await withClock(() => connected(), async ({ advance, socket, warnings, timings }) => {
    openingFrames(socket);
    for (const [n, words, isNewTurn] of [[1, 'What can you do?', false], [2, 'Tell me more.', true]]) {
      advance(14000);                              // the user listens, then speaks
      frame(socket, 'userStartedTalking');
      advance(2000);
      frame(socket, 'agent_start_speech', { turnId: `T${n}`, speechId: wordsId(`n${n}`, words), isNewTurn });
      advance(800);
      frame(socket, 'generatingSpeech', { speechId: wordsId(`n${n}`, words), text: 'Sure.' });
      frame(socket, 'agentTurnToTalk', { userTranscription: words });
      advance(15); frame(socket, 'stvStartedTalking');
      frame(socket, 'stvFinishedGenerating', { speechId: wordsId(`n${n}`, words) });
      frame(socket, 'stvFinishedTalking', { agentContent: 'Sure.' });
    }
    assert.deepEqual(slow(warnings), []);
    assert.deepEqual(timings.map((x) => [x.origin, x.startedTalkingMs]), [['turn_start', 815], ['turn_start', 815]]);
  });
});

test('session: a spoken reply that is slow to start is flagged once, from its own start', async () => {
  await withClock(() => connected(), async ({ advance, socket, warnings }) => {
    frame(socket, 'userStartedTalking');
    advance(5000);
    frame(socket, 'agent_start_speech', { turnId: 'T1', speechId: wordsId('n1', 'What?'), isNewTurn: false });
    advance(11000);
    frame(socket, 'generatingSpeech', { speechId: wordsId('n1', 'What?'), text: 'Sure.' });
    frame(socket, 'agentTurnToTalk', { userTranscription: 'What?' });
    frame(socket, 'stvStartedTalking');
    const [w] = slow(warnings);
    assert.deepEqual([slow(warnings).length, w.turnId, w.elapsedMs], [1, 'T1', 11000]);
  });
});

test('session: a long question that reaches the server in parts is timed from the last part, and a stale finish is ignored', async () => {
  await withClock(() => connected(), async ({ advance, socket, warnings, timings }) => {
    frame(socket, 'userStartedTalking');
    let words = 'I would like to understand';
    for (const gap of [3000, 2500, 3900, 1000, 5600]) {
      advance(gap); words += ' and more';
      frame(socket, 'agent_start_speech', { turnId: 'T1', speechId: wordsId(`n${gap}`, words), isNewTurn: false });
    }
    advance(600); frame(socket, 'generatingSpeech', { speechId: wordsId('n5600', words), text: 'Sure.' });
    frame(socket, 'stvFinishedGenerating', { speechId: wordsId('n3000', 'I would like to understand and more') });   // a superseded part
    assert.equal(timings.length, 0, 'the stale finish is ignored');
    advance(300); frame(socket, 'agentTurnToTalk', { userTranscription: words }); frame(socket, 'stvStartedTalking');
    frame(socket, 'stvFinishedGenerating', { speechId: wordsId('n5600', words) });
    assert.deepEqual(slow(warnings), []);
    assert.deepEqual(timings.map((x) => [x.origin, x.startedTalkingMs]), [['turn_start', 900]]);
  });
});

test('session: a typed turn is timed from the send, and the server echo of userStartedTalking keeps it', async () => {
  await withClock(() => connected(), async ({ advance, session, socket, warnings, timings }) => {
    openingFrames(socket);                                     // typed text is held until the opening ends
    await session.speak('Hello there');
    advance(60); frame(socket, 'userStartedTalking');          // the echo of the speech-start marker
    advance(40); frame(socket, 'agent_start_speech', { turnId: 'T1', speechId: wordsId('n1', 'Hello there'), isNewTurn: false });
    advance(11000); frame(socket, 'stvStartedTalking');
    assert.deepEqual([slow(warnings).length, slow(warnings)[0].elapsedMs], [1, 11100]);
    frame(socket, 'stvFinishedGenerating', { speechId: wordsId('n1', 'Hello there') });
    assert.equal(timings[0].origin, 'sent');
  });
});

test('session: a send that got no reply does not date the speech that follows it', async () => {
  await withClock(() => connected(), async ({ advance, session, socket, warnings, timings }) => {
    openingFrames(socket);                                     // typed text is held until the opening ends
    await session.speak('Anyone there?');                       // never answered
    advance(60000); frame(socket, 'userStartedTalking');
    advance(2000); frame(socket, 'agent_start_speech', { turnId: 'T2', speechId: wordsId('n2', 'Hi'), isNewTurn: true });
    advance(800); frame(socket, 'stvStartedTalking'); frame(socket, 'stvFinishedGenerating', { speechId: wordsId('n2', 'Hi') });
    assert.deepEqual(slow(warnings), []);
    assert.deepEqual([timings[0].origin, timings[0].startedTalkingMs], ['turn_start', 800]);
  });
});

test('session: tap-to-talk is timed from the release, however long the button was held', async () => {
  await withClock(() => connected({}, { clientConfig: { isTapToTalk: true, interruptionsEnabled: true } }), async ({ advance, session, socket, warnings, timings }) => {
    session.startTapToTalk();
    advance(25000); frame(socket, 'userStartedTalking');
    advance(500); session.endTapToTalk();
    advance(700); frame(socket, 'agent_start_speech', { turnId: 'T1', speechId: tapId('n1', 'What can you do?'), isNewTurn: false });
    advance(300); frame(socket, 'agentTurnToTalk', { userTranscription: 'What can you do?' }); frame(socket, 'stvStartedTalking');
    frame(socket, 'stvFinishedGenerating', { speechId: tapId('n1', 'What can you do?') });
    assert.deepEqual(slow(warnings), []);
    assert.deepEqual([timings[0].origin, timings[0].startedTalkingMs], ['sent', 1000]);
    // And a reply that is slow after the release is flagged from the release.
    session.startTapToTalk(); advance(2000); session.endTapToTalk();
    advance(300); frame(socket, 'agent_start_speech', { turnId: 'T2', speechId: tapId('n2', 'Again?'), isNewTurn: true });
    advance(11000); frame(socket, 'stvStartedTalking');
    assert.equal(slow(warnings)[0].elapsedMs, 11300);
  });
});

test('session: tool calls and text that name another reply do not count for the turn in flight', async () => {
  const { socket, warnings } = await connected({ toolHeavyLimit: 2 });
  frame(socket, 'agent_start_speech', { turnId: 'T1', speechId: wordsId('n1', 'Hi'), isNewTurn: true });
  for (let i = 0; i < 3; i++) frame(socket, 'agent_raw_text', { speechId: 'old1-transcript-H', delta: JSON.stringify({ type: 'tool', content: `fn${i} {"a":${i}}` }) });
  await sleep(10);
  assert.equal(warnings.filter((w) => w.code === 'tool_heavy_turn').length, 0, 'tool calls of a replaced reply');
  for (let i = 0; i < 3; i++) frame(socket, 'agent_raw_text', { speechId: wordsId('n1', 'Hi'), delta: JSON.stringify({ type: 'tool', content: `gn${i} {"a":${i}}` }) });
  await sleep(10);
  assert.equal(warnings.filter((w) => w.code === 'tool_heavy_turn').length, 1, 'tool calls of this reply');
});

test('session: reply text that names another reply does not set the turn\'s first segment', async () => {
  const { socket, timings } = await connected();
  frame(socket, 'agent_start_speech', { turnId: 'T1', speechId: wordsId('n1', 'Hi'), isNewTurn: true });
  frame(socket, 'agent_raw_text', { speechId: 'old1-transcript-H', delta: JSON.stringify({ type: 'avatar', content: 'Text of a replaced reply' }) });
  await sleep(60);
  frame(socket, 'agent_raw_text', { speechId: wordsId('n1', 'Hi'), delta: JSON.stringify({ type: 'avatar', content: 'The real answer' }) });
  frame(socket, 'stvStartedTalking'); frame(socket, 'stvFinishedGenerating', { speechId: wordsId('n1', 'Hi') });
  assert.ok(timings[0].firstSegmentMs >= 50, String(timings[0].firstSegmentMs));
});

test('session: a server check-in after a spoken turn is never judged', async () => {
  await withClock(() => connected(), async ({ advance, socket, warnings }) => {
    userReply(socket, { nonce: 'n1', words: 'Hi' });
    advance(40000);
    frame(socket, 'agent_start_speech', { turnId: 'T2', speechId: 'wxyz-wake-up', isNewTurn: true });
    frame(socket, 'generatingSpeech', { speechId: 'wxyz-wake-up', text: 'Are you still there?' });
    advance(30000); frame(socket, 'stvStartedTalking');
    assert.deepEqual(slow(warnings), []);
  });
});

test('session: config_language_differs fires from the client configuration', async () => {
  const { warnings } = await connected({}, { clientConfig: { languageCode: 'en', asr: { language: 'he', provider: 'kaltura' } } });
  assert.equal(warnings.filter((w) => w.code === 'config_language_differs').length, 1);
});

test('session: tool_heavy_turn counts raw tool segments', async () => {
  const { socket, warnings } = await connected({ toolHeavyLimit: 2 });
  socket.server('agent_start_speech', { turnId: 'T1', speechId: 'sp1', isNewTurn: true });
  for (let i = 0; i < 3; i++) socket.server('agent_raw_text', { delta: JSON.stringify({ type: 'tool', content: `fn${i} {"a":${i}}` }) });
  await sleep(10);
  assert.equal(warnings.filter((w) => w.code === 'tool_heavy_turn').length, 1);
});

test('config_language_differs: a changed configuration warns again, the same one does not', () => {
  const r = rig();
  r.m.configReady({ languageCode: 'he', asr: { language: 'en' } });
  r.m.configReady({ languageCode: 'he', asr: { language: 'en' } });
  assert.equal(r.warns('config_language_differs').length, 1);
  r.m.configReady({ languageCode: 'fr', asr: { language: 'en' } });
  assert.equal(r.warns('config_language_differs').length, 2);
});
