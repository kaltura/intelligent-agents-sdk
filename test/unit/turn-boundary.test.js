/**
 * TurnBoundary: does an `agent_start_speech` begin a new request or continue the one before?
 * The sequences are the ones captured live on production by `scripts/live-verify-turn-state.mjs`, on a fake clock.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TurnBoundary, TURN_QUIET_MS } from '../../src/experience/turn-boundary.js';

function rig() {
  let t = 1000;
  const b = new TurnBoundary({ now: () => t });
  return { b, advance: (ms) => { t += ms; } };
}
const start = (r, speechId, isNewTurn = false) => r.b.start({ speechId, isNewTurn });
/** A reply that is generated, played to its end and finished cleanly. */
const playedReply = (r, id) => {
  start(r, id);
  r.advance(700); r.b.activity(id);
  r.advance(800); r.b.ended(id);
  r.advance(20); r.b.startedTalking();
  r.advance(2000); r.b.finishedTalking();
};

test('the first reply of a session is a new request, whatever the server says', () => {
  const r = rig();
  assert.equal(start(r, 'a1', false), true);
  assert.equal(new TurnBoundary().start({ speechId: 'a1' }), true, 'the default clock works');
});

test('a server that says isNewTurn true is believed', () => {
  const r = rig();
  start(r, 'a1');
  r.advance(100);
  assert.equal(start(r, 'b2', true), true);
});

test('the same command repeated after a reply that played out is a new request, although the server says false', () => {
  const r = rig();
  playedReply(r, 'a1');
  r.advance(3000);
  assert.equal(start(r, 'b2', false), true);
  playedReply(r, 'b2'); r.advance(2000);
  assert.equal(start(r, 'c3', false), true, 'and again, any number of times');
});

test('a reply that finished with no audio is a new request once the user sent something after it', () => {
  const r = rig();
  start(r, 'a1');
  r.advance(900); r.b.ended('a1');
  r.advance(1500); r.b.sent();
  r.advance(100);
  assert.equal(start(r, 'b2', false), true);
});

test('a send made before the previous reply ended does not count: the server replaced it', () => {
  const r = rig();
  start(r, 'a1');
  r.advance(300); r.b.sent();
  r.advance(900); r.b.ended('a1');
  r.advance(100);
  assert.equal(start(r, 'b2', false), false);
});

test('a reply replaced before it finished is continued, with or without a second send', () => {
  const sent = rig();                                 // typed twice a moment apart: the first reply never ended
  start(sent, 'a1'); sent.advance(500); sent.b.activity('a1');
  sent.advance(400); sent.b.sent(); sent.advance(20);
  assert.equal(start(sent, 'b2', false), false);
  const spoken = rig();                               // a spoken request in parts
  start(spoken, 'a1'); spoken.advance(2500);
  assert.equal(start(spoken, 'b2', false), false);
  spoken.advance(3000);
  assert.equal(start(spoken, 'c3', false), false);
});

test('a reply that ended, with no audio and no send after it, is continued until it has been quiet for the window', () => {
  const r = rig();
  start(r, 'a1');
  r.advance(1200); r.b.ended('a1');
  r.advance(TURN_QUIET_MS - 1);
  assert.equal(start(r, 'b2', false), false, 'inside the window: the next part of one spoken request');
  r.b.ended('b2');
  r.advance(TURN_QUIET_MS);
  assert.equal(start(r, 'c3', false), true, 'the window has passed: the user spoke again');
});

test('a reply the user spoke over is continued when the next one adds words to it, and is a new request once it has gone quiet', () => {
  const r = rig();
  const [a1, b2, c3] = ['a1-transcript-Okay so', 'b2-transcript-Okay so I would like', 'c3-transcript-Okay so I would like the next slide'];
  start(r, a1);
  r.advance(900); r.b.ended(a1);
  r.advance(20); r.b.startedTalking();
  r.advance(300); r.b.interrupted();
  r.advance(1); r.b.finishedTalking();                // the early finish that follows an interrupt is not a clean one
  r.advance(1500);
  assert.equal(start(r, b2, false), false);
  r.b.interrupted();
  r.advance(TURN_QUIET_MS + 1);
  assert.equal(start(r, c3, false), true);
});

