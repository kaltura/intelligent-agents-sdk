/**
 * Per-turn state starts over for every new request, and only then.
 *
 * A real `KalturaAvatarSession` on a fake socket and a clock the test controls, fed the frame sequences captured live by
 * `scripts/live-verify-turn-state.mjs`. The server's `isNewTurn` is `false` for a command the user repeats, and `true`
 * for a long spoken request that arrives in parts, so nothing here follows it: the session decides from what the frames
 * show of the previous reply (see src/experience/turn-boundary.js).
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { ExperienceRenderer } from '../../src/experience/genui/renderer.js';
import { Presenter } from '../../src/experience/presenter.js';
import { SiteNavigator } from '../../src/experience/site-nav.js';
import { TURN_QUIET_MS } from '../../src/experience/turn-boundary.js';
import { REPEAT_PAUSE_MS } from '../../src/experience/repeat-guard.js';
import { withUserGesture } from '../fakes/gesture.js';
import { SILENT_OPENING, SILENT_OPENING_LABEL } from '../../src/core/opening.js';
import { scriptHappyPath } from '../fakes/socket.js';
import { newAvatarSession } from '../fakes/avatar-session.js';

/** Connect with the real clock (connect() polls it), then freeze Date.now. */
async function live(cfg = {}, script = {}) {
  const { session, socket } = newAvatarSession({ cfg });
  scriptHappyPath(socket, script);
  await session.connect();
  let now = 5_000_000;
  const clock = mock.method(Date, 'now', () => now);
  const starts = [];
  session.on('turnStart', (p) => starts.push(p));
  return { session, socket, starts, advance: (ms) => { now += ms; }, done: async () => { clock.mock.restore(); await session.disconnect(); } };
}
const id = (nonce, words = 'Next slide.') => `${nonce}-transcript-${words}`;
const call = (socket, speechId, text = 'next_slide {}') => socket.server('agent_raw_text', { speechId, delta: JSON.stringify({ type: 'tool', content: text }) });
const begin = (socket, speechId, isNewTurn = false) => socket.server('agent_start_speech', { turnId: 'T', speechId, isNewTurn });
const finish = (socket, speechId) => { socket.server('agent_end_turn', { speechId, turnId: 'T' }); socket.server('stvFinishedGenerating', { speechId }); };
/** A reply that is generated, spoken and played to its end. */
function played(socket, advance, speechId, { text = 'next_slide {}', isNewTurn = false } = {}) {
  begin(socket, speechId, isNewTurn);
  advance(600); call(socket, speechId, text);
  advance(800); finish(socket, speechId);
  socket.server('stvStartedTalking', {});
  advance(2500); socket.server('stvFinishedTalking', { agentContent: 'Sure thing.' });
  advance(3000);
}
/** The opening, so typed text is not held behind it. */
function opening(socket) {
  socket.server('generatingSpeech', { speechId: 'abcd-approved-permissions', text: 'Hello.' });
  socket.server('agentTurnToTalk', { userTranscription: '' });
  socket.server('stvStartedTalking', {});
  socket.server('stvFinishedTalking', { agentContent: 'Hello.' });
}

test('a command the user repeats fires again, although the server says isNewTurn false every time', async () => {
  const { session, socket, starts, advance, done } = await live();
  const fired = [];
  session.onToolCall('next_slide', (a) => fired.push(a));
  for (const n of ['a1', 'b2', 'c3']) played(socket, advance, id(n));
  assert.equal(fired.length, 3);
  assert.deepEqual(starts.map((s) => [s.isNewTurn, s.serverIsNewTurn]), [[true, false], [true, false], [true, false]]);
  await done();
});

test('a repeat with different arguments, then the first one again, fires every time', async () => {
  const { session, socket, advance, done } = await live();
  const fired = [];
  session.onToolCall('goto_slide', (a) => fired.push(a.slide_num));
  for (const [n, slide] of [['a1', 2], ['b2', 3], ['c3', 2]]) played(socket, advance, id(n, `Go to slide ${slide}.`), { text: `goto_slide {"slide_num": ${slide}}` });
  assert.deepEqual(fired, [2, 3, 2]);
  await done();
});

test('a reply that finished with no audio, then typed text, then the same command: fires again', async () => {
  const { session, socket, advance, done } = await live();
  opening(socket);
  const fired = [];
  session.onToolCall('next_slide', (a) => fired.push(a));
  begin(socket, id('a1'), false); advance(600); call(socket, id('a1')); advance(800); finish(socket, id('a1'));   // silent reply
  advance(1500); await session.speak('Next slide.'); advance(300);
  begin(socket, id('b2'), false); advance(600); call(socket, id('b2'));
  assert.equal(fired.length, 2);
  await done();
});

test('a reply that is replaced before it finishes is the same request: the same call does not fire twice', async () => {
  const { session, socket, starts, advance, done } = await live();
  opening(socket);
  const fired = [];
  session.onToolCall('next_slide', (a) => fired.push(a));
  await session.speak('Next slide.'); advance(50);
  begin(socket, id('a1'), false); advance(600); call(socket, id('a1'));                       // the call is streamed...
  advance(300); await session.speak('Next slide.'); advance(50);                               // ...a second send replaces the reply
  begin(socket, id('b2'), false); advance(600); call(socket, id('b2')); advance(800); finish(socket, id('b2'));
  assert.equal(fired.length, 1);
  assert.deepEqual(starts.map((s) => s.isNewTurn), [true, false]);
  await done();
});

test('a spoken request that arrives in parts is one request, so one call fires once', async () => {
  const { session, socket, starts, advance, done } = await live();
  const fired = [];
  session.onToolCall('next_slide', (a) => fired.push(a));
  let words = 'Okay so';
  for (const [i, gap] of [[0, 0], [1, 2500], [2, 3900], [3, 1000]]) {
    advance(gap); words += ` and more ${i}`;
    begin(socket, id(`p${i}`, words), false); advance(600); call(socket, id(`p${i}`, words));
  }
  assert.equal(fired.length, 1);
  assert.deepEqual(starts.map((s) => s.isNewTurn), [true, false, false, false]);
  await done();
});

test('the server saying isNewTurn true is believed, even for a reply that is still fresh', async () => {
  const { session, socket, starts, advance, done } = await live();
  const fired = [];
  session.onToolCall('next_slide', (a) => fired.push(a));
  begin(socket, id('a1'), true); advance(600); call(socket, id('a1'));
  advance(1000); begin(socket, id('b2'), true); advance(600); call(socket, id('b2'));
  assert.equal(fired.length, 2);
  assert.deepEqual(starts.map((s) => s.isNewTurn), [true, true]);
  await done();
});

