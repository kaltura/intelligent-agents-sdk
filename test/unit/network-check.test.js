import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkNetwork, classifyNetwork, NETWORK_CHECK_TIMEOUT_MS, NETWORK_REQUIREMENTS_URL } from '../../src/experience/network-check.js';

const CONTROL = 'www.kaltura.com';

/** A fetch that answers the hosts in `up`, rejects the others, and records each call. */
function fakeFetch(up, calls = []) {
  return async (url, init) => {
    calls.push({ url, init });
    if (!up.has(new URL(url).hostname)) throw new TypeError('fetch failed');
    return { type: 'opaque' };
  };
}

/** Set globals for one test and restore them. */
async function withGlobals(set, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(set)) {
    saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  try { return await fn(); } finally {
    for (const [k, d] of Object.entries(saved)) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
  }
}

class OpenSocket { constructor(url) { OpenSocket.urls.push(url); setTimeout(() => this.onopen?.(), 0); } close() { OpenSocket.closed++; } }
OpenSocket.urls = []; OpenSocket.closed = 0;
class RefusedSocket { constructor() { setTimeout(() => { this.onerror?.(); this.onclose?.(); }, 0); } close() {} }
class HungSocket { constructor() {} close() { HungSocket.closed++; } }
HungSocket.closed = 0;
class ThrowingSocket { constructor() { throw new Error('blocked by CSP'); } }

test('every host answers: reachable', async () => {
  const r = await checkNetwork({ fetch: fakeFetch(new Set(['conversation.avatar.us.kaltura.ai', CONTROL])), webSocket: false });
  assert.equal(r.cause, 'reachable');
  assert.deepEqual(r.blocked, []);
  assert.equal(r.probes.length, 2);
  assert.match(r.userMessage, /no network block/);
});

test('the control host answers and the service host does not: filtered, naming the host', async () => {
  const r = await checkNetwork({ fetch: fakeFetch(new Set([CONTROL])) });
  assert.equal(r.cause, 'filtered');
  assert.deepEqual(r.blocked, ['conversation.avatar.us.kaltura.ai']);
  assert.match(r.report, /Not reachable: conversation\.avatar\.us\.kaltura\.ai/);
  assert.match(r.report, /Reachable: www\.kaltura\.com/);
  assert.ok(r.report.includes(NETWORK_REQUIREMENTS_URL));
  assert.match(r.userMessage, /blocking/);
});

test('nothing answers: unreachable, and the report does not point at a filter', async () => {
  const r = await checkNetwork({ fetch: fakeFetch(new Set()) });
  assert.equal(r.cause, 'unreachable');
  assert.ok(!r.report.includes(NETWORK_REQUIREMENTS_URL));
});

test('no control host given: a failing service host is unreachable, not filtered', async () => {
  const r = await checkNetwork({ fetch: fakeFetch(new Set()), controlUrls: [] });
  assert.equal(r.cause, 'unreachable');
  assert.equal(r.probes.length, 1);
});

test('the browser reports offline: no request is sent', async () => {
  const calls = [];
  const r = await withGlobals({ navigator: { onLine: false } }, () => checkNetwork({ fetch: fakeFetch(new Set(), calls) }));
  assert.equal(r.cause, 'offline');
  assert.equal(calls.length, 0);
  assert.match(r.userMessage, /offline/);
});

test('no fetch in the runtime: unknown', async () => {
  const r = await withGlobals({ fetch: undefined }, () => checkNetwork({}));
  assert.equal(r.cause, 'unknown');
  assert.match(r.userMessage, /could not be checked/);
});

test('a probe is a bare no-cors GET: no credentials, headers, referrer or body', async () => {
  const calls = [];
  await checkNetwork({ fetch: fakeFetch(new Set([CONTROL, 'conversation.avatar.us.kaltura.ai']), calls), webSocket: false });
  for (const { url, init } of calls) {
    assert.match(url, /^https:\/\/[a-z.]+\/$/, 'the root of the host only: no path, query or token');
    assert.deepEqual(Object.keys(init).sort(), ['cache', 'credentials', 'method', 'mode', 'redirect', 'referrerPolicy', 'signal']);
    assert.equal(init.mode, 'no-cors');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.referrerPolicy, 'no-referrer');
  }
});

test('a base URL with a path, query or credentials is cut to its origin', async () => {
  const calls = [];
  await checkNetwork({ urls: ['https://a.example/v1/x?token=SECRET#h'], controlUrls: [], fetch: fakeFetch(new Set(['a.example']), calls), webSocket: false });
  assert.equal(calls[0].url, 'https://a.example/');
});

test('a probe that never answers times out and counts as a failure', async () => {
  const hung = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  const t0 = Date.now();
  const r = await checkNetwork({ fetch: hung, timeoutMs: 40 });
  assert.ok(Date.now() - t0 < 1000);
  assert.deepEqual(r.probes.map((p) => p.reason), ['timeout', 'timeout']);
  assert.equal(r.cause, 'unreachable');
});

