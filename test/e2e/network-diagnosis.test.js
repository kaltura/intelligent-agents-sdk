// A connect() whose server handshake gets no answer says why: a filtered network, an offline one, or neither.
// Fake socket, fake fetch, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scriptHappyPath } from '../fakes/socket.js';
import { newAvatarSession } from '../fakes/avatar-session.js';

const CM_HOST = 'conversation.avatar.us.kaltura.ai';
const SHORT = { serverConnect: 200, joinRoom: 200, joinComplete: 200, asr: 200 };

/** A fetch for the probes: answers the hosts in `up`, rejects the rest. */
const probeFetch = (up, calls = []) => async (url) => {
  calls.push(url);
  if (!up.has(new URL(url).hostname)) throw new TypeError('fetch failed');
  return { type: 'opaque' };
};

/** Run a body with the WebSocket global removed, so only the HTTPS probes decide. */
async function withoutWebSocket(fn) {
  const d = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  Object.defineProperty(globalThis, 'WebSocket', { value: undefined, configurable: true, writable: true });
  try { return await fn(); } finally { if (d) Object.defineProperty(globalThis, 'WebSocket', d); else delete globalThis.WebSocket; }
}

test('a handshake that gets no answer on a filtered network: connect() rejects with the same timeout and says why', async () => {
  const { session } = newAvatarSession({ fetch: probeFetch(new Set(['www.kaltura.com'])), cfg: { timeouts: SHORT } });
  const err = await session.connect().then(() => null, (e) => e);
  assert.equal(err.code, 'timeout', 'the code an app already handles does not change');
  assert.equal(err.phase, 'serverConnect');
  assert.equal(err.network.cause, 'filtered');
  assert.deepEqual(err.network.blocked, [CM_HOST]);
  assert.match(err.network.userMessage, /blocking/);
  assert.match(err.network.report, new RegExp(`Not reachable: ${CM_HOST.replaceAll('.', '\\.')}`));
  assert.deepEqual(err.toJSON().network.blocked, [CM_HOST], 'the diagnosis is in the JSON form too');
  assert.equal(session.state, 'error');
});

test('the probes use the conversation host the session was given', async () => {
  const calls = [];
  const { session } = newAvatarSession({ fetch: probeFetch(new Set(['www.kaltura.com']), calls), cfg: { timeouts: SHORT, conversationManagerUrl: 'https://cm.example.test/' } });
  const err = await session.connect().then(() => null, (e) => e);
  assert.deepEqual(err.network.blocked, ['cm.example.test']);
  assert.ok(new Set(calls).has('https://cm.example.test/'));
});

test('a handshake that gets no answer while the hosts answer: reachable', async () => {
  await withoutWebSocket(async () => {
    const { session } = newAvatarSession({ fetch: probeFetch(new Set(['www.kaltura.com', CM_HOST])), cfg: { timeouts: SHORT } });
    const err = await session.connect().then(() => null, (e) => e);
    assert.equal(err.code, 'timeout');
    assert.equal(err.network.cause, 'reachable');
  });
});

test('a failure after the handshake is not a network question: no probes, no diagnosis', async () => {
  const calls = [];
  const { session, socket } = newAvatarSession({ fetch: probeFetch(new Set(), calls), cfg: { timeouts: SHORT } });
  scriptHappyPath(socket);
  socket.onEmit((ev) => { if (ev === 'join') socket.server = () => {}; });   // join is never acknowledged
  const err = await session.connect().then(() => null, (e) => e);
  assert.equal(err.code, 'timeout');
  assert.notEqual(err.phase, 'serverConnect');
  assert.equal(err.network, undefined);
  assert.deepEqual(calls, []);
});

test('disconnect() during the handshake settles at once and sends no probe', async () => {
  const calls = [];
  const { session } = newAvatarSession({ fetch: probeFetch(new Set(), calls), cfg: { timeouts: { ...SHORT, serverConnect: 5000 } } });
  const pending = session.connect().then(() => null, (e) => e);
  await new Promise((r) => setTimeout(r, 20));
  await session.disconnect();
  const err = await pending;
  assert.equal(err.code, 'connect_failed');
  assert.equal(err.network, undefined);
  assert.deepEqual(calls, []);
});

test('a runtime without AbortController still gets the diagnosis, and connect() still rejects with the original code', async () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'AbortController');
  const { session } = newAvatarSession({ fetch: probeFetch(new Set(['www.kaltura.com'])), cfg: { timeouts: SHORT } });
  Object.defineProperty(globalThis, 'AbortController', { value: undefined, configurable: true, writable: true });
  try {
    const err = await session.connect().then(() => null, (e) => e);
    assert.equal(err.code, 'timeout');
    assert.equal(err.network.cause, 'filtered');
  } finally { Object.defineProperty(globalThis, 'AbortController', saved); }
});

test('a custom fetch that never answers cannot hold connect() past the probe limit', async () => {
  const { session } = newAvatarSession({ fetch: () => new Promise(() => {}), cfg: { timeouts: SHORT } });
  const t0 = Date.now();
  const err = await session.connect().then(() => null, (e) => e);
  assert.equal(err.code, 'timeout');
  assert.ok(err.network.cause === 'unreachable');
  assert.ok(Date.now() - t0 < 12000, 'two probe limits at most (3 s each) after the handshake timeout');
});

test('the region picks the control host the check compares against', async () => {
  const calls = [];
  const { session } = newAvatarSession({ fetch: probeFetch(new Set(), calls), cfg: { timeouts: SHORT, region: 'frp2' } });
  await session.connect().then(() => null, (e) => e);
  assert.ok(new Set(calls).has('https://api.frp2.ovp.kaltura.com/'));
});