test('a command repeated by voice after a silent reply fires again', async () => {
  const { session, socket, starts, advance, done } = await live();
  const fired = [];
  session.onToolCall('next_slide', (a) => fired.push(a));
  begin(socket, id('a1'), false); advance(600); call(socket, id('a1')); advance(800); finish(socket, id('a1'));   // tool only: nothing to play
  advance(5000); begin(socket, id('b2'), false); advance(600); call(socket, id('b2'));
  assert.equal(fired.length, 2);
  assert.deepEqual(starts.map((s) => s.isNewTurn), [true, true]);
  await done();
});

/** The end of a reply whose speech never starts. */
const unplayed = (socket, speechId) => { socket.server('generatingSpeech', { speechId, text: 'Done.' }); finish(socket, speechId); };

test('a reply that ended with no audio is continued for a short while, and is a new request after the quiet window', async () => {
  const { session, socket, starts, advance, done } = await live();
  const fired = [];
  session.onToolCall('next_slide', (a) => fired.push(a));
  begin(socket, id('a1'), false); advance(600); call(socket, id('a1')); advance(800); unplayed(socket, id('a1'));
  advance(TURN_QUIET_MS - 100); begin(socket, id('b2'), false); advance(600); call(socket, id('b2')); advance(800); unplayed(socket, id('b2'));
  assert.equal(fired.length, 1, 'inside the window: the next part of one request');
  advance(TURN_QUIET_MS + 100); begin(socket, id('c3'), false); advance(600); call(socket, id('c3'));
  assert.equal(fired.length, 2, 'after the window: the user spoke again');
  assert.deepEqual(starts.map((s) => s.isNewTurn), [true, false, true]);
  await done();
});

test('turnQuietMs on the session sets the quiet window', async () => {
  const { session, socket, starts, advance, done } = await live({ turnQuietMs: 4000 });
  const fired = [];
  session.onToolCall('next_slide', (a) => fired.push(a));
  begin(socket, id('a1'), false); advance(600); call(socket, id('a1')); advance(800); unplayed(socket, id('a1'));
  advance(3000); begin(socket, id('b2'), false); advance(600); call(socket, id('b2')); advance(800); unplayed(socket, id('b2'));
  advance(4000); begin(socket, id('c3'), false); advance(600); call(socket, id('c3'));
  assert.deepEqual(starts.map((s) => s.isNewTurn), [true, false, true], 'a 3 s quiet continues, a 4 s quiet starts a new request');
  assert.equal(fired.length, 2);
  await done();
});

test('the same call streamed again inside one reply fires once', async () => {
  const { session, socket, advance, done } = await live();
  const fired = [];
  session.onToolCall('next_slide', (a) => fired.push(a));
  begin(socket, id('a1'), false);
  for (let i = 0; i < 4; i++) { advance(300); call(socket, id('a1')); }
  assert.equal(fired.length, 1);
  await done();
});

test('tool-spiral counters: twelve ordinary requests raise no spiral, ten calls in one reply raise one, and the next request can raise it again', async () => {
  const { session, socket, advance, done } = await live();
  const spirals = [];
  session.on('toolSpiralDetected', (p) => spirals.push(p.count));
  for (let i = 0; i < 12; i++) played(socket, advance, id(`n${i}`));
  assert.deepEqual(spirals, [], 'twelve single-call requests');
  const loop = (nonce) => { begin(socket, id(nonce), false); for (let i = 0; i < 10; i++) { advance(200); call(socket, id(nonce), `next_slide {"n": ${i}}`); } finish(socket, id(nonce)); socket.server('stvStartedTalking', {}); advance(1000); socket.server('stvFinishedTalking', {}); advance(3000); };
  loop('l1');
  assert.deepEqual(spirals, [10]);
  loop('l2');
  assert.deepEqual(spirals, [10, 10], 'a new request counts from zero');
  await done();
});

test('onOAuthRequired: the same link fires once in a request, again for the next request, and not for a continuation', async () => {
  const { session, socket, advance, done } = await live();
  const links = [];
  session.onOAuthRequired((r) => links.push(r.authUrl));
  const oauth = (speechId) => socket.server('agent_raw_text', { speechId, delta: JSON.stringify({ type: 'interruption', content: { auth_url: 'https://idp.example.com/authorize?x=1' }, metadata: { subtype: 'oauth_required', tool_name: 'jira' } }) });
  begin(socket, id('a1', 'Connect Jira'), false); advance(300); oauth(id('a1', 'Connect Jira')); oauth(id('a1', 'Connect Jira'));
  assert.equal(links.length, 1, 'twice in one reply');
  advance(300); begin(socket, id('b2', 'Connect Jira now'), false); advance(300); oauth(id('b2', 'Connect Jira now'));
  assert.equal(links.length, 1, 'the next reply replaced the first before it finished: the same request');
  finish(socket, id('b2', 'Connect Jira now')); socket.server('stvStartedTalking', {}); advance(1000); socket.server('stvFinishedTalking', {}); advance(3000);
  begin(socket, id('c3', 'Connect Jira'), false); advance(300); oauth(id('c3', 'Connect Jira'));
  assert.equal(links.length, 2, 'a new request after the reply played out');
  await done();
});

test('turnStart carries the SDK value as isNewTurn and the frame value as serverIsNewTurn', async () => {
  const { socket, starts, advance, done } = await live();
  played(socket, advance, id('a1'));
  socket.server('agent_start_speech', { turnId: 'T', speechId: id('b2') });            // a frame with no flag
  assert.deepEqual(starts.map((s) => [s.speechId.slice(0, 2), s.isNewTurn, s.serverIsNewTurn]), [['a1', true, false], ['b2', true, undefined]]);
  await done();
});

test('the reply that is replaced is not promoted to the current utterance, the new request is', async () => {
  const { socket, session, advance, done } = await live();
  played(socket, advance, id('a1'));
  begin(socket, id('b2'), false);
  assert.equal(session._tracker.latestSpeechId, id('b2'), 'a new request: promoted at its start');
  advance(300); begin(socket, id('c3', 'Next slide please.'), false);
  assert.equal(session._tracker.latestSpeechId, id('b2'), 'a continuation: promoted only when its text arrives');
  advance(100); socket.server('generatingSpeech', { speechId: id('c3', 'Next slide please.'), text: 'Sure.' });
  assert.equal(session._tracker.latestSpeechId, id('c3', 'Next slide please.'));
  await done();
});

test('a reconnect starts the next reply as a new request', async () => {
  const { socket, session, starts, advance, done } = await live();
  begin(socket, id('a1'), false); advance(300);
  socket.server('disconnect', 'transport close');                                         // a transient drop: the same instance waits for a connect
  advance(100);
  begin(socket, id('b2'), false);
  assert.deepEqual(starts.map((s) => s.isNewTurn), [true, true]);
  assert.equal(session.state, 'reconnecting');
  await done();
});