test('after the user spoke over a reply, other words or the same words again are a new request', () => {
  for (const [next, fresh] of [
    ['b2-transcript-Next slide.', true],                       // the same command again
    ['b2-transcript-Next slide. Next slide.', true],           // handed back with the repeat added
    ['b2-transcript-Next slide, next slide, next slide.', true],   // said twice more
    ['b2-transcript-Go back.', true],                          // other words
    ['b2', true],                                              // an id with no words in it
    ['b2-transcript-Next slide and then the one after', false],   // the request goes on
  ]) {
    const r = rig();
    const a1 = 'a1-transcript-Next slide.';
    start(r, a1);
    r.advance(900); r.b.ended(a1);
    r.advance(20); r.b.startedTalking();
    r.advance(300); r.b.interrupted();
    r.advance(1); r.b.finishedTalking();
    r.advance(1500);
    assert.equal(start(r, next, false), fresh, next);
  }
  // It is new too when the SDK sent something while that reply was being answered.
  const t = rig();
  start(t, 'a1-transcript-Next slide.');
  t.advance(200); t.b.sent();
  t.advance(700); t.b.startedTalking();
  t.advance(300); t.b.interrupted();
  t.advance(1500);
  assert.equal(start(t, 'b2-transcript-Next slide. Next slide.', false), true);
  // Without an interruption the reply in flight is still the same request.
  const r = rig();
  start(r, 'a1-transcript-Next slide.');
  r.advance(900);
  assert.equal(start(r, 'b2-transcript-Next slide.', false), false);
});

test('a command said again before the first answer was spoken is a new request, unless the SDK sent the repeat', () => {
  for (const [next, sent, fresh] of [
    ['b2-transcript-Next slide. Next slide.', false, true],
    ['b2-transcript-Next slide, next slide, next slide.', false, true],
    ['b2-transcript-Okay next slide. Next slide.', false, false],      // not the words of the reply before
    ['b2-transcript-Next slide and the one after', false, false],      // the request goes on
    ['b2-transcript-Next slide. Next slide.', true, false],            // a second send that replaced the reply
  ]) {
    const r = rig();
    r.b.sent();                      // the first command may have been typed
    r.advance(200); start(r, 'a1-transcript-Next slide.');
    r.advance(900);
    if (sent) r.b.sent();
    r.advance(300);
    assert.equal(start(r, next, false), fresh, `${next} sent=${sent}`);
  }
});

test('a repeated frame with the id of the reply in flight changes nothing', () => {
  const r = rig();
  playedReply(r, 'a1');
  assert.equal(start(r, 'b2', false), true);
  assert.equal(start(r, 'b2', false), false, 'the same frame again is not a second request');
  assert.equal(start(r, 'b2', true), false, 'not even with the flag set');
  r.advance(100); r.b.ended('b2'); r.advance(10); r.b.startedTalking(); r.advance(500); r.b.finishedTalking();
  assert.equal(start(r, 'c3', false), true, 'and the reply it belongs to still counts as played out');
});

test('frames for a reply that is no longer the one in flight are ignored', () => {
  const r = rig();
  start(r, 'a1');
  r.advance(100);
  start(r, 'b2');
  r.advance(100); r.b.activity('a1'); r.b.ended('a1');            // late frames of the replaced reply
  r.advance(TURN_QUIET_MS - 500);
  assert.equal(start(r, 'c3', false), false, 'b2 started 100 ms before the late frames and is not yet quiet; a1 did not matter');
  r.b.ended(undefined); r.b.activity(undefined);                    // frames with no id say nothing
  r.advance(TURN_QUIET_MS);
  assert.equal(start(r, 'd4', false), true);
});

test('an end of audio before any audio began, or before any reply, is ignored', () => {
  const r = rig();
  r.b.finishedTalking(); r.b.startedTalking(); r.b.interrupted(); r.b.ended('a1'); r.b.activity('a1');   // the opening, before any reply
  assert.equal(start(r, 'a1', false), true);
  r.advance(100); r.b.finishedTalking();                                // no audio began for this reply
  r.advance(100);
  assert.equal(start(r, 'b2', false), false, 'a finish with no audio is not a played-out reply');
});

