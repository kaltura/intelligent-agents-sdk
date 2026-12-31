/**
 * Tap-to-talk typed input, and turns that end without speech: empty tap, failed reply, silent reply.
 * Wire shapes follow live captures.
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { KalturaAvatarSession } from '../../src/experience/index.js';
import { FakeSocket, scriptHappyPath, textsEntered } from '../fakes/socket.js';
import { FakeRTCPeerConnection, FakeVideoEl, FakeMediaStreamCtor, fakeGetUserMedia } from '../fakes/rtc.js';

const CONV_KS = 'djJ8' + Buffer.from('v2|123|geniegpcid:1222').toString('base64url');
const settle = () => new Promise((r) => globalThis.setImmediate(r));

/** A connected session, past its opening line. */
async function connected({ tap = false, cfg = {} } = {}) {
  FakeRTCPeerConnection.reset();
  const socket = new FakeSocket();
  const session = new KalturaAvatarSession({
    token: CONV_KS, srsBaseUrl: 'https://srs.example', turnServerUrl: 'turn.example.com',
    videoEl: new FakeVideoEl({ autoCanPlay: true }), socketFactory: () => socket, rtcConstructor: FakeRTCPeerConnection,
    fetch: async () => ({ ok: true, status: 201, text: async () => 'v=0\r\nanswer\r\n', headers: { get: () => 'https://srs/whep/resource/1' } }),
    getUserMedia: fakeGetUserMedia(), mediaStreamConstructor: FakeMediaStreamCtor, ...cfg,
  });
  scriptHappyPath(socket, { clientConfig: { languageCode: 'en', isTapToTalk: tap } });
  await session.connect();
  socket.server('stvStartedTalking', {});
  socket.server('stvFinishedTalking', { agentContent: '' });
  socket.emitted.length = 0;
  return { session, socket };
}

const events = (session, ...names) => { const seen = []; for (const n of names) session.on(n, (p) => seen.push([n, p])); return seen; };
const wire = (socket) => socket.emitted.filter((e) => /^(tapToTalk|onTextEntered)/.test(e.event)).map((e) => (e.event === 'onTextEntered' ? e.payload.text || 'marker' : e.event));
const start = (socket, speechId) => socket.server('agent_start_speech', { speechId, turnId: speechId, isNewTurn: false });
const seg = (socket, speechId, type, content = '', extra = {}) => socket.server('agent_raw_text', { speechId, delta: JSON.stringify({ type, content, ...extra }) });
const end = (socket, speechId) => socket.server('agent_end_turn', { speechId, turnId: speechId });
const talk = (socket, agentContent) => { socket.server('stvStartedTalking', {}); socket.server('stvFinishedTalking', { agentContent }); };

test('tap mode: speak() sends the text inside a tap; open mic sends it bare', async () => {
  const tap = await connected({ tap: true });
  await tap.session.speak('hello');
  assert.deepEqual(wire(tap.socket), ['tapToTalkStart', 'marker', 'hello', 'tapToTalkEnd']);
  const open = await connected();
  await open.session.speak('hello');
  assert.deepEqual(wire(open.socket), ['marker', 'hello']);
  tap.session.disconnect(); open.session.disconnect();
});

test('tap mode: a second speak() is held until the first reply starts to talk, then sent', async () => {
  const { session, socket } = await connected({ tap: true });
  await session.speak('one');
  let sent = null;
  const p = session.speak('two').then((v) => { sent = v; });
  const q = session.speak('three');
  await settle();
  assert.deepEqual(textsEntered(socket), ['one'], 'held: two close turns are never spoken');
  socket.server('stvStartedTalking', {});   // no reply id yet: this is not the pending reply
  assert.deepEqual(textsEntered(socket), ['one']);
  start(socket, 's1');
  socket.server('stvStartedTalking', {});
  await Promise.all([p, q]);
  assert.equal(sent, true);
  assert.deepEqual(textsEntered(socket), ['one', 'two\nthree']);
  session.disconnect();
});

test('tap mode: the finish of the reply being replaced does not release the next held text', async () => {
  const { session, socket } = await connected({ tap: true });
  await session.speak('one');
  const p = session.speak('two');
  await settle();
  start(socket, 's1');
  socket.server('stvStartedTalking', {});
  await p;
  const q = session.speak('three');
  await settle();
  // Live order: the replaced reply's stop events arrive before the next reply starts.
  socket.server('agentInterrupted', {});
  socket.server('stvFinishedTalking', { agentContent: 'first reply' });
  assert.deepEqual(textsEntered(socket), ['one', 'two']);
  start(socket, 's2');
  socket.server('stvStartedTalking', {});
  await q;
  assert.deepEqual(textsEntered(socket), ['one', 'two', 'three']);
  session.disconnect();
});