test('the plugins follow the session: Presenter, SiteNavigator and the GenUI renderer start over for each request', async () => {
  const { session, socket, advance, done } = await live();
  const slides = [];
  const presenter = new Presenter({ session, slides: Array.from({ length: 9 }, (_, i) => ({ title: `Slide ${i + 1}` })), toolCallName: 'goto_slide', oneNavPerTurn: true, dupSuppressMs: 0, onSlideChange: (n) => slides.push(n) });
  const pages = [];
  const nav = new SiteNavigator({
    session, manifest: { version: 1, lang: 'en', generatedAt: '2026-01-01T00:00:00.000Z', pages: [{ path: '/alpha/', sections: [] }, { path: '/beta/', sections: [] }] },
    toolCallName: 'go_to', updateHash: false, currentPath: () => '/start/', navigate: (u) => pages.push(u), scrollTo: () => {}, point: () => {}, warn: () => {},
  });
  let cleared = 0;
  const renderer = new ExperienceRenderer({ session, mount: () => {} }).start();
  renderer.clear = () => { cleared++; };
  for (const [n, slide, path] of [['a1', 2, '/alpha/'], ['b2', 3, '/beta/'], ['c3', 4, '/alpha/']]) {
    begin(socket, id(n, `Show ${slide}`), false); advance(500);
    call(socket, id(n, `Show ${slide}`), `goto_slide {"slide_num": ${slide}}`); call(socket, id(n, `Show ${slide}`), `go_to {"path": "${path}"}`);
    advance(500); finish(socket, id(n, `Show ${slide}`)); socket.server('stvStartedTalking', {}); advance(2000); socket.server('stvFinishedTalking', {}); advance(3000);
  }
  assert.deepEqual(slides, [2, 3, 4], 'Presenter moves for every request');
  assert.deepEqual(pages, ['/alpha/', '/beta/', '/alpha/'], 'SiteNavigator navigates for every request');
  assert.equal(cleared, 3, 'the renderer clears for every request');
  // Inside one request a second target is still held back, and a continuation does not clear.
  begin(socket, id('d4', 'Show 5'), false); advance(500);
  call(socket, id('d4', 'Show 5'), 'goto_slide {"slide_num": 5}'); call(socket, id('d4', 'Show 5'), 'goto_slide {"slide_num": 6}'); call(socket, id('d4', 'Show 5'), 'go_to {"path": "/beta/"}'); call(socket, id('d4', 'Show 5'), 'go_to {"path": "/alpha/"}');
  advance(300); begin(socket, id('e5', 'Show 5 please'), false);
  assert.deepEqual(slides, [2, 3, 4, 5], 'one navigation per request');
  assert.deepEqual(pages, ['/alpha/', '/beta/', '/alpha/', '/beta/'], 'one page per request');
  assert.equal(cleared, 4, 'the continuation did not clear');
  presenter.destroy(); nav.destroy(); renderer.stop();
  await done();
});

test('a tap-to-talk release counts as a send: after a reply that ended with no audio, the same command fires again', async () => {
  const { session, socket, starts, advance, done } = await live({}, { clientConfig: { isTapToTalk: true, interruptionsEnabled: true } });
  const fired = [];
  session.onToolCall('next_slide', (a) => fired.push(a));
  begin(socket, id('a1', 'Next slide.'), false); advance(600); call(socket, id('a1', 'Next slide.')); advance(800); finish(socket, id('a1', 'Next slide.'));   // silent reply
  advance(1500); session.startTapToTalk(); advance(1500); session.endTapToTalk(); advance(400);
  begin(socket, id('b2', 'Next slide.'), false); advance(600); call(socket, id('b2', 'Next slide.'));
  assert.equal(fired.length, 2);
  assert.deepEqual(starts.map((s) => s.isNewTurn), [true, true]);
  await done();
});

test('every frame that carries a reply\'s id shows it is alive: a slow reply is not mistaken for a quiet one', async () => {
  const frames = {
    'reply text': (socket, sid) => socket.server('agent_raw_text', { speechId: sid, delta: JSON.stringify({ type: 'think', content: '...' }) }),
    'generatingSpeech': (socket, sid) => socket.server('generatingSpeech', { speechId: sid, text: 'One moment.' }),
    'a caption chunk': (socket, sid) => socket.server('stvSpeechChunk', { speechId: sid, text: 'One moment.', durationMs: 900 }),
    'the end of speech generation': (socket, sid) => socket.server('stvFinishedGenerating', { speechId: sid }),
  };
  for (const [name, send] of Object.entries(frames)) {
    const { socket, starts, advance, done } = await live();
    begin(socket, id('a1', 'Show me everything'), false);
    advance(TURN_QUIET_MS - 2000); send(socket, id('a1', 'Show me everything'));
    advance(TURN_QUIET_MS - 2000); begin(socket, id('b2', 'Show me everything now'), false);
    assert.deepEqual(starts.map((s) => s.isNewTurn), [true, false], `${name} refreshed the reply, so the next part continues it`);
    await done();
  }
});

test('a reply the user spoke over is not "played out", although the audio then ends', async () => {
  const { socket, starts, advance, done } = await live();
  begin(socket, id('a1', 'Okay so'), false); advance(800); finish(socket, id('a1', 'Okay so'));
  socket.server('stvStartedTalking', {}); advance(300);
  socket.server('agentInterrupted', {}); socket.server('stvFinishedTalking', { agentContent: 'Okay' });   // the user went on speaking
  advance(1500); begin(socket, id('b2', 'Okay so I would like'), false);
  assert.deepEqual(starts.map((s) => s.isNewTurn), [true, false]);
  await done();
});

test('a command said again over the avatar\'s answer fires again, although the server says isNewTurn false', async () => {
  const { session, socket, starts, advance, done } = await live();
  opening(socket);
  const fired = [];
  session.onToolCall('next_slide', (a) => fired.push(a));
  spoken(socket, advance, id('a1', 'Next time.'), { cutOff: true });   // runs, and the user speaks over the confirmation
  spoken(socket, advance, id('b2'), { cutOff: true });                 // other words
  spoken(socket, advance, id('c3'), { cutOff: true });                 // the same words again
  spoken(socket, advance, id('d4'), { cutOff: true });
  spoken(socket, advance, id('e5', 'Next slide, next slide, next slide.'));   // said three times in one go: one request
  assert.equal(fired.length, 5);
  assert.deepEqual(starts.map((s) => [s.isNewTurn, s.serverIsNewTurn]), Array(5).fill([true, false]));
  await done();
});

