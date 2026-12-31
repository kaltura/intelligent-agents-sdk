// A refused session (`unsupportedClient`) fails every pending setup wait at once, never on the wait's
// own timer. The error event keeps firing as before. A live session keeps ending through the server's
// disconnect. Fake socket, fake RTC, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KalturaAvatarSession } from '../../src/experience/index.js';
import { FakeSocket, scriptHappyPath } from '../fakes/socket.js';
import { FakeRTCPeerConnection, FakeVideoEl, fakeGetUserMedia, FakeMediaStreamCtor } from '../fakes/rtc.js';
import { fakeWhepFetch } from '../fakes/whep.js';
import { newAvatarSession as newSession, asrPeer } from '../fakes/avatar-session.js';
import '../fakes/offline-websocket.js';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const SHORT = { serverConnect: 2000, joinRoom: 2000, joinComplete: 2000, asr: 2000 };

/** Collect unhandled rejections for the duration of a test (node would otherwise crash the run). */
function trapUnhandled() {
  const seen = [];
  const h = (r) => seen.push(r);
  process.on('unhandledRejection', h);
  return { seen, off: () => process.off('unhandledRejection', h) };
}

/** Poll `pred` every tick until it holds (bounded, so a regression fails instead of hanging). */
async function until(pred, what) {
  for (let i = 0; i < 500; i++) { if (pred()) return; await delay(1); }
  assert.fail(`timed out waiting for: ${what}`);
}

/** Run a test body with an unhandled-rejection trap that must stay empty. */
const trapped = (fn) => async () => {
  const trap = trapUnhandled();
  try { await fn(); await delay(20); assert.deepEqual(trap.seen, []); } finally { trap.off(); }
};

/** Deliver `unsupportedClient { code: 'X' }` in place of the server's next `event` frames. */
function refuseInstead(socket, ...events) {
  const real = socket.server.bind(socket);
  socket.server = (ev, payload) => (events.includes(ev) ? real('unsupportedClient', { code: 'X' }) : real(ev, payload));
}

/** Time a rejection: resolves `{ err, ms }`. @param {() => Promise<any>} fn */
async function timedReject(fn) {
  const t0 = Date.now();
  try { await fn(); } catch (err) { return { err, ms: Date.now() - t0 }; }
  return assert.fail('expected a rejection');
}

const assertRefused = (err, ms, what) => {
  assert.ok(ms < 1000, `${what}: settled on the frame, not on a step timer (${ms} ms)`);
  assert.equal(err.code, 'unsupported_client', what);
  assert.equal(err.phase, 'connect');
  assert.equal(err.retryable, false);
  assert.ok(!String(err.detail).includes('X'), 'the server payload is not copied into the detail');
};

function heldPostFetch() {
  const calls = [];
  let resolvePost = null;
  const fetch = (url, init) => {
    calls.push({ url, method: init?.method, signal: init?.signal });
    if (init?.method === 'DELETE') return Promise.resolve({ ok: true, status: 200 });
    return new Promise((r) => { resolvePost = r; });
  };
  return { fetch, calls, deletes: () => calls.filter((c) => c.method === 'DELETE').map((c) => c.url), resolvePost: (res) => resolvePost(res) };
}
const lateAnswer = (location) => ({ ok: true, status: 201, text: async () => 'v=0\r\nlate\r\n', headers: { get: (h) => (h === 'Location' ? location : null) } });

// ───────────────────────── connect() ─────────────────────────

test('unsupportedClient before onServerConnected rejects connect() at once', trapped(async () => {
  const { session, socket } = newSession({ cfg: { timeouts: SHORT } });
  scriptHappyPath(socket);
  refuseInstead(socket, 'onServerConnected');
  const { err, ms } = await timedReject(() => session.connect());
  assertRefused(err, ms, 'serverConnect wait');
  assert.ok(err.timings, 'timings attached like any other connect() rejection');
  assert.equal(session.state, 'error');
  assert.equal(session._pendingAwaits.size, 0);
}));

test('unsupportedClient during the join wait rejects at once', trapped(async () => {
  const { session, socket } = newSession({ cfg: { timeouts: SHORT } });
  scriptHappyPath(socket);
  refuseInstead(socket, 'clientConfiguration', 'joinComplete');
  const { err, ms } = await timedReject(() => session.connect());
  assertRefused(err, ms, 'join wait');
  assert.equal(session._pendingAwaits.size, 0);
}));