test('tap mode: held text goes out when the pending reply ends with no speech: empty finish, error, waiting tool', async () => {
  for (const finish of [
    (s) => s.server('stvFinishedTalking', { agentContent: '' }),
    (s) => seg(s, 's1', 'error', 'Internal server error'),
    (s) => seg(s, 's1', 'tool', 'show_form {}', { tool_metadata: { id: 't1', wait_for_response: true } }),
  ]) {
    const { session, socket } = await connected({ tap: true });
    await session.speak('one');
    const p = session.speak('two');
    await settle();
    start(socket, 's1');
    await settle();
    assert.deepEqual(textsEntered(socket), ['one'], 'held until the reply ends');
    finish(socket);
    assert.equal(await p, true);
    assert.deepEqual(textsEntered(socket), ['one', 'two']);
    session.disconnect();
  }
});

test('tap mode: a text-only reply releases held text shortly after it ends, and a reply that never comes after 30 s', async () => {
  for (const [finish, waitMs] of [[(s) => end(s, 's1'), 3000], [() => {}, 30000]]) {
    const { session, socket } = await connected({ tap: true, cfg: { brainStallMs: 0 } });
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      await session.speak('one');
      const p = session.speak('two');
      await settle();
      start(socket, 's1');
      finish(socket);
      mock.timers.tick(waitMs - 1);
      assert.deepEqual(textsEntered(socket), ['one'], 'not yet');
      mock.timers.tick(1);
      assert.equal(await p, true);
      assert.deepEqual(textsEntered(socket), ['one', 'two']);
    } finally { mock.timers.reset(); }
    session.disconnect();
  }
});

test('tap mode: text held during a voice tap turn goes out when that reply talks', async () => {
  const { session, socket } = await connected({ tap: true });
  session.startTapToTalk();
  session.endTapToTalk();
  const p = session.speak('typed');
  await settle();
  assert.deepEqual(textsEntered(socket), []);
  start(socket, 's1');
  socket.server('stvStartedTalking', {});
  await p;
  assert.deepEqual(textsEntered(socket), ['typed']);
  session.disconnect();
});

test('tap mode: interrupt() sends an empty tap while a reply talks or is pending, and only the marker when idle', async () => {
  const { session, socket } = await connected({ tap: true });
  session.interrupt();
  assert.deepEqual(wire(socket), ['marker']);
  socket.emitted.length = 0;
  socket.server('stvStartedTalking', {});
  session.interrupt();
  assert.deepEqual(wire(socket), ['tapToTalkStart', 'tapToTalkEnd']);
  socket.server('stvFinishedTalking', { agentContent: 'x' });
  await session.speak('one');
  const p = session.speak('two');
  await settle();
  socket.emitted.length = 0;
  session.interrupt();
  await settle();
  assert.deepEqual(wire(socket), ['tapToTalkStart', 'tapToTalkEnd']);
  end(socket, 's-one');
  await p;
  assert.deepEqual(wire(socket), ['tapToTalkStart', 'tapToTalkEnd', 'tapToTalkStart', 'marker', 'two', 'tapToTalkEnd']);
  session.disconnect();
});

test('tap mode: after interrupting a reply that has not talked, typed text waits for that reply to end', async () => {
  const { session, socket } = await connected({ tap: true });
  await session.speak('q');
  start(socket, 's1');
  session.interrupt();
  const p = session.speak('one');
  await settle();
  assert.deepEqual(textsEntered(socket), ['q'], 'sent now it would never be spoken');
  end(socket, 's1');
  await p;
  assert.deepEqual(textsEntered(socket), ['q', 'one']);
  assert.equal(session.responsePending, true);
  session.disconnect();
});