test('a command said again before the first answer is spoken fires again, a typed double send does not', async () => {
  const { session, socket, starts, advance, done } = await live();
  opening(socket);
  const fired = [];
  session.onToolCall('next_slide', (a) => fired.push(a));
  begin(socket, id('a1')); advance(600); call(socket, id('a1'));                         // spoken, the call is streamed...
  advance(900); spoken(socket, advance, id('b2', 'Next slide. Next slide.'));            // ...and the user says it again: the server hands back both
  assert.equal(fired.length, 2);
  await session.speak('Next slide.'); advance(50);
  begin(socket, id('c3')); advance(600); call(socket, id('c3'));
  advance(300); await session.speak('Next slide.'); advance(50);                         // a second send replaces the reply
  spoken(socket, advance, id('d4', 'Next slide. Next slide.'));
  assert.equal(fired.length, 3);
  assert.deepEqual(starts.map((s) => s.isNewTurn), [true, true, true, false]);
  await done();
});

test('a request the user goes on with over the avatar\'s answer is still one request', async () => {
  const { session, socket, starts, advance, done } = await live();
  opening(socket);
  const fired = [];
  session.onToolCall('next_slide', (a) => fired.push(a));
  spoken(socket, advance, id('a1', 'Next slide'), { cutOff: true });
  spoken(socket, advance, id('b2', 'Next slide and then tell me about it'));
  assert.equal(fired.length, 1);
  assert.deepEqual(starts.map((s) => s.isNewTurn), [true, false]);
  await done();
});

test('malformed frames do not break the boundary: no payload, no speech id, a speech id that is not a string', async () => {
  const { socket, starts, advance, done } = await live();
  assert.doesNotThrow(() => {
    socket.server('agent_raw_text', { delta: 'plain text, no speech id' });
    socket.server('agent_end_turn', undefined);
    socket.server('generatingSpeech', undefined);
    socket.server('stvSpeechChunk', undefined);
    socket.server('stvFinishedGenerating', undefined);
    socket.server('agent_start_speech', undefined);
    socket.server('agent_start_speech', { turnId: 'T', speechId: 42, isNewTurn: false });
  });
  advance(100); begin(socket, id('a1'), false);
  assert.equal(starts.length, 3);
  assert.equal(starts[2].isNewTurn, false, 'the reply before it is still fresh');
  await done();
});

test('a click on a rendered element counts as a send: after a reply that ended with no audio, the same command fires again', async () => {
  const { session, socket, starts, advance, done } = await live();
  const fired = [];
  session.onToolCall('next_slide', (a) => fired.push(a));
  begin(socket, id('a1', 'Next slide.'), false); advance(600); call(socket, id('a1', 'Next slide.')); advance(800); finish(socket, id('a1', 'Next slide.'));   // silent reply
  advance(1500); session.notifyHtmlElementClick({ htmlText: 'Next' }); advance(300);
  begin(socket, id('b2', 'Next slide.'), false); advance(600); call(socket, id('b2', 'Next slide.'));
  assert.equal(fired.length, 2);
  assert.deepEqual(starts.map((s) => s.isNewTurn), [true, true]);
  await done();
});

test('typed words that end like a server line are not mistaken for the check-in, the goodbye or the opening', async () => {
  const { session, socket, done } = await live();
  opening(socket);
  const captions = [];
  session.on('transcript', (t) => { if (t.type === 'final') captions.push(t.text); });
  for (const words of ['wake-up', 'hangup-message', 'approved-permissions']) {
    begin(socket, id('a1', words), false);
    socket.server('generatingSpeech', { speechId: id('a1', words), text: SILENT_OPENING });
    assert.equal(session._uninterruptibleTurn, false, `${words}: typed text must not be held behind a check-in`);
    assert.equal(captions.pop(), SILENT_OPENING, `${words}: the reply keeps its own caption`);
  }
  socket.server('generatingSpeech', { speechId: 'abcd-approved-permissions', text: SILENT_OPENING });
  assert.equal(captions.pop(), SILENT_OPENING_LABEL, 'the real silent opening still gets its label');
  socket.server('generatingSpeech', { speechId: 'abcd-wake-up', text: 'Are you still there?' });
  assert.equal(session._uninterruptibleTurn, true, 'the real check-in still is one');
  await done();
});

test('session: speech_not_started names its cause: text segments only, or avatar segments and no audio', async () => {
  const { socket, session, advance, done } = await live({ speechStartGraceMs: 30 });
  const warnings = [];
  session.on('warning', (w) => { if (w.code === 'speech_not_started') warnings.push(w); });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const raw = (speechId, type, content) => socket.server('agent_raw_text', { speechId, delta: JSON.stringify({ type, content }) });
  begin(socket, id('a1'), false); raw(id('a1'), 'tool', 'next_slide {}'); raw(id('a1'), 'text', 'Sure, moving on.'); finish(socket, id('a1'));
  await sleep(90);
  advance(20000);
  begin(socket, id('b2'), false); raw(id('b2'), 'avatar', 'Sure, moving on.'); raw(id('b2'), 'text', 'Sure, moving on.'); finish(socket, id('b2'));
  await sleep(90);
  assert.deepEqual(warnings.map((w) => w.cause), ['no_avatar_segment', 'no_audio']);
  const diag = await session.diagnostics();
  assert.deepEqual(diag.events.filter((e) => e.event === 'warning' && e.data.code === 'speech_not_started').map((e) => e.data.cause), ['no_avatar_segment', 'no_audio'], 'the diagnostics record keeps the cause');
  await done();
});

// ─────────────────────────── repeat guard ───────────────────────────

/**
 * `rounds` replies that each call the same tool and then talk. `between` runs after each one, before the next starts.
 * It returns the text the app sent, which the next reply then answers. With none, the next reply answers the user's voice.
 */
async function repeat({ rounds, between, cfg = {}, texts = () => 'next_slide {}', meta }) {
  const { session, socket, advance, done } = await live(cfg);
  opening(socket);
  const ran = []; const stopped = []; const spirals = [];
  session.on('toolCallStopped', (p) => stopped.push(p));
  session.on('toolSpiralDetected', (p) => spirals.push(p)); session.on('toolSpiralRecovering', (p) => spirals.push(p));
  session.onToolCall('next_slide', (a) => ran.push(a));
  let words;
  for (let i = 0; i < rounds; i++) {
    const speechId = id(`r${i}`, words);
    begin(socket, speechId); advance(600);
    socket.server('agent_raw_text', { speechId, delta: JSON.stringify({ type: 'tool', content: texts(i), ...(meta ? { tool_metadata: meta(i) } : {}) }) });
    socket.server('agent_raw_text', { speechId, delta: JSON.stringify({ type: 'avatar', content: 'Done.' }) });
    advance(800); finish(socket, speechId); socket.server('stvStartedTalking', {}); advance(2500); socket.server('stvFinishedTalking', { agentContent: 'Done.' }); advance(3000);
    words = await between({ session, socket, advance, i }) ?? undefined;
  }
  const guard = session._repeatGuard;
  await done();
  return { session, ran: ran.length, stopped, spirals, guard };
}
/** The app sends text on its own, and the server reports it the way it reports speech. Returns the text. */
const appText = async ({ session, socket }, text = 'Done.') => { await session.speak(text); socket.server('userStartedTalking', {}); socket.server('agentTurnToTalk', { userTranscription: text }); return text; };