test('a bad timeoutMs falls back to the default', async () => {
  assert.equal(NETWORK_CHECK_TIMEOUT_MS, 3000);
  const r = await checkNetwork({ fetch: fakeFetch(new Set([CONTROL, 'conversation.avatar.us.kaltura.ai'])), timeoutMs: -1, webSocket: false });
  assert.equal(r.cause, 'reachable');
});

test('the page\'s own CSP refusing a probe is not blamed on the network', async () => {
  const listeners = new Set();
  const doc = { addEventListener: (_, f) => listeners.add(f), removeEventListener: (_, f) => listeners.delete(f) };
  const csp = async (url) => {
    const host = new URL(url).hostname;
    if (host === CONTROL) { for (const f of listeners) f({ blockedURI: url }); throw new TypeError('blocked by CSP'); }
    if (host === 'conversation.avatar.us.kaltura.ai') throw new TypeError('fetch failed');
    return {};
  };
  const r = await withGlobals({ document: doc }, () => checkNetwork({ fetch: csp }));
  assert.equal(r.probes.find((p) => p.host === CONTROL).reason, 'csp');
  assert.equal(r.cause, 'unreachable', 'the control probe is set aside, so there is no proof that the control host works');
  assert.equal(listeners.size, 0, 'the listener is removed');
});

test('every service probe refused by CSP: unknown', async () => {
  const listeners = new Set();
  const doc = { addEventListener: (_, f) => listeners.add(f), removeEventListener: (_, f) => listeners.delete(f) };
  const csp = async (url) => { for (const f of listeners) f({ blockedURI: url }); throw new TypeError('blocked'); };
  const r = await withGlobals({ document: doc }, () => checkNetwork({ fetch: csp }));
  assert.equal(r.cause, 'unknown');
});

test('a document without event methods is tolerated', async () => {
  const r = await withGlobals({ document: {} }, () => checkNetwork({ fetch: fakeFetch(new Set([CONTROL])) }));
  assert.equal(r.cause, 'filtered');
});

test('HTTPS passes and the WebSocket opens: reachable, socket closed again, nothing sent', async () => {
  OpenSocket.urls = []; OpenSocket.closed = 0;
  const up = new Set([CONTROL, 'conversation.avatar.us.kaltura.ai']);
  const r = await withGlobals({ WebSocket: OpenSocket }, () => checkNetwork({ fetch: fakeFetch(up) }));
  assert.equal(r.cause, 'reachable');
  assert.deepEqual(OpenSocket.urls, ['wss://conversation.avatar.us.kaltura.ai/socket.io/?EIO=4&transport=websocket']);
  assert.ok(OpenSocket.closed >= 1);
  assert.equal(r.probes.at(-1).role, 'websocket');
});

test('HTTPS passes and the WebSocket is refused: websocket_blocked', async () => {
  const up = new Set([CONTROL, 'conversation.avatar.us.kaltura.ai']);
  for (const WebSocket of [RefusedSocket, ThrowingSocket]) {
    const r = await withGlobals({ WebSocket }, () => checkNetwork({ fetch: fakeFetch(up) }));
    assert.equal(r.cause, 'websocket_blocked', WebSocket.name);
    assert.deepEqual(r.blocked, ['conversation.avatar.us.kaltura.ai']);
    assert.match(r.report, /WebSocket/);
  }
});

test('a WebSocket that never opens times out: websocket_blocked', async () => {
  HungSocket.closed = 0;
  const up = new Set([CONTROL, 'conversation.avatar.us.kaltura.ai']);
  const r = await withGlobals({ WebSocket: HungSocket }, () => checkNetwork({ fetch: fakeFetch(up), timeoutMs: 30 }));
  assert.equal(r.cause, 'websocket_blocked');
  assert.equal(r.probes.at(-1).reason, 'timeout');
  assert.equal(HungSocket.closed, 1);
});

test('no WebSocket in the runtime: the HTTPS verdict stands', async () => {
  const up = new Set([CONTROL, 'conversation.avatar.us.kaltura.ai']);
  const r = await withGlobals({ WebSocket: undefined }, () => checkNetwork({ fetch: fakeFetch(up) }));
  assert.equal(r.cause, 'reachable');
});

test('the WebSocket is not tried when HTTPS already failed', async () => {
  OpenSocket.urls = [];
  await withGlobals({ WebSocket: OpenSocket }, () => checkNetwork({ fetch: fakeFetch(new Set([CONTROL])) }));
  assert.deepEqual(OpenSocket.urls, []);
});

test('region picks the control host', async () => {
  const calls = [];
  await checkNetwork({ region: 'frp2', fetch: fakeFetch(new Set(), calls), webSocket: false });
  assert.ok(calls.some((c) => c.url === 'https://api.frp2.ovp.kaltura.com/'));
  const calls2 = [];
  await checkNetwork({ region: 'nope', fetch: fakeFetch(new Set(), calls2), webSocket: false });
  assert.ok(calls2.some((c) => c.url === 'https://www.kaltura.com/'), 'an unknown region falls back to the default');
});