test('unsupportedClient while waiting for a free avatar rejects at once and leaves no timer', trapped(async () => {
  const intervals = [], cleared = new Set();
  const realSet = globalThis.setInterval, realClear = globalThis.clearInterval;
  globalThis.setInterval = (...a) => { const h = realSet(...a); intervals.push(h); return h; };
  globalThis.clearInterval = (h) => { cleared.add(h); return realClear(h); };
  try {
    const { session, socket } = newSession({ cfg: { timeouts: SHORT } });
    scriptHappyPath(socket);
    refuseInstead(socket, 'stvNewSession');
    const { err, ms } = await timedReject(() => session.connect());
    assertRefused(err, ms, 'capacity wait');
    assert.equal(session._pendingAwaits.size, 0);
    assert.equal(session._capacityTimer, null);
    assert.ok(intervals.length > 0, 'the capacity guard ran');
    assert.ok(intervals.every((h) => cleared.has(h)), 'every interval it started was cleared');
  } finally { globalThis.setInterval = realSet; globalThis.clearInterval = realClear; }
}));

test('unsupportedClient during the ASR wait rejects at once and closes both peers', trapped(async () => {
  const { session, socket } = newSession({ cfg: { timeouts: SHORT } });
  scriptHappyPath(socket);
  refuseInstead(socket, 'asr-webrtc-ready');
  const { err, ms } = await timedReject(() => session.connect());
  assertRefused(err, ms, 'ASR wait');
  assert.ok(FakeRTCPeerConnection.instances.length > 0);
  assert.ok(FakeRTCPeerConnection.instances.every((pc) => pc.closed), 'every peer is closed');
}));

test('unsupportedClient while the WHEP request is in flight rejects at once and releases a late answer once', trapped(async () => {
  const whep = heldPostFetch();
  const { session, socket } = newSession({ fetch: whep.fetch, cfg: { timeouts: SHORT } });
  scriptHappyPath(socket);
  const connecting = session.connect();
  const settled = timedReject(() => connecting);
  await until(() => whep.calls.length === 1 && socket.didEmit('asr-webrtc-offer'), 'WHEP POST out, ASR lane started');
  await delay(20);
  socket.server('unsupportedClient', { code: 'X' });
  const { err, ms } = await settled;
  assert.ok(ms < 1000);
  assert.equal(err.code, 'unsupported_client');
  assert.equal(whep.calls[0].signal?.aborted, true, 'the abort signal reached the fetch');
  assert.equal(session._whepLocation, null);
  whep.resolvePost(lateAnswer('/whep/resource/after-refusal'));
  await delay(20);
  assert.deepEqual(whep.deletes(), ['https://srs.example/whep/resource/after-refusal'], 'one DELETE for the late answer');
  assert.equal(session._whepLocation, null);
}));

test('unsupportedClient after the microphone step, while the first frame is awaited, rejects at once', trapped(async () => {
  const videoEl = new FakeVideoEl({ rvfc: true });
  const { session, socket } = newSession({ videoEl, cfg: { timeouts: SHORT } });
  scriptHappyPath(socket);
  const connecting = session.connect();
  const settled = timedReject(() => connecting);
  await until(() => session._timings?.asrReady != null && session._timings?.whepAnswer != null, 'ASR ready and WHEP answered, no frame yet');
  await delay(20);
  socket.server('unsupportedClient', { code: 'X' });
  videoEl.fireFrame();   // a frame after the refusal must not let connect() succeed
  const { err, ms } = await settled;
  assertRefused(err, ms, 'first-frame wait');
  assert.equal(session.state, 'error');
  assert.equal(session._pendingAwaits.size, 0);
  assert.equal(session._cancelStvPlayable, null, 'the first-frame gate is released');
}));