test('repeat guard: an app that answers every call with speak() is stopped after 30 runs, and every later call is reported', async () => {
  const r = await repeat({ rounds: 40, between: appText });
  assert.equal(r.ran, 30);
  assert.deepEqual(r.stopped.map((p) => [p.call.name, p.count, p.limit]), Array.from({ length: 10 }, (_, i) => ['next_slide', 31 + i, 30]));
  assert.deepEqual(r.spirals, [], 'the spiral guards are separate');
  assert.equal(r.guard._runs.size, 0, 'disconnect starts the count over');
});

test('repeat guard: two calls that take turns are each stopped', async () => {
  const r = await repeat({ rounds: 100, between: appText, texts: (i) => `next_slide {"n": ${i % 2}}` });
  assert.deepEqual([r.ran, r.stopped.length], [60, 40]);
});

test('repeat guard: a command the user repeats by voice is never stopped, with or without a server frame that says they spoke', async () => {
  assert.equal((await repeat({ rounds: 50, between: async () => {} })).ran, 50);
  const heard = async ({ socket }) => { socket.server('userStartedTalking', {}); socket.server('agentTurnToTalk', { userTranscription: 'Next slide.' }); };
  assert.equal((await repeat({ rounds: 50, between: heard })).ran, 50);
});

test('repeat guard: text the user sends from a key press or a click is never stopped', async () => {
  const r = await repeat({ rounds: 50, between: (o) => withUserGesture(true, () => appText(o)) });
  assert.deepEqual([r.ran, r.stopped.length], [50, 0]);
});

test('repeat guard: text held behind the opening keeps the gesture it was sent from', async () => {
  const { session, socket, done } = await live();
  const sent = mock.method(session._repeatGuard, 'textSent');
  const { held } = await withUserGesture(true, () => ({ held: session.speak('Next slide.') }));   // sent inside the gesture, held past it
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sent.mock.callCount(), 0, 'held while the opening is spoken');
  opening(socket);
  assert.equal(await held, true);
  assert.deepEqual(sent.mock.calls.map((c) => c.arguments[0]), [true]);
  await done();
});

test('repeat guard: app text sent after a pause is never stopped', async () => {
  const paced = (o) => { o.advance(REPEAT_PAUSE_MS); return appText(o); };
  assert.equal((await repeat({ rounds: 50, between: paced })).ran, 50);
});

test('repeat guard: a click or a tap right after speak(), before its reply starts, starts the count over', async () => {
  const click = (o) => o.session.notifyHtmlElementClick({ htmlText: 'Next' });
  const tap = (o) => { o.session._tapToTalkActive = true; o.session.endTapToTalk(); };
  for (const act of [click, tap]) {
    const r = await repeat({ rounds: 60, between: async (o) => { const text = await appText(o); if (o.i % 20 === 19) act(o); return text; } });
    assert.deepEqual([r.ran, r.stopped.length], [60, 0]);
  }
});

test('repeat guard: a handler that answers at once, while the reply is in flight, does not turn the user\'s voice into app text', async () => {
  const { session, socket, advance, done } = await live({ toolRepeatLimit: 3 });
  opening(socket);
  const ran = []; const stopped = [];
  session.on('toolCallStopped', (p) => stopped.push(p.count));
  session.onToolCall('next_slide', () => { ran.push(1); session.speak('Showing it.'); });
  for (let i = 0; i < 8; i++) {
    begin(socket, id(`v${i}`)); advance(600); call(socket, id(`v${i}`));        // the user spoke, the handler answers at once
    await new Promise((r) => setTimeout(r, 0));
    const next = id(`w${i}`, 'Showing it.');
    advance(150); begin(socket, next);                                            // the reply to the app text replaces the one in flight
    advance(500); call(socket, next);                                             // the same call again: a duplicate inside one request
    advance(500); finish(socket, next); socket.server('stvStartedTalking', {}); advance(2500); socket.server('stvFinishedTalking', { agentContent: 'Here.' }); advance(3000);
  }
  assert.deepEqual([ran.length, stopped], [8, []]);
  await done();
});

test('repeat guard: app text the server never answered does not claim the user\'s next voice request', async () => {
  const { session, socket, advance, done } = await live({ toolRepeatLimit: 3 });
  opening(socket);
  const ran = []; const stopped = [];
  session.on('toolCallStopped', (p) => stopped.push(p.count));
  session.onToolCall('next_slide', () => ran.push(1));
  for (const words of [undefined, 'Done.', 'Done.']) { played(socket, advance, id(`r${ran.length}`, words)); await appText({ session, socket }); }   // at the limit, and the last text gets no reply
  played(socket, advance, id('voice'));
  assert.deepEqual([ran.length, stopped], [4, []]);
  await done();
});

test('repeat guard: a handler that sends more than one text per call is stopped, whether the texts differ or not', async () => {
  for (const texts of [['One.', 'Two.'], ['Done.', 'Done.']]) {
    const { session, socket, advance, done } = await live({ toolRepeatLimit: 3 });
    opening(socket);
    const ran = []; const stopped = [];
    session.on('toolCallStopped', (p) => stopped.push(p.count));
    session.onToolCall('next_slide', () => { ran.push(1); for (const text of texts) session.speak(text); });
    played(socket, advance, id('voice'));
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 0));
      played(socket, advance, id(`a${i}`, texts[0]), { text: 'other {}' });   // the reply to the first text
      played(socket, advance, id(`b${i}`, texts[1]));                         // the reply to the second one calls the tool again
    }
    assert.deepEqual([ran.length, stopped], [3, [4]], texts.join(' '));   // the stopped call ran no handler, so the loop ended
    await done();
  }
});

test('repeat guard: the reply to app text is known by its words, however the server frames it', async () => {
  const framed = async (frame) => {
    const { session, socket, advance, done } = await live({ toolRepeatLimit: 3 });
    opening(socket);
    const ran = [];
    session.onToolCall('next_slide', () => ran.push(1));
    played(socket, advance, id('voice'));
    for (let i = 0; i < 6; i++) { await appText({ session, socket }); frame(socket, advance, i); }
    await done();
    return ran.length;
  };
  assert.equal(await framed((socket, advance, i) => played(socket, advance, id(`r${i}`, 'Done.'), { isNewTurn: true })), 3, 'isNewTurn true');
  assert.equal(await framed((socket, advance, i) => played(socket, advance, id(`r${i}`, 'Next slide. Done.'))), 3, 'the input before it comes first in the id');
  assert.equal(await framed((socket, advance, i) => played(socket, advance, `r${i}-tap-to-talk-Done.`)), 3, 'tap-to-talk mode');
  assert.equal(await framed((socket, advance, i) => { begin(socket, id(`r${i}`, 'Done.')); played(socket, advance, id(`r${i}`, 'Done.')); }), 3, 'the start frame comes twice');
  assert.equal(await framed((socket, advance, i) => { advance(20000); played(socket, advance, id(`r${i}`, 'Done.')); }), 3, 'a slow reply');
  assert.equal(await framed((socket, advance, i) => { advance(31000); played(socket, advance, id(`r${i}`, 'Done.')); }), 7, 'never stopped: a reply that comes after 30 s answers nothing the app sent');
});