test('tap mode: a stopped reply that reports no end releases held text after 3 s', async (t) => {
  const { session, socket } = await connected({ tap: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await session.speak('q');
  session.interrupt();
  session.speak('one');
  await settle();
  t.mock.timers.tick(3000);
  assert.deepEqual(textsEntered(socket), ['q', 'one']);
  session.disconnect();
});

test('tap mode: text released by a waiting client tool keeps its pending signal', async () => {
  const { session, socket } = await connected({ tap: true });
  await session.speak('one');
  const p = session.speak('two');
  await settle();
  start(socket, 's1');
  seg(socket, 's1', 'tool', 'show_form {}', { tool_metadata: { id: 't1', wait_for_response: true } });
  await p;
  assert.deepEqual(textsEntered(socket), ['one', 'two']);
  assert.equal(session.responsePending, true);
  session.disconnect();
});

test('a cold reconnect keeps held text until the new opening ends, and forgets the old reply wait', async () => {
  const { session, socket } = await connected({ tap: true });
  await session.speak('one');
  let sent = null;
  const p = session.speak('two').then((v) => { sent = v; });
  await settle();
  const rebuild = session._coldReconnect('test');
  await settle();
  await rebuild;
  assert.equal(sent, null);
  assert.deepEqual(textsEntered(socket), ['one']);
  socket.server('stvStartedTalking', {});
  socket.server('stvFinishedTalking', { agentContent: 'Hi again.' });
  await settle();
  assert.equal(sent, true, 'sent when the opening ends, not after the old 30 s wait');
  await p;
  assert.deepEqual(textsEntered(socket), ['one', 'two']);
  session.disconnect();
});

test('a cold reconnect during the opening does not double the opening text', async () => {
  const { session, socket } = await connected();
  const stops = events(session, 'avatarStopTalking');
  const opening = (room) => socket.server('generatingSpeech', { speechId: `${room}-approved-permissions`, text: 'Hi there. ' });
  opening('r1');
  await session._coldReconnect('test');
  opening('r2');
  socket.server('stvStartedTalking', {});
  socket.server('stvFinishedTalking', {});
  assert.equal(stops.at(-1)[1].text, 'Hi there. ');
  session.disconnect();
});

test('tap mode: disconnect() resolves held text with false', async () => {
  const { session } = await connected({ tap: true });
  await session.speak('one');
  const p = session.speak('two');
  await settle();
  session.disconnect();
  assert.equal(await p, false);
});

for (const [name, finish] of [
  ['an empty tap', (session, socket) => { session.startTapToTalk(); session.endTapToTalk(); socket.server('stvFinishedTalking', { agentContent: '' }); }],
  ['a reply with no audio', async (session, socket) => { await session.speak('x'); socket.server('agentTurnToTalk', { userTranscription: 'x' }); socket.server('stvFinishedTalking', { agentContent: '' }); }],
]) {
  test(`${name} settles responsePending and stops brainStalled`, async () => {
    const { session, socket } = await connected({ tap: true, cfg: { brainStallMs: 1000 } });
    const seen = events(session, 'brainStalled', 'responseSettled');
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      await finish(session, socket);
      await settle();
      mock.timers.tick(5000);
    } finally { mock.timers.reset(); }
    assert.equal(session.responsePending, false);
    assert.deepEqual(seen.map(([n]) => n).filter((n) => n === 'brainStalled'), []);
    session.disconnect();
  });
}

test('an error segment ends the turn with turnFailed, once, and no other warning or brainStalled', async () => {
  const { session, socket } = await connected({ cfg: { brainStallMs: 1000, requestVars: { name: 'a' }, speechStartGraceMs: 100 } });
  const seen = events(session, 'turnFailed', 'brainStalled', 'warning');
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    for (const id of ['s1', 's2']) {   // the second failure in a row must be quiet too
      await session.speak('hi');
      start(socket, id);
      seg(socket, id, 'error', 'Internal server error');
      seg(socket, id, 'error', 'again');
      end(socket, id);
      socket.server('stvFinishedGenerating', { speechId: id });
      await settle();
      mock.timers.tick(5000);
    }
  } finally { mock.timers.reset(); }
  assert.deepEqual(seen.map(([n, p]) => [n, p.speechId]), [['turnFailed', 's1'], ['turnFailed', 's2']]);
  assert.equal(seen[0][1].error.code, 'stream_error');
  assert.match(seen[0][1].error.detail, /Internal server error/);
  assert.equal(session.responsePending, false);
  session.disconnect();
});

test('an exact repeat of generatingSpeech is reported once', async () => {
  const { session, socket } = await connected();
  const seen = events(session, 'transcript');
  const say = (speechId, text) => socket.server('generatingSpeech', { speechId, text });
  say('s1', 'Hello there.'); say('s1', 'Hello there.'); say('s1', ' More.'); say('s2', ' More.');
  assert.deepEqual(seen.map(([, t]) => [t.speechId, t.text]), [['s1', 'Hello there.'], ['s1', ' More.'], ['s2', ' More.']]);
  session.disconnect();
});

test('the stop event of a spoken opening carries its text, although the server sends none', async () => {
  const { session, socket } = await connected();
  const stops = events(session, 'avatarStopTalking');
  const opening = 'ab12-approved-permissions';
  const say = (speechId, text) => socket.server('generatingSpeech', { speechId, text });
  say(opening, 'Hi. '); say(opening, 'Ask me anything.'); talk(socket, '');
  say(opening, 'Never played.'); socket.server('stvFinishedTalking', { agentContent: '' });
  say('s1', 'A reply.'); talk(socket, '');
  assert.deepEqual(stops.map(([, p]) => p.text), ['Hi. Ask me anything.', '', '']);
  session.disconnect();
});