test('unsupportedClient during the first-frame re-subscribe rejects at once, with no degraded media', trapped(async () => {
  const posts = [];
  const fetch = (url, init) => {
    if (init?.method === 'DELETE') return Promise.resolve({ ok: true, status: 200 });
    posts.push(init?.signal);
    if (posts.length > 1) return new Promise(() => { /* the re-subscribe is never answered */ });
    return Promise.resolve(lateAnswer('/whep/resource/first'));
  };
  const videoEl = new FakeVideoEl({ rvfc: true });
  const { session, socket } = newSession({ videoEl, fetch, cfg: { timeouts: { ...SHORT, firstFrame: 100 } } });
  scriptHappyPath(socket);
  const seen = [];
  session.on('warning', (w) => seen.push(w.code));
  session.on('mediaReady', (m) => seen.push(`mediaReady:${m.degraded ? 'degraded' : 'ok'}`));
  const connecting = session.connect();
  const settled = timedReject(() => connecting);
  await until(() => posts.length === 2 && session._timings?.asrReady != null, 'ASR ready, re-subscribe request out');
  socket.server('unsupportedClient', { code: 'X' });
  const { err, ms } = await settled;
  assertRefused(err, ms, 're-subscribe');
  assert.equal(posts[1]?.aborted, true, 'the re-subscribe request was aborted');
  assert.deepEqual(seen, [], 'no media_no_video warning and no degraded mediaReady');
  assert.equal(session.state, 'error');
}));

test('the error event fires once and before the rejection', trapped(async () => {
  const { session, socket } = newSession({ cfg: { timeouts: SHORT } });
  scriptHappyPath(socket);
  refuseInstead(socket, 'onServerConnected');
  const order = [];
  session.on('error', (e) => order.push(`error:${e.code}`));
  await session.connect().catch((e) => order.push(`reject:${e.code}`));
  assert.deepEqual(order, ['error:unsupported_client', 'reject:unsupported_client']);
}));

test('disconnect() mid-handshake still rejects with connect_failed', trapped(async () => {
  const { session, socket } = newSession({ cfg: { timeouts: SHORT } });
  scriptHappyPath(socket);
  const real = socket.server.bind(socket);
  socket.server = (ev, payload) => { if (ev !== 'clientConfiguration' && ev !== 'joinComplete') real(ev, payload); };   // the join is never answered
  const connecting = session.connect();
  await until(() => socket.didEmit('join'), 'join sent');
  session.disconnect();
  const { err, ms } = await timedReject(() => connecting);
  assert.equal(err.code, 'connect_failed');
  assert.ok(ms < 1000);
  assert.equal(session._pendingAwaits.size, 0);
}));

// ───────────────────────── prepare() ─────────────────────────

test('unsupportedClient during prepare() rejects prepare() at once, and a later connect() starts fresh', trapped(async () => {
  FakeRTCPeerConnection.reset();
  const sockets = [];
  const session = new KalturaAvatarSession({
    token: newSession().session._token, srsBaseUrl: 'https://srs.example', turnServerUrl: 'turn.example.com',
    videoEl: new FakeVideoEl({ autoCanPlay: true }), rtcConstructor: FakeRTCPeerConnection,
    fetch: fakeWhepFetch([{}]), getUserMedia: fakeGetUserMedia(), mediaStreamConstructor: FakeMediaStreamCtor,
    timeouts: SHORT,
    socketFactory: () => {
      const s = new FakeSocket();
      scriptHappyPath(s);
      if (sockets.length === 0) refuseInstead(s, 'clientConfiguration', 'joinComplete');
      sockets.push(s);
      return s;
    },
  });
  const { err, ms } = await timedReject(() => session.prepare());
  assertRefused(err, ms, 'prepare()');
  assert.equal(session._prep, null);
  await session.connect();
  assert.equal(sockets.length, 2, 'connect() opened a new socket');
  assert.equal(session.state, 'connected');
  session.disconnect();
}));

// ───────────────────────── config error frame ─────────────────────────────────

test('a config error followed by unsupportedClient rejects connect() at once', trapped(async () => {
  const { session, socket } = newSession({ cfg: { timeouts: SHORT } });
  scriptHappyPath(socket);
  const real = socket.server.bind(socket);
  socket.server = (ev, payload) => {
    if (ev === 'onServerConnected') { real('configNotice', { reason: 'R', message: 'M' }); real('unsupportedClient', { code: 'X' }); return; }
    real(ev, payload);
  };
  const { err, ms } = await timedReject(() => session.connect());
  assertRefused(err, ms, 'config error then refusal');
  assert.ok(!/\b[RM]\b/.test(`${err.detail} ${JSON.stringify(err.toJSON())}`), 'the reason and message are not surfaced');
}));