test('repeat guard: the pause and the 30 s wait follow the session clock (cfg.now)', async () => {
  for (const [what, before, after] of [['the pause', REPEAT_PAUSE_MS, 0], ['the wait', 0, REPEAT_PAUSE_MS]]) {
    let fake = null;
    const advance = (ms) => { fake += ms; };
    const { session, socket } = newAvatarSession({ cfg: { now: () => fake ?? Date.now(), toolRepeatLimit: 3 } });
    scriptHappyPath(socket);
    await session.connect();
    fake = 5_000_000;
    opening(socket);
    const ran = [];
    session.onToolCall('next_slide', () => ran.push(1));
    played(socket, advance, id('voice'));
    for (let i = 0; i < 6; i++) { advance(before); await appText({ session, socket }); advance(after); played(socket, advance, id(`r${i}`, 'Done.')); }
    assert.equal(ran.length, 7, what);
    await session.disconnect();
  }
});

test('repeat guard: the reply in flight, started again after the handler sent the same words, does not pass for the answer', async () => {
  const { session, socket, advance, done } = await live({ toolRepeatLimit: 3 });
  opening(socket);
  const ran = []; const stopped = [];
  session.on('toolCallStopped', (p) => stopped.push(p.count));
  session.onToolCall('next_slide', () => { ran.push(1); session.speak('Next slide.'); });
  let speechId = id('voice');
  begin(socket, speechId); advance(600); call(socket, speechId);
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 0));
    begin(socket, speechId);                                   // the start frame of the reply in flight, again
    advance(800); finish(socket, speechId); socket.server('stvStartedTalking', {}); advance(2500); socket.server('stvFinishedTalking', { agentContent: 'Sure.' }); advance(3000);
    speechId = id(`a${i}`);
    begin(socket, speechId); advance(600); call(socket, speechId);   // the answer to the app text calls the tool again
  }
  assert.deepEqual([ran.length, stopped], [3, [4]]);   // the stopped call ran no handler, so the loop ended
  await done();
});

test('repeat guard: the text counts as it was sent, after onBeforeSend changed it, and with or without words in it', async () => {
  for (const [sent, onWire] of [['Done.', 'Listo.'], ['👍', '👍'], ['...', '...']]) {
    const { session, socket, advance, done } = await live({ toolRepeatLimit: 3, onBeforeSend: (text) => (text === 'Done.' ? 'Listo.' : text) });
    opening(socket);
    const ran = [];
    session.onToolCall('next_slide', () => ran.push(1));
    played(socket, advance, id('voice'));
    for (let i = 0; i < 6; i++) { await appText({ session, socket }, sent); played(socket, advance, id(`r${i}`, onWire)); }
    assert.equal(ran.length, 3, sent);
    await done();
  }
});