test('a start with no speech id still works', () => {
  const r = rig();
  assert.equal(r.b.start({}), true);
  r.advance(500);
  assert.equal(r.b.start({ isNewTurn: false }), false);
  r.advance(TURN_QUIET_MS);
  assert.equal(r.b.start({}), true);
});

test('a reconnect forgets the previous reply and the send', () => {
  const r = rig();
  start(r, 'a1'); r.advance(500); r.b.ended('a1'); r.b.sent();
  r.b.reset();
  r.advance(100);
  assert.equal(start(r, 'b2', false), true, 'no previous reply: new');
  r.advance(900); r.b.ended('b2');
  r.advance(100);
  assert.equal(start(r, 'c3', false), false, 'the send from before the reset does not count');
});

test('captured live: twelve typed commands in a row are twelve requests, a long spoken request in parts is one', () => {
  const typed = rig();
  const flags = [];
  for (let i = 0; i < 12; i++) { typed.advance(3000); typed.b.sent(); flags.push(start(typed, `t${i}`, false)); typed.advance(900); typed.b.ended(`t${i}`); typed.advance(20); typed.b.startedTalking(); typed.advance(2000); typed.b.finishedTalking(); }
  assert.deepEqual(flags, Array(12).fill(true));
  const parts = rig();
  assert.equal(start(parts, 'p0', false), true);
  for (const [gap, id] of [[2500, 'p1'], [3900, 'p2'], [1000, 'p3'], [5600, 'p4'], [1300, 'p5']]) { parts.advance(gap); assert.equal(start(parts, id, false), false, id); }
});

test('a send in the very millisecond the reply ended still counts as made after it', () => {
  const r = rig();
  start(r, 'a1');
  r.advance(900); r.b.ended('a1'); r.b.sent();
  assert.equal(start(r, 'b2', false), true);
});

test('the end of another reply does not mark this one as ended', () => {
  const r = rig();
  start(r, 'a1');
  r.advance(900); r.b.ended('zzzz');
  r.advance(100); r.b.sent();
  r.advance(100);
  assert.equal(start(r, 'b2', false), false, 'a1 never ended, so a send does not make b2 a new request');
});

test('a frame of another reply does not keep this one from going quiet', () => {
  const r = rig();
  start(r, 'a1');
  r.advance(TURN_QUIET_MS - 100); r.b.activity('zzzz');
  r.advance(200);
  assert.equal(start(r, 'b2', false), true);
});

test('a send from before a reconnect cannot make the first reply after it a new request', () => {
  const r = rig();
  r.b.sent(); r.b.reset();
  start(r, 'a1'); r.b.ended('a1');                    // all in the same millisecond
  assert.equal(start(r, 'b2', false), false);
});

test('a speech id that is not a string is treated as no id, and never throws', () => {
  const r = rig();
  assert.equal(r.b.start({ speechId: 123 }), true);
  r.advance(500);
  assert.equal(r.b.start({ speechId: { a: 1 }, isNewTurn: false }), false);
  assert.doesNotThrow(() => { r.b.activity(123); r.b.ended(null); r.b.activity(''); });
  assert.equal(r.b.start({ speechId: '' }), false, 'an empty id is no id');
});

test('the quiet window is the 20 s the docs promise', () => {
  assert.equal(TURN_QUIET_MS, 20000);
});

test('quietMs sets the window; a missing, low or invalid value falls back to the default', () => {
  const at = (opts, gap) => {
    let t = 1000;
    const b = new TurnBoundary({ now: () => t, ...opts });
    b.start({ speechId: 'a-1' });
    t += gap;
    return b.start({ speechId: 'b-2', isNewTurn: false });
  };
  assert.equal(at({ quietMs: 5000 }, 4999), false);
  assert.equal(at({ quietMs: 5000 }, 5000), true);
  assert.equal(at({ quietMs: 60000 }, TURN_QUIET_MS + 1), false, 'a longer window holds');
  assert.equal(at({ quietMs: Infinity }, 10 * 60 * 1000), false, 'Infinity: the quiet rule is off');
  for (const quietMs of [undefined, 999, 0, -5, -Infinity, NaN, '5000', null]) {
    assert.equal(at({ quietMs }, TURN_QUIET_MS - 1), false, `${quietMs}: default window`);
    assert.equal(at({ quietMs }, TURN_QUIET_MS), true, `${quietMs}: default window`);
  }
});