test('a config error alone changes nothing', trapped(async () => {
  const { session, socket } = newSession({ cfg: { timeouts: { ...SHORT, serverConnect: 300 } } });
  scriptHappyPath(socket);
  const real = socket.server.bind(socket);
  socket.server = (ev, payload) => {
    if (ev === 'onServerConnected') { real('configNotice', { reason: 'R', message: 'M' }); return; }
    real(ev, payload);
  };
  const errors = [];
  session.on('error', (e) => errors.push(e.code));
  const { err, ms } = await timedReject(() => session.connect());
  assert.equal(err.code, 'timeout', 'connect() ends on its own timer');
  assert.ok(ms >= 250);
  assert.deepEqual(errors, []);
}));

// ───────────────────────── resume() rebuild ─────────────────────────

test('unsupportedClient during the resume() rebuild rejects resume() at once', trapped(async () => {
  const { session, socket } = newSession({ cfg: { timeouts: SHORT } });
  scriptHappyPath(socket);
  await session.connect();
  const base = socket._onEmit;
  socket.onEmit((ev, p, s) => {
    if (ev === 'stvNewSession') setTimeout(() => socket.server('unsupportedClient', { code: 'X' }), 0);
    else base(ev, p, s);
  });
  const ended = [];
  const errors = [];
  session.on('ended', (p) => ended.push(p.reason));
  session.on('error', (e) => errors.push(e.code));
  session.pause();
  socket.server('pauseSessionExpired', {});
  const { err, ms } = await timedReject(() => session.resume());
  assert.ok(ms < 1000, `resume() settled on the frame (${ms} ms)`);
  assert.equal(err.code, 'unsupported_client');
  assert.deepEqual(ended, ['resume_failed']);
  assert.deepEqual(errors, ['unsupported_client'], 'one error event, as on connect()');
}));

// ───────────────────────── cold reconnect ─────────────────────────

async function coldSession() {
  FakeRTCPeerConnection.reset();
  const socket = new FakeSocket();
  const session = new KalturaAvatarSession({
    token: newSession().session._token, srsBaseUrl: 'https://srs.example', turnServerUrl: 'turn.example.com',
    videoEl: new FakeVideoEl({ autoCanPlay: true }), socketFactory: () => socket, rtcConstructor: FakeRTCPeerConnection,
    fetch: fakeWhepFetch([{}]), getUserMedia: fakeGetUserMedia(), mediaStreamConstructor: FakeMediaStreamCtor, networkAware: false,
    timeouts: { ...SHORT, coldBackoff: 20 },
  });
  scriptHappyPath(socket, { resumingOnRecreate: false });
  await session.connect();
  const ev = [];
  for (const e of ['reconnecting', 'reconnected', 'ended', 'error']) session.on(e, (p) => ev.push(e === 'ended' ? `ended:${p.reason}` : e === 'error' ? `error:${p.code}` : e));
  return { session, socket, ev };
}

test('unsupportedClient during a cold reconnect fails the attempt at once (reconnect_failed)', trapped(async () => {
  const { session, socket, ev } = await coldSession();
  refuseInstead(socket, 'clientConfiguration', 'joinComplete');
  const t0 = Date.now();
  socket.dropAndRecover('transport close', { recovered: false });
  await until(() => ev.includes('ended:reconnect_failed'), 'the reconnect gave up');
  assert.ok(Date.now() - t0 < 1000, 'both attempts failed on the frame');
  assert.deepEqual(ev.filter((e) => e !== 'error:unsupported_client'), ['reconnecting', 'error:reconnect_failed', 'ended:reconnect_failed']);
  assert.equal(session.state, 'disconnected');
}));

test('unsupportedClient during a cold reconnect, then a server disconnect: the session ends', trapped(async () => {
  const { session, socket, ev } = await coldSession();
  const real = socket.server.bind(socket);
  socket.server = (e, p) => {
    if (e === 'clientConfiguration' || e === 'joinComplete') { real('unsupportedClient', { code: 'X' }); real('disconnect', 'io server disconnect'); return; }
    real(e, p);
  };
  const t0 = Date.now();
  socket.dropAndRecover('transport close', { recovered: false });
  await until(() => ev.some((e) => e.startsWith('ended:')), 'the session ended');
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(ev.find((e) => e.startsWith('ended:')), 'ended:io server disconnect');
  assert.equal(session.state, 'disconnected');
}));

// ───────────────────────── live session ─────────────────────────