test('repeat guard: two texts sent back to back after a pause are both the app\'s', async () => {
  const { session, socket, advance, done } = await live({ toolRepeatLimit: 3 });
  opening(socket);
  const ran = []; const stopped = [];
  session.on('toolCallStopped', (p) => stopped.push(p.count));
  session.onToolCall('next_slide', () => { ran.push(1); for (const text of ['One.', 'Two.']) session.speak(text); });
  advance(REPEAT_PAUSE_MS);
  for (const text of ['One.', 'Two.']) await session.speak(text);   // the app starts it, after a pause
  for (let i = 0; i < 2; i++) {
    for (const [n, words] of [['a', 'One.'], ['b', 'Two.']]) {      // each reply calls the tool, and the handler sends both texts again
      played(socket, advance, id(`${n}${i}`, words));
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  assert.deepEqual([ran.length, stopped], [3, [4]]);
  await done();
});

test('repeat guard: app text the server never answered does not block the user for long', async () => {
  const { session, socket, advance, done } = await live({ toolRepeatLimit: 3 });
  opening(socket);
  const ran = []; const stopped = [];
  session.on('toolCallStopped', (p) => stopped.push(p.count));
  session.onToolCall('next_slide', () => ran.push(1));
  played(socket, advance, id('voice'));
  for (let i = 0; i < 2; i++) {   // the app sends the same words twice in a row, and only the second is answered
    await appText({ session, socket }, 'Next slide.'); await appText({ session, socket }, 'Next slide.');
    played(socket, advance, id(`r${i}`));
  }
  assert.equal(session._repeatGuard._appTexts.length, 2, 'two texts still wait');
  played(socket, advance, id('u1', 'Go back.'), { text: 'other {}' });   // the user says something else
  assert.equal(session._repeatGuard._appTexts.length, 0);
  for (let i = 0; i < 3; i++) played(socket, advance, id(`v${i}`));       // and then the app's words, by voice
  assert.deepEqual([ran.length, stopped], [6, []]);
  for (let i = 2; i < 4; i++) {   // the same again, up to the limit
    await appText({ session, socket }, 'Next slide.'); await appText({ session, socket }, 'Next slide.');
    played(socket, advance, id(`r${i}`));
  }
  advance(REPEAT_PAUSE_MS);
  for (let i = 3; i < 6; i++) played(socket, advance, id(`v${i}`));       // 30 s on, the app's words by voice are the user's
  assert.deepEqual([ran.length, stopped], [11, []]);
  await done();
});

test('repeat guard: a line the server starts on its own is not the user speaking', async () => {
  const checkIn = (o) => {
    o.socket.server('agent_start_speech', { turnId: 'T', speechId: `c${o.i}-wake-up`, isNewTurn: true });
    o.socket.server('stvStartedTalking', {}); o.advance(1500); o.socket.server('stvFinishedTalking', { agentContent: 'Still there?' }); o.advance(500);
    return appText(o);
  };
  const r = await repeat({ rounds: 8, between: checkIn, cfg: { toolRepeatLimit: 3 } });
  assert.deepEqual([r.ran, r.stopped.map((p) => p.count)], [3, [4, 5, 6, 7, 8]]);
});

test('repeat guard: text typed in tap-to-talk mode is not a tap', async () => {
  const { session, socket, done } = await live({}, { clientConfig: { isTapToTalk: true, interruptionsEnabled: true } });
  opening(socket);
  const over = mock.method(session._repeatGuard, 'startOver');
  const sent = mock.method(session._repeatGuard, 'textSent');
  await session.speak('Next slide.');
  assert.deepEqual([over.mock.callCount(), sent.mock.calls.map((c) => c.arguments[0])], [0, [false]]);
  await done();
});

// What the user lives through. A real user's command must run, whatever the app and the server do around it.

/** A reply with a call and a spoken line. It plays to its end, or with `cutOff` the user speaks over it. */
function spoken(socket, advance, speechId, { text = 'next_slide {}', cutOff = false } = {}) {
  begin(socket, speechId);
  advance(600); call(socket, speechId, text);
  socket.server('agent_raw_text', { speechId, delta: JSON.stringify({ type: 'avatar', content: 'Sure thing.' }) });
  advance(800); finish(socket, speechId);
  socket.server('stvStartedTalking', {});
  advance(1500);
  if (cutOff) socket.server('agentInterrupted', {});
  socket.server('stvFinishedTalking', { agentContent: cutOff ? 'Sure' : 'Sure thing.' });
  advance(cutOff ? 200 : 3000);
}
/** A session at the limit: one voice command, then the app repeats it until the next one would be stopped. */
async function atTheLimit(cfg = {}, script = {}) {
  const o = await live({ toolRepeatLimit: 3, ...cfg }, script);
  opening(o.socket);
  o.ran = []; o.stopped = [];
  o.session.on('toolCallStopped', (p) => o.stopped.push(p.count));
  o.session.onToolCall('next_slide', () => o.ran.push(1));
  spoken(o.socket, o.advance, id('voice'));
  for (let i = 0; i < 2; i++) { await appText(o); spoken(o.socket, o.advance, id(`lim${i}`, 'Done.')); }
  assert.deepEqual([o.ran.length, o.stopped], [3, []]);
  return o;
}

test('user: a voice command spoken over the reply to app text starts the count over, also when it continues the request', async () => {
  const o = await atTheLimit();
  await appText(o);
  spoken(o.socket, o.advance, id('r1', 'Done.'), { text: 'other {}', cutOff: true });   // the avatar answers the app, the user speaks over it
  spoken(o.socket, o.advance, id('v1', 'Done. Go back.'), { text: 'prev_slide {}' });   // the server hands back the words so far plus the new ones
  assert.equal(o.starts.at(-1).isNewTurn, false, 'the turn state takes it for the same request');
  await appText(o);
  spoken(o.socket, o.advance, id('r2', 'Done.'));
  assert.deepEqual([o.ran.length, o.stopped], [4, []]);
  await o.done();
});

test('user: a narrating app never stops a voice command, whenever its handler sends the narration', async () => {
  for (const when of ['at once', 'after the reply']) {
    const { session, socket, advance, done } = await live({ toolRepeatLimit: 3 });
    opening(socket);
    const ran = []; const stopped = [];
    session.on('toolCallStopped', (p) => stopped.push(p.count));
    session.onToolCall('next_slide', () => { ran.push(1); if (when === 'at once') session.speak('Describe this slide.'); });
    for (let i = 0; i < 40; i++) {
      const voice = id(`v${i}`);
      begin(socket, voice); advance(600); call(socket, voice);
      await new Promise((r) => setTimeout(r, 0));
      socket.server('agent_raw_text', { speechId: voice, delta: JSON.stringify({ type: 'avatar', content: 'Sure thing.' }) });
      if (when === 'after the reply') { advance(800); finish(socket, voice); socket.server('stvStartedTalking', {}); advance(2500); socket.server('stvFinishedTalking', { agentContent: 'Sure thing.' }); advance(500); await session.speak('Describe this slide.'); }
      spoken(socket, advance, id(`n${i}`, 'Describe this slide.'), { text: 'show_notes {}' });   // the narration, with a call of its own
    }
    assert.deepEqual([ran.length, stopped], [40, []], when);
    await done();
  }
});

test('user: a command repeated by tap-to-talk is never stopped', async () => {
  const { session, socket, advance, done } = await live({ toolRepeatLimit: 3 }, { clientConfig: { isTapToTalk: true, interruptionsEnabled: true } });
  opening(socket);
  const ran = []; const stopped = [];
  session.on('toolCallStopped', (p) => stopped.push(p.count));
  session.onToolCall('next_slide', () => ran.push(1));
  for (let i = 0; i < 40; i++) {
    session.startTapToTalk(); session.endTapToTalk();
    spoken(socket, advance, `t${i}-tap-to-talk-Next slide.`);
  }
  assert.deepEqual([ran.length, stopped], [40, []]);
  await done();
});

test('user: input the browser cannot see is the user\'s when the app says so with fromUser', async () => {
  const button = async ({ session, socket }) => { await session.speak('Next slide.', { fromUser: true }); socket.server('agentTurnToTalk', { userTranscription: 'Next slide.' }); return 'Next slide.'; };
  const r = await repeat({ rounds: 50, between: button, cfg: { toolRepeatLimit: 3 } });
  assert.deepEqual([r.ran, r.stopped.length], [50, 0]);
  const { session, socket, done } = await live();
  const sent = mock.method(session._repeatGuard, 'textSent');
  const held = session.speak('Next slide.', { fromUser: true });   // held behind the opening
  await new Promise((resolve) => setTimeout(resolve, 0));
  opening(socket);
  assert.equal(await held, true);
  await session.speak('Next slide.', { fromUser: false }); await session.speak('Next slide.', /** @type {any} */ ({ fromUser: 1 }));
  assert.deepEqual(sent.mock.calls.map((c) => c.arguments[0]), [true, false, false], 'only true counts');
  await done();
});

test('user: after a stop, anything the user does gets the next call through', async () => {
  const acts = {
    'speaks': async () => 'Next slide.',
    'speaks the words the app sends': async () => 'Done.',
    'clicks a rendered element': async (o) => { o.session.notifyHtmlElementClick({ htmlText: 'Next' }); return 'Next'; },
    'sends text from a key press': async (o) => withUserGesture(true, () => appText(o)),
    'presses a button the app marks with fromUser': async (o) => { await o.session.speak('Done.', { fromUser: true }); return 'Done.'; },
    'waits 30 s, then the app sends text': async (o) => { o.advance(REPEAT_PAUSE_MS); return appText(o); },
  };
  for (const [what, act] of Object.entries(acts)) {
    const o = await atTheLimit();
    await appText(o);
    spoken(o.socket, o.advance, id('s1', 'Done.'));
    assert.deepEqual([o.ran.length, o.stopped], [3, [4]], 'stopped');
    const words = await act(o);
    spoken(o.socket, o.advance, id('u1', words));
    assert.deepEqual([o.ran.length, o.stopped], [4, [4]], what);
    await o.done();
  }
});

test('user: a call that waits for a reply and reached no handler is reported as a stall, not as the app taking its time', async () => {
  for (const [what, cfg, text, stalls] of [
    ['a call the handler got', { toolRepeatLimit: 3 }, 'next_slide {}', 0],
    ['a stopped call', { toolRepeatLimit: 1 }, 'next_slide {}', 1],
    ['a call with invalid arguments', { toolRepeatLimit: 3 }, 'goto_slide {}', 1],
  ]) {
    const { session, socket, advance, done } = await live({ brainStallMs: 1000, ...cfg });
    opening(socket);
    const seen = [];
    session.on('brainStalled', (p) => seen.push(p.count));
    session.onToolCall('next_slide', () => {});
    session.onToolCall('goto_slide', () => {}, { slide_num: { type: 'int', required: true } });
    spoken(socket, advance, id('voice'));
    await appText({ session, socket });
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const speechId = id('w1', 'Done.');
      begin(socket, speechId); advance(600);
      socket.server('agent_raw_text', { speechId, delta: JSON.stringify({ type: 'tool', content: text, tool_metadata: { id: 'inv-1', wait_for_response: true, type: 'client' } }) });
      mock.timers.tick(1000);
      assert.equal(seen.length, stalls, what);
    } finally { mock.timers.reset(); }
    await done();
  }
});

test('user: an answer to a stopped call starts the stall window again', async () => {
  const { session, socket, advance, done } = await live({ brainStallMs: 1000, toolRepeatLimit: 1 });
  opening(socket);
  const seen = [];
  session.on('brainStalled', (p) => seen.push(p.count));
  session.onToolCall('next_slide', () => {});
  spoken(socket, advance, id('voice'));
  await appText({ session, socket });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const speechId = id('w1', 'Done.');
    begin(socket, speechId); advance(600);
    socket.server('agent_raw_text', { speechId, delta: JSON.stringify({ type: 'tool', content: 'next_slide {}', tool_metadata: { id: 'inv-1', wait_for_response: true, type: 'client' } }) });
    mock.timers.tick(900);
    const answered = session.respondToTool('inv-1', { status: 'skipped' });
    mock.timers.tick(900);
    assert.equal(seen.length, 0, 'the agent has a full window to reply to the answer');
    mock.timers.tick(100);
    assert.equal(seen.length, 1, 'and a reply that never comes is still reported');
    assert.deepEqual(await answered, { ok: true });
  } finally { mock.timers.reset(); }
  await done();
});