const toolCall = (socket, speechId, content, id) => seg(socket, speechId, 'tool', content, id ? { tool_metadata: { id, wait_for_response: true, type: 'client' } } : {});
const FORM_META = { id: 'f1', wait_for_response: true, type: 'client', args: { form_id: 0, sections: [{ title: 'Team', fields: [{ key: 'team_size', type: 'number' }, { key: 'note', type: 'text' }] }] } };

test('no brainStalled while a client tool waits for the app, and the watch resumes once it is answered', async () => {
  let status = 201;
  const { session, socket } = await connected({ cfg: {
    brainStallMs: 1000,
    fetch: async (url) => {
      const code = String(url).includes('tool_response') ? status : 201;
      return { ok: code < 400, status: code, text: async () => 'v=0\r\nanswer\r\n', headers: { get: () => 'https://srs/whep/resource/1' } };
    },
  } });
  const seen = events(session, 'brainStalled');
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await session.speak('show me the form');
    start(socket, 's1');
    toolCall(socket, 's1', 'ask_form {}', 'c1');
    end(socket, 's1');
    mock.timers.tick(60000);
    assert.equal(seen.length, 0, 'the viewer is filling in the form');
    status = 422;
    assert.equal((await session.respondToTool('c1', { a: 1 })).ok, false);
    mock.timers.tick(5000);
    assert.equal(seen.length, 0, 'a refused answer leaves the form open');
    status = 201;
    assert.equal((await session.respondToTool('c1', { a: 1 })).ok, true);
    mock.timers.tick(999);
    assert.equal(seen.length, 0, 'the reply gets a full window');
    mock.timers.tick(1);
    assert.equal(seen.length, 1, 'a reply that never comes is still reported');
  } finally { mock.timers.reset(); }
  session.disconnect();
});

test('a new turn, or ten minutes, ends the quiet wait for a client tool', async () => {
  let t = 0;
  const { session, socket } = await connected({ cfg: { brainStallMs: 1000, now: () => t } });
  const seen = events(session, 'brainStalled');
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await session.speak('show me the form');
    start(socket, 's1');
    toolCall(socket, 's1', 'ask_form {}', 'c1');
    await session.speak('hello?');
    mock.timers.tick(1000);
    assert.equal(seen.length, 1, 'the new turn is watched');
    start(socket, 's2');
    toolCall(socket, 's2', 'ask_other {}', 'c2');
    mock.timers.tick(5000);
    assert.equal(seen.length, 1);
    t = 11 * 60_000;
    mock.timers.tick(1000);
    assert.equal(seen.length, 2, 'the server has moved on by now');
  } finally { mock.timers.reset(); }
  session.disconnect();
});

test('respondToTool refuses a non-number for a number field of a form, and keeps the call open', async () => {
  const { session, socket } = await connected();
  await session.speak('show me the form');
  start(socket, 's1');
  seg(socket, 's1', 'tool', 'show_user_properties_form {"form_id": 0}', { tool_metadata: FORM_META });
  for (const bad of ['abc', '12a', true, Number.NaN]) {
    await assert.rejects(() => session.respondToTool('f1', { team_size: bad }), (e) => e.code === 'bad_request' && /team_size/.test(e.detail), String(bad));
  }
  assert.deepEqual(await session.respondToTool('f1', { team_size: '7', note: 'abc' }), { ok: true });
  session.disconnect();
});

test('by voice, a silent reply that is then added to does not run the same call twice; saying it again does', async () => {
  const { session, socket } = await connected();
  const calls = [];
  session.on('toolCall', (c) => calls.push(c.args.item));
  const reply = (id, words, items) => {
    start(socket, `${id}-transcript-${words}`);
    for (const item of items) toolCall(socket, `${id}-transcript-${words}`, `add_item {"item": "${item}"}`);
    end(socket, `${id}-transcript-${words}`);
  };
  reply('a1', 'Add apples.', ['apples']);
  reply('a2', 'Add apples. And add pears.', ['apples', 'pears']);
  assert.deepEqual(calls, ['apples', 'pears'], 'apples once');
  reply('a3', 'Add apples. And add pears. And add pears.', ['apples', 'pears']);
  assert.deepEqual(calls, ['apples', 'pears', 'apples', 'pears'], 'a repeated command runs again');
  session.disconnect();
});