test('a reply with nothing to say is done when it ends, so a command repeated by voice is a new request', () => {
  const r = rig();
  start(r, 'a1');
  r.advance(800); r.b.segment('a1', 'tool'); r.b.segment('a1', 'text');
  r.advance(100); r.b.ended('a1');
  r.advance(5000);
  assert.equal(start(r, 'b2', false), true, 'no send, no audio, server says false');
});

test('a reply that has speech is not done when it ends: it is continued until it plays', () => {
  for (const say of [(r) => r.b.segment('a1', 'avatar'), (r) => r.b.speech('a1')]) {
    const r = rig();
    start(r, 'a1');
    r.advance(500); say(r); r.b.segment('a1', 'text');
    r.advance(100); r.b.ended('a1');
    r.advance(100);
    assert.equal(start(r, 'b2', false), false);
  }
});

test('speech that ends without ever starting closes a finished reply', () => {
  const r = rig();
  start(r, 'a1');
  r.advance(500); r.b.speech('a1'); r.b.ended('a1');
  r.advance(100); r.b.finishedTalking();
  r.advance(3000);
  assert.equal(start(r, 'b2', false), true);
});

test('a reply that failed is done: the next one is a new request', () => {
  const r = rig();
  start(r, 'a1');
  r.advance(500); r.b.failed('zz');
  assert.equal(start(r, 'b2', false), false, 'another reply failed, not this one');
  r.advance(500); r.b.failed('b2');
  assert.equal(start(r, 'c3', false), true);
});

test('words added after a silent reply keep the calls already made; the same words again do not', () => {
  const run = (first, second, between) => {
    const b = new TurnBoundary({ now: () => 1000 });
    b.start({ speechId: 'a1-' + first });
    b.segment('a1-' + first, 'tool');
    b.ended('a1-' + first);
    between?.(b);
    assert.equal(b.start({ speechId: 'a2-' + second }), true, 'a new request either way');
    return b.keepCalls;
  };
  assert.equal(run('transcript-Add apples.', 'transcript-Add apples. And add pears.'), true);
  assert.equal(run('transcript-Next slide.', 'transcript-Next slide. next slide'), false);
  assert.equal(run('transcript-Next slide. Next slide.', 'transcript-Next slide. Next slide. Next slide.'), false);
  assert.equal(run('transcript-次のスライド。', 'transcript-次のスライド。次のスライド。'), false);
  assert.equal(run('transcript-りんごを追加。', 'transcript-りんごを追加。梨も。'), true);
  assert.equal(run('transcript-Next slide.', 'transcript-Next slide.'), false, 'the same words sent again');
  assert.equal(run('transcript-Next slide.', 'transcript-Show pricing.'), false, 'not the same request growing');
  assert.equal(run('transcript-Add apples.', 'transcript-Add apples. And add pears.', (b) => b.sent()), false, 'the app sent it');
  assert.equal(run('wake-up', 'transcript-wake up now'), false, 'no words to grow from');
});

test('only a silent reply keeps its calls: one that played out does not', () => {
  const b = new TurnBoundary({ now: () => 1000 });
  b.start({ speechId: 'a1-transcript-Add apples.' });
  b.startedTalking();
  b.finishedTalking();
  b.start({ speechId: 'a2-transcript-Add apples. And add pears.' });
  assert.equal(b.keepCalls, false);
});

test('quietFor: since the last frame of the last reply, or since the start when there was none; a reconnect does not start it over', () => {
  const r = rig();
  r.advance(4000);
  assert.equal(r.b.quietFor(), 4000, 'no reply yet: since the start');
  r.b.reset(); r.advance(1000);
  assert.equal(r.b.quietFor(), 5000, 'a reconnect before any reply');
  start(r, 'a1'); r.advance(700); r.b.activity('a1'); r.advance(1500);
  assert.equal(r.b.quietFor(), 1500);
  r.advance(60000); r.b.reset(); r.advance(2500);
  assert.equal(r.b.quietFor(), 64000, 'after a reconnect: still since that reply');
  r.b.reset();
  assert.equal(r.b.quietFor(), 64000, 'and after a second one');
});