test('user: speak() takes null options', async () => {
  const { session, socket, done } = await live();
  opening(socket);
  assert.equal(await session.speak('Next slide.', null), true);
  await done();
});

test('user: with no loop, the guard changes nothing the app sees', async () => {
  const conversation = async (toolRepeatLimit) => {
    const { session, socket, advance, done } = await live({ toolRepeatLimit });
    opening(socket);
    const seen = [];
    for (const name of ['toolCall', 'toolCallResult', 'toolCallInvalid', 'toolCallStopped', 'toolSpiralDetected', 'toolSpiralRecovering', 'turnStart', 'warning']) session.on(name, (p) => seen.push([name, p?.call?.name ?? p?.name ?? p?.code ?? p?.isNewTurn]));
    session.onToolCall('next_slide', () => 'ok');
    for (let i = 0; i < 12; i++) {
      spoken(socket, advance, id(`v${i}`));                                        // voice
      await appText({ session, socket }); spoken(socket, advance, id(`a${i}`, 'Done.'));   // the app, once
      if (i % 3 === 0) spoken(socket, advance, id(`c${i}`, 'Go on.'), { text: 'other {}', cutOff: true });
      if (i % 4 === 0) { session.notifyHtmlElementClick({ htmlText: 'Next' }); spoken(socket, advance, `k${i}-html-element-click-Next`); }
    }
    await done();
    return seen;
  };
  const guarded = await conversation(3);   // a low limit: a missed reset would show as a stopped call
  assert.ok(guarded.length > 40);
  assert.deepEqual(guarded, await conversation(0));
});

test('repeat guard: toolRepeatLimit sets it and 0 turns it off, whatever hardToolSpiralLimit is', async () => {
  assert.equal((await repeat({ rounds: 20, between: appText, cfg: { toolRepeatLimit: 5 } })).ran, 5);
  assert.equal((await repeat({ rounds: 50, between: appText, cfg: { toolRepeatLimit: 0 } })).ran, 50);
  assert.equal((await repeat({ rounds: 50, between: appText, cfg: { hardToolSpiralLimit: 0 } })).ran, 30);
  for (const off of [-1, NaN]) assert.equal((await repeat({ rounds: 50, between: appText, cfg: { toolRepeatLimit: off } })).ran, 50, `${off} turns it off`);
});

test('repeat guard: a stopped call that waits for a reply can still be answered', async () => {
  const answers = [];
  const { session, socket, advance, done } = await live({ toolRepeatLimit: 1 });
  opening(socket);
  session.onToolCall('next_slide', () => {});
  session.on('toolCallStopped', ({ call }) => answers.push(session.respondToTool(call.toolMetadata.id, { status: 'not_run' })));
  for (const [n, words] of [['a1'], ['b2', 'Done.']]) {
    begin(socket, id(n, words)); advance(600);
    socket.server('agent_raw_text', { speechId: id(n, words), delta: JSON.stringify({ type: 'tool', content: 'next_slide {}', tool_metadata: { id: `inv-${n}`, wait_for_response: true, type: 'client' } }) });
    if (n === 'a1') { await session.respondToTool('inv-a1', { status: 'ok' }); advance(800); finish(socket, id('a1')); socket.server('stvStartedTalking', {}); advance(2500); socket.server('stvFinishedTalking', { agentContent: 'Sure thing.' }); advance(3000); await appText({ session, socket }); }
  }
  assert.deepEqual(await Promise.all(answers), [{ ok: true }]);
  await done();
});

test('repeat guard: a call with invalid arguments is not counted', async () => {
  const { session, socket, advance, done } = await live({ toolRepeatLimit: 2 });
  opening(socket);
  const ran = []; const stopped = [];
  session.onToolCall('goto_slide', (a) => ran.push(a.slide_num), { slide_num: { type: 'int', required: true } });
  session.on('toolCallStopped', (p) => stopped.push(p.count));
  for (const [i, text] of ['goto_slide {}', 'goto_slide {}', 'goto_slide {}', 'goto_slide {"slide_num": 2}', 'goto_slide {"slide_num": 2}', 'goto_slide {"slide_num": 2}'].entries()) {
    played(socket, advance, id(`v${i}`, i ? 'Done.' : undefined), { text });
    await appText({ session, socket });
  }
  assert.deepEqual([ran, stopped], [[2, 2], [3]]);
  await done();
});