test('unsupportedClient while connected only emits error', trapped(async () => {
  const { session, socket } = newSession({ cfg: { timeouts: SHORT } });
  scriptHappyPath(socket);
  await session.connect();
  const errors = [];
  session.on('error', (e) => errors.push(e.code));
  socket.server('unsupportedClient', { code: 'X' });
  assert.deepEqual(errors, ['unsupported_client']);
  assert.equal(session.state, 'connected');
  session.disconnect();
}));

test('unsupportedClient during a media recovery keeps today\'s end', trapped(async () => {
  const { session, socket } = newSession({ cfg: { timeouts: SHORT } });
  scriptHappyPath(socket);
  await session.connect();
  const base = socket._onEmit;
  socket.onEmit((ev, p, s) => {
    if (ev === 'asr-webrtc-offer' && p?.is_reconnect) {
      // Two frames on two ticks, like the wire: the refusal first, the socket close after it.
      setTimeout(() => { socket.server('unsupportedClient', { code: 'X' }); setTimeout(() => socket.server('disconnect', 'io server disconnect'), 5); }, 0);
    } else base(ev, p, s);
  });
  const seen = [];
  session.on('ended', (p) => seen.push(`ended:${p.reason}`));
  session.on('reconnecting', () => seen.push('reconnecting'));
  session.on('connectivityChanged', (p) => { if (p.state === 'recover_failed') seen.push('recover_failed'); });
  asrPeer().setIce('failed');
  await until(() => seen.length > 0, 'the session ended');
  await delay(50);
  assert.deepEqual(seen, ['ended:io server disconnect']);
  assert.equal(session.state, 'disconnected');
}));

// ───────────────────────── serverCode ─────────────────────────
// The refusal payload's `code` rides on `err.serverCode` when it is enum-shaped. `err.code` never changes,
// and no other part of the frame (reason, message, extra fields) reaches the error.

/** Refuse the next `onServerConnected` with `payload` (omit to send none). */
function refuseWith(socket, ...args) {
  const real = socket.server.bind(socket);
  socket.server = (ev, payload) => (ev === 'onServerConnected' ? real('unsupportedClient', ...args) : real(ev, payload));
}

const SERVER_CODES = ['INVALID_KS', 'USAGE_LIMIT_EXCEEDED', 'INTERNAL_ERROR', 'A', '_', 'A'.repeat(64)];
for (const code of SERVER_CODES) {
  test(`unsupportedClient { code: ${code.length > 20 ? '64 chars' : code} } sets serverCode on the rejection and the error event`, trapped(async () => {
    const { session, socket } = newSession({ cfg: { timeouts: SHORT } });
    scriptHappyPath(socket);
    refuseWith(socket, { code });
    const events = [];
    session.on('error', (e) => events.push(e));
    const { err, ms } = await timedReject(() => session.connect());
    assertRefused(err, ms, 'serverCode');
    assert.equal(err.serverCode, code);
    assert.equal(events.length, 1);
    assert.equal(events[0].code, 'unsupported_client');
    assert.equal(events[0].serverCode, code);
    assert.equal(err.toJSON().serverCode, code);
    assert.ok(!String(err.message).includes(code) && !String(err.detail).includes(code), 'the code is not copied into the message');
  }));
}

const BAD_PAYLOADS = [
  ['no payload', []],
  ['null payload', [null]],
  ['string payload', ['INVALID_KS']],
  ['number payload', [42]],
  ['array payload', [['INVALID_KS']]],
  ['no code property', [{ reason: 'R' }]],
  ['non-string code', [{ code: 7 }]],
  ['object code', [{ code: { x: 'INVALID_KS' } }]],
  ['lowercase code', [{ code: 'invalid_ks' }]],
  ['mixed-case code', [{ code: 'Invalid_KS' }]],
  ['empty code', [{ code: '' }]],
  ['65-char code', [{ code: 'A'.repeat(65) }]],
  ['code with a space', [{ code: 'INVALID KS' }]],
  ['code with a digit', [{ code: 'ERR_4' }]],
  ['code with a newline', [{ code: 'INVALID_KS\n' }]],
];
for (const [name, args] of BAD_PAYLOADS) {
  test(`unsupportedClient with ${name}: no serverCode, code unchanged`, trapped(async () => {
    const { session, socket } = newSession({ cfg: { timeouts: SHORT } });
    scriptHappyPath(socket);
    refuseWith(socket, ...args);
    const events = [];
    session.on('error', (e) => events.push(e));
    const { err, ms } = await timedReject(() => session.connect());
    assert.ok(ms < 1000);
    assert.equal(err.code, 'unsupported_client');
    assert.equal(err.serverCode, undefined);
    assert.ok(!('serverCode' in err.toJSON()));
    assert.equal(events[0].serverCode, undefined);
  }));
}

