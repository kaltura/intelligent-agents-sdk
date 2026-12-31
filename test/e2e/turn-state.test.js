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

/** `rounds` replies that each call the same tool. `between` runs after each one, before the next starts. */
async function repeat({ rounds, between, cfg = {}, texts = () => 'next_slide {}' }) {
  const { session, socket, advance, done } = await live(cfg);
  opening(socket);
  const ran = []; const spirals = [];
  session.on('toolSpiralDetected', (p) => spirals.push([p.count, p.limit]));
  session.onToolCall('next_slide', (a) => ran.push(a));
  for (let i = 0; i < rounds; i++) {
    const speechId = id(`r${i}`);
    begin(socket, speechId); advance(600); call(socket, speechId, texts(i));
    socket.server('agent_raw_text', { speechId, delta: JSON.stringify({ type: 'avatar', content: 'Done.' }) });   // it talks, so the spiral reconnect stays quiet
    advance(800); finish(socket, speechId); socket.server('stvStartedTalking', {}); advance(2500); socket.server('stvFinishedTalking', { agentContent: 'Done.' }); advance(3000);
    await between({ session, socket, advance, i });
  }
  await done();
  return { ran: ran.length, spirals };
}
/** The app sends text, and the server reports it the way it reports speech. */
const typed = async ({ session, socket }) => { await session.speak('Done.'); socket.server('userStartedTalking', {}); socket.server('agentTurnToTalk', { userTranscription: 'Done.' }); };

test('repeat guard: an app that answers every call with speak() is stopped at the hard limit', async () => {
  assert.deepEqual(await repeat({ rounds: 100, between: typed }), { ran: 30, spirals: [[31, 30]] });
});

test('repeat guard: two calls that take turns are each stopped', async () => {
  const r = await repeat({ rounds: 100, between: typed, texts: (i) => `next_slide {"n": ${i % 2}}` });
  assert.deepEqual([r.ran, r.spirals.length], [60, 2]);
});

test('repeat guard: a command the user repeats by voice is never stopped, with or without a server frame that says they spoke', async () => {
  assert.deepEqual(await repeat({ rounds: 50, between: async () => {} }), { ran: 50, spirals: [] });
  const heard = async ({ socket }) => { socket.server('userStartedTalking', {}); socket.server('agentTurnToTalk', { userTranscription: 'Next slide.' }); };
  assert.deepEqual(await repeat({ rounds: 50, between: heard }), { ran: 50, spirals: [] });
});

test('repeat guard: typed commands with a pause between them are never stopped', async () => {
  const paced = async (o) => { o.advance(REPEAT_PAUSE_MS); await typed(o); };
  assert.deepEqual(await repeat({ rounds: 50, between: paced }), { ran: 50, spirals: [] });
});

test('repeat guard: a click starts the count over', async () => {
  const clicks = async (o) => { if (o.i % 20 === 19) o.session.notifyHtmlElementClick({ htmlText: 'Next' }); else await typed(o); };
  assert.deepEqual(await repeat({ rounds: 60, between: clicks }), { ran: 60, spirals: [] });
});

test('repeat guard: a click or tap right after speak(), before the reply starts, still starts the count over', async () => {
  const clicked = async (o) => { await typed(o); if (o.i % 20 === 19) o.session.notifyHtmlElementClick({ htmlText: 'Next' }); };
  assert.deepEqual(await repeat({ rounds: 60, between: clicked }), { ran: 60, spirals: [] });
  const tapped = async (o) => { await typed(o); if (o.i % 20 === 19) { o.session._tapToTalkActive = true; o.session.endTapToTalk(); } };
  assert.deepEqual(await repeat({ rounds: 60, between: tapped }), { ran: 60, spirals: [] });
});

test('repeat guard: hardToolSpiralLimit sets it and 0 turns it off', async () => {
  assert.equal((await repeat({ rounds: 20, between: typed, cfg: { hardToolSpiralLimit: 5 } })).ran, 5);
  assert.equal((await repeat({ rounds: 50, between: typed, cfg: { hardToolSpiralLimit: 0 } })).ran, 50);
});