test('classifyNetwork is pure and judges every case', () => {
  const p = (role, ok, reason, host = `${role}.example`) => ({ host, role, ok, ms: 1, ...(ok ? {} : { reason }) });
  assert.equal(classifyNetwork({ probes: [], online: false }).cause, 'offline');
  assert.equal(classifyNetwork({ probes: [] }).cause, 'unknown');
  assert.equal(classifyNetwork({ probes: [p('service', true), p('control', true)] }).cause, 'reachable');
  assert.equal(classifyNetwork({ probes: [p('service', false, 'network'), p('control', true)] }).cause, 'filtered');
  assert.equal(classifyNetwork({ probes: [p('service', false, 'timeout'), p('control', false, 'timeout')] }).cause, 'unreachable');
  assert.equal(classifyNetwork({ probes: [p('service', false, 'csp')] }).cause, 'unknown');
  assert.deepEqual(classifyNetwork({ probes: [p('service', false, 'network', 'a'), p('service', false, 'network', 'a'), p('control', true)] }).blocked, ['a'], 'a host is named once');
  assert.equal(classifyNetwork({ probes: [p('service', true), p('websocket', false, 'network')] }).cause, 'websocket_blocked');
});

test('host names only: the report holds no path, query, token or address', async () => {
  const r = await checkNetwork({ urls: ['https://a.example:8443/v1/secret?ks=TOKEN'], controlUrls: [], fetch: fakeFetch(new Set()), webSocket: false });
  assert.ok(!/TOKEN|secret|8443|v1/.test(r.report + JSON.stringify(r.probes)));
});

test('a URL that is not an http(s) URL is dropped, never probed and never echoed', async () => {
  const calls = [];
  const f = async (url) => { calls.push(url); return {}; };
  for (const bad of ['not a url', '/cm?ks=SECRET', 'ftp://host.example/x', 42, null]) {
    const r = await checkNetwork({ urls: [bad], controlUrls: [], fetch: f, webSocket: false });
    assert.equal(r.cause, 'unknown', String(bad));
    assert.ok(!/SECRET/.test(r.report + JSON.stringify(r.probes)));
  }
  assert.deepEqual(calls, []);
});

test('a fetch that ignores its abort signal is still cut off at timeoutMs', async () => {
  const t0 = Date.now();
  const r = await checkNetwork({ fetch: () => new Promise(() => {}), timeoutMs: 50, webSocket: false });
  assert.ok(Date.now() - t0 < 1000);
  assert.deepEqual(r.probes.map((p) => p.reason), ['timeout', 'timeout']);
});

test('a fetch that rejects after the timeout does not become an unhandled rejection', async () => {
  const seen = [];
  const h = (e) => seen.push(e);
  process.on('unhandledRejection', h);
  try {
    await checkNetwork({ fetch: () => new Promise((_, reject) => setTimeout(() => reject(new Error('late')), 80)), timeoutMs: 20, webSocket: false });
    await new Promise((r) => setTimeout(r, 150));
  } finally { process.off('unhandledRejection', h); }
  assert.deepEqual(seen, []);
});

test('no AbortController in the runtime: the check still runs', async () => {
  const r = await withGlobals({ AbortController: undefined }, () => checkNetwork({ fetch: fakeFetch(new Set([CONTROL])), webSocket: false }));
  assert.equal(r.cause, 'filtered');
});

test('the check never rejects: a failure inside it returns unknown', async () => {
  const hostile = new Proxy([], { get(_, k) { if (k === 'length') throw new Error('boom'); return undefined; } });
  const r = await checkNetwork({ urls: hostile });
  assert.equal(r.cause, 'unknown');
  assert.deepEqual(r.probes, []);
  assert.match(r.report, /unknown/);
});

test('websocket_blocked: the report does not list one host as reachable and not reachable', async () => {
  const up = new Set([CONTROL, 'conversation.avatar.us.kaltura.ai']);
  const r = await withGlobals({ WebSocket: RefusedSocket }, () => checkNetwork({ fetch: fakeFetch(up) }));
  assert.match(r.report, /Reachable: www\.kaltura\.com\n/);
  assert.match(r.report, /Not reachable: conversation\.avatar\.us\.kaltura\.ai/);
  assert.ok(!/Reachable: [^\n]*conversation/.test(r.report));
});

test('a CSP violation event with no blocked URI does not mark a probe as CSP-blocked', async () => {
  const listeners = new Set();
  const doc = { addEventListener: (_, f) => listeners.add(f), removeEventListener: (_, f) => listeners.delete(f) };
  const f = async () => { for (const l of listeners) { l(undefined); l({}); } throw new TypeError('fetch failed'); };
  const r = await withGlobals({ document: doc }, () => checkNetwork({ fetch: f, controlUrls: [], webSocket: false }));
  assert.equal(r.probes[0].reason, 'network');
});

test('a WebSocket whose close() throws still settles', async () => {
  class BadClose { constructor() { setTimeout(() => this.onopen?.(), 0); } close() { throw new Error('already closed'); } }
  const up = new Set([CONTROL, 'conversation.avatar.us.kaltura.ai']);
  const r = await withGlobals({ WebSocket: BadClose }, () => checkNetwork({ fetch: fakeFetch(up) }));
  assert.equal(r.cause, 'reachable');
});