test('a server code that equals an SDK code stays in serverCode and never replaces code', trapped(async () => {
  const { session, socket } = newSession({ cfg: { timeouts: SHORT } });
  scriptHappyPath(socket);
  refuseWith(socket, { code: 'TIER_EXCEEDED' });
  const { err } = await timedReject(() => session.connect());
  assert.equal(err.code, 'unsupported_client');
  assert.equal(err.serverCode, 'TIER_EXCEEDED');
  assert.equal(err.status, undefined);
}));

test('the other frame fields never reach the error', trapped(async () => {
  const { session, socket } = newSession({ cfg: { timeouts: SHORT } });
  scriptHappyPath(socket);
  refuseWith(socket, { code: 'INVALID_KS', reason: 'LEAKY_REASON', message: 'LEAKY_MESSAGE', ks: 'LEAKY_KS' });
  const { err } = await timedReject(() => session.connect());
  assert.ok(!/LEAKY/.test(`${err.message} ${err.detail} ${JSON.stringify(err.toJSON())}`));
  assert.equal(err.body, undefined);
}));

test('the error never contains the KS', trapped(async () => {
  const { session, socket } = newSession({ cfg: { timeouts: SHORT } });
  scriptHappyPath(socket);
  refuseWith(socket, { code: 'INVALID_KS' });
  const { err } = await timedReject(() => session.connect());
  const ks = session._token;
  assert.ok(ks && ks.length > 8);
  assert.ok(!`${err.message} ${err.detail} ${JSON.stringify(err.toJSON())} ${err.stack}`.includes(ks));
}));

test('serverCode is set when the refusal arrives while connected', trapped(async () => {
  const { session, socket } = newSession({ cfg: { timeouts: SHORT } });
  scriptHappyPath(socket);
  await session.connect();
  const errors = [];
  session.on('error', (e) => errors.push(e));
  socket.server('unsupportedClient', { code: 'USAGE_LIMIT_EXCEEDED' });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'unsupported_client');
  assert.equal(errors[0].serverCode, 'USAGE_LIMIT_EXCEEDED');
  session.disconnect();
}));

test('serverCode is set on resume() and on prepare() rejections', trapped(async () => {
  const a = newSession({ cfg: { timeouts: SHORT } });
  scriptHappyPath(a.socket);
  await a.session.connect();
  const base = a.socket._onEmit;
  a.socket.onEmit((ev, p, s) => {
    if (ev === 'stvNewSession') setTimeout(() => a.socket.server('unsupportedClient', { code: 'INTERNAL_ERROR' }), 0);
    else base(ev, p, s);
  });
  a.session.pause();
  a.socket.server('pauseSessionExpired', {});
  const r = await timedReject(() => a.session.resume());
  assert.equal(r.err.serverCode, 'INTERNAL_ERROR');

  const b = newSession({ cfg: { timeouts: SHORT } });
  scriptHappyPath(b.socket);
  refuseWith(b.socket, { code: 'INVALID_KS' });
  const p = await timedReject(() => b.session.prepare());
  assert.equal(p.err.code, 'unsupported_client');
  assert.equal(p.err.serverCode, 'INVALID_KS');
}));

test('a cold reconnect refusal carries serverCode on the error event', trapped(async () => {
  const { session, socket, ev } = await coldSession();
  const errs = [];
  session.on('error', (e) => errs.push(e));
  const real = socket.server.bind(socket);
  socket.server = (e, p) => (e === 'clientConfiguration' || e === 'joinComplete' ? real('unsupportedClient', { code: 'INVALID_KS' }) : real(e, p));
  socket.dropAndRecover('transport close', { recovered: false });
  await until(() => ev.includes('ended:reconnect_failed'), 'the reconnect gave up');
  const refusal = errs.find((e) => e.code === 'unsupported_client');
  assert.equal(refusal.serverCode, 'INVALID_KS');
}));
