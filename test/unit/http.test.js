import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Http } from '../../src/core/http.js';
import { KalturaError } from '../../src/core/errors.js';

/**
 * REGRESSION (found via live browser testing): the default global `fetch` must be
 * BOUND to globalThis. Calling an unbound native `fetch` as `this._fetch(...)`
 * throws "Illegal invocation" in the browser. The SDK binds it at construction.
 */
test('default fetch is bound to globalThis (no Illegal invocation)', async () => {
  // A native-like fetch that throws if called with the wrong receiver.
  const native = function fetch(_url, _init) {
    if (this !== globalThis && this !== undefined) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
    return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, text: async () => '{"ok":true}' });
  };
  const orig = globalThis.fetch;
  globalThis.fetch = native;
  try {
    const http = new Http();                       // picks up the global, must bind it
    const { data } = await http.postJson({ url: 'https://x/y', ks: 'k', body: {} });
    assert.deepEqual(data, { ok: true });
  } finally { globalThis.fetch = orig; }
});

test('an injected fetch is used and bound harmlessly', async () => {
  let called = 0;
  const fake = async () => { called++; return { ok: true, status: 200, headers: { get: () => 'rid-1' }, text: async () => '{"v":1}' }; };
  const http = new Http({ fetch: fake });
  const { data, requestId } = await http.postJson({ url: 'https://x', ks: 'k', body: { a: 1 } });
  assert.equal(called, 1);
  assert.equal(data.v, 1);
  assert.equal(requestId, 'rid-1');
});

test('constructing without any fetch throws a clear error', () => {
  const orig = globalThis.fetch;
  // @ts-ignore
  globalThis.fetch = undefined;
  try { assert.throws(() => new Http(), /No fetch available/); }
  finally { globalThis.fetch = orig; }
});

test('a failed response becomes a KalturaError (RFC 9457)', async () => {
  const fake = async () => ({ ok: false, status: 404, headers: { get: () => null }, text: async () => '{"message":"AGENT_NOT_FOUND"}' });
  const http = new Http({ fetch: fake });
  await assert.rejects(() => http.postJson({ url: 'https://x/agent/get', ks: 'k', body: {} }), (e) => {
    assert.ok(e instanceof KalturaError);
    assert.equal(e.code, 'agent_not_found');
    assert.equal(e.status, 404);
    return true;
  });
});

// ── Retry / backoff (R-1 through R-5) ────────────────────────────────────────

test('R-1: 503 GET is retried up to maxRetries times then throws', async () => {
  let calls = 0;
  const fake = async () => {
    calls++;
    return { ok: false, status: 503, headers: { get: () => null }, text: async () => 'Service Unavailable' };
  };
  const http = new Http({ fetch: fake, maxRetries: 2, delayFn: () => Promise.resolve() });
  await assert.rejects(() => http.request({ method: 'GET', url: 'https://x/health', ks: 'k' }), (e) => {
    assert.ok(e instanceof KalturaError);
    assert.equal(e.status, 503);
    return true;
  });
  assert.equal(calls, 3, 'should try 1 initial + 2 retries = 3 total');
});

test('R-1: 429 is retried for GET requests', async () => {
  let calls = 0;
  const fake = async () => {
    calls++;
    if (calls < 3) return { ok: false, status: 429, headers: { get: () => null }, text: async () => '{"detail":"rate limited"}' };
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{"ok":true}' };
  };
  const http = new Http({ fetch: fake, maxRetries: 3, delayFn: () => Promise.resolve() });
  const { data } = await http.request({ method: 'GET', url: 'https://x/y', ks: 'k' });
  assert.deepEqual(data, { ok: true });
  assert.equal(calls, 3);
});

for (const status of [502, 504]) {
  test(`R-1: ${status} GET is retried, a keyed POST is not`, async () => {
    let calls = 0;
    const fake = async () => {
      calls++;
      if (calls < 2) return { ok: false, status, headers: { get: () => null }, text: async () => 'Bad Gateway' };
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{"ok":true}' };
    };
    const http = new Http({ fetch: fake, maxRetries: 3, delayFn: () => Promise.resolve() });
    const { data } = await http.request({ method: 'GET', url: 'https://x/y', ks: 'k' });
    assert.deepEqual(data, { ok: true });
    assert.equal(calls, 2);

    calls = 0;
    const failing = async () => { calls++; return { ok: false, status, headers: { get: () => null }, text: async () => 'err' }; };
    const post = new Http({ fetch: failing, maxRetries: 3, delayFn: () => Promise.resolve() });
    await assert.rejects(() => post.postJson({ url: 'https://x/create', ks: 'k', body: {}, idempotencyKey: 'idem-1' }), (e) => e.code === 'server_error' && e.status === status);
    assert.equal(calls, 1, `a keyed POST that got a ${status} may already have run, so it is not retried`);
  });
}

test('R-1: non-retriable 401 is NOT retried', async () => {
  let calls = 0;
  const fake = async () => {
    calls++;
    return { ok: false, status: 401, headers: { get: () => null }, text: async () => '{"message":"Unauthorized"}' };
  };
  const http = new Http({ fetch: fake, maxRetries: 3, delayFn: () => Promise.resolve() });
  await assert.rejects(() => http.request({ method: 'GET', url: 'https://x/y', ks: 'k' }), (e) => {
    assert.equal(e.status, 401);
    return true;
  });
  assert.equal(calls, 1, '401 must not be retried');
});

test('R-1: non-retriable 403 is NOT retried', async () => {
  let calls = 0;
  const fake = async () => {
    calls++;
    return { ok: false, status: 403, headers: { get: () => null }, text: async () => '{}' };
  };
  const http = new Http({ fetch: fake, maxRetries: 3, delayFn: () => Promise.resolve() });
  await assert.rejects(() => http.request({ method: 'GET', url: 'https://x/y', ks: 'k' }));
  assert.equal(calls, 1, '403 must not be retried');
});

test('R-2: GET requires no idempotency key to be retry-safe', async () => {
  let calls = 0;
  const fake = async () => {
    calls++;
    if (calls < 2) return { ok: false, status: 503, headers: { get: () => null }, text: async () => 'err' };
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{"ok":true}' };
  };
  const http = new Http({ fetch: fake, maxRetries: 3, delayFn: () => Promise.resolve() });
  // No idempotencyKey passed at all — a GET's retry-safety never depends on one.
  const { data } = await http.request({ method: 'GET', url: 'https://x/y', ks: 'k' });
  assert.deepEqual(data, { ok: true });
  assert.equal(calls, 2, 'GET retried on 503 with no idempotency key involved');
});

test('R-3: POST with idempotency-key is NOT retried on 503', async () => {
  let calls = 0;
  const fake = async () => {
    calls++;
    return { ok: false, status: 503, headers: { get: () => null }, text: async () => 'err' };
  };
  const http = new Http({ fetch: fake, maxRetries: 3, delayFn: () => Promise.resolve() });
  await assert.rejects(() => http.postJson({ url: 'https://x/create', ks: 'k', body: {}, idempotencyKey: 'idem-1' }), (e) => e.code === 'server_error');
  assert.equal(calls, 1, 'a keyed POST that got a 503 may already have run, so it is not retried');
});

test('R-3: POST with idempotency-key is NOT retried on 429', async () => {
  let calls = 0;
  const fake = async () => {
    calls++;
    return { ok: false, status: 429, headers: { get: () => null }, text: async () => 'slow down' };
  };
  const http = new Http({ fetch: fake, maxRetries: 3, delayFn: () => Promise.resolve() });
  await assert.rejects(() => http.postJson({ url: 'https://x/create', ks: 'k', body: {}, idempotencyKey: 'idem-1' }), (e) => e.code === 'rate_limited');
  assert.equal(calls, 1);
});

test('R-3: Idempotency-Key header is still forwarded on POST', async () => {
  let seen;
  const fake = async (_url, init) => {
    seen = init.headers;
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{"id":"new"}' };
  };
  const http = new Http({ fetch: fake, maxRetries: 3, delayFn: () => Promise.resolve() });
  await http.postJson({ url: 'https://x/create', ks: 'k', body: {}, idempotencyKey: 'idem-1' });
  assert.equal(seen['Idempotency-Key'], 'idem-1');
});

/** A fetch error as Node raises it, with the socket error code on `cause`. */
const netErr = (code) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });

test('R-3: POST is retried when the connection never opened, but not on 503', async () => {
  for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']) {
    let calls = 0;
    const flaky = async () => {
      calls++;
      if (calls < 2) throw netErr(code);
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{"id":"new"}' };
    };
    const retried = new Http({ fetch: flaky, maxRetries: 3, delayFn: () => Promise.resolve() });
    const { data } = await retried.postJson({ url: 'https://x/create', ks: 'k', body: {} });
    assert.deepEqual(data, { id: 'new' });
    assert.equal(calls, 2, `${code}: the request never left, so it is resent`);
  }

  let calls = 0;
  const fake = async () => {
    calls++;
    return { ok: false, status: 503, headers: { get: () => null }, text: async () => 'err' };
  };
  const http = new Http({ fetch: fake, maxRetries: 3, delayFn: () => Promise.resolve() });
  await assert.rejects(() => http.postJson({ url: 'https://x/create', ks: 'k', body: {} }));
  assert.equal(calls, 1, 'POST must not be retried on 503');
});

test('a certificate chain the machine does not trust is tls_untrusted: named, not retried, never resent', async () => {
  for (const code of ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_UNTRUSTED', 'UNABLE_TO_GET_ISSUER_CERT']) {
    for (const method of ['GET', 'POST']) {
      let calls = 0;
      const refused = async () => { calls++; throw netErr(code); };
      const http = new Http({ fetch: refused, maxRetries: 3, delayFn: () => Promise.resolve() });
      const err = await http.request({ method, url: 'https://x/y', ks: 'k', ...(method === 'POST' ? { body: {} } : {}) }).then(() => null, (e) => e);
      assert.equal(err.code, 'tls_untrusted', `${method} ${code}`);
      assert.equal(err.retryable, false);
      assert.equal(calls, 1, 'the same call gets the same answer, so there is no retry');
      assert.match(err.detail, new RegExp(code));
      assert.match(err.detail, /TLS inspection/);
      assert.match(err.detail, /Do not turn certificate checks off/);
      assert.equal(err.cause.cause.code, code, 'the original error stays on cause');
    }
  }
});

test('other fetch failures keep their old shape', async () => {
  for (const err of [netErr('ECONNRESET'), netErr('CERT_HAS_EXPIRED'), new TypeError('fetch failed'), Object.assign(new Error('x'), { code: 5 })]) {
    const http = new Http({ fetch: async () => { throw err; }, maxRetries: 0 });
    const out = await http.request({ method: 'GET', url: 'https://x/y', ks: 'k' }).then(() => null, (e) => e);
    assert.notEqual(out.code, 'tls_untrusted');
  }
});

test('R-3: POST is NOT retried after a dropped connection, with or without idempotency-key', async () => {
  for (const err of [netErr('UND_ERR_SOCKET'), netErr('ECONNRESET'), new TypeError('fetch failed'), new TypeError('Failed to fetch')]) {
    for (const idempotencyKey of [undefined, 'idem-1']) {
      let calls = 0;
      const fake = async () => { calls++; throw err; };
      const http = new Http({ fetch: fake, maxRetries: 3, delayFn: () => Promise.resolve() });
      await assert.rejects(() => http.postJson({ url: 'https://x/create', ks: 'k', body: {}, idempotencyKey }), (e) => e.status === 0);
      assert.equal(calls, 1, 'the write may already have run');
    }
  }
});

test('R-3: POST is NOT retried after our own timeout', async () => {
  let calls = 0;
  const fake = (url, init) => new Promise((_, reject) => {
    calls++;
    init.signal.addEventListener('abort', () => reject(netErr('UND_ERR_CONNECT_TIMEOUT')));
  });
  const http = new Http({ fetch: fake, maxRetries: 3, timeoutMs: 5, delayFn: () => Promise.resolve() });
  await assert.rejects(() => http.postJson({ url: 'https://x/create', ks: 'k', body: {} }), /timed out/);
  assert.equal(calls, 1, 'a timed-out write may have reached the server');
});

test('R-3: POST with safeToResend is retried after a dropped connection or a timeout, but not on 503', async () => {
  for (const err of [netErr('ECONNRESET'), new TypeError('fetch failed')]) {
    let calls = 0;
    const flaky = async () => {
      calls++;
      if (calls < 2) throw err;
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{"objects":[]}' };
    };
    const http = new Http({ fetch: flaky, maxRetries: 3, delayFn: () => Promise.resolve() });
    const { data } = await http.postJson({ url: 'https://x/list', ks: 'k', body: {}, safeToResend: true });
    assert.deepEqual(data, { objects: [] });
    assert.equal(calls, 2, 'a read changes nothing, so it is resent');
  }

  let calls = 0;
  const slow = (url, init) => new Promise((resolve, reject) => {
    calls++;
    if (calls > 1) return resolve({ ok: true, status: 200, headers: { get: () => null }, text: async () => '{}' });
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });
  const timed = new Http({ fetch: slow, maxRetries: 3, timeoutMs: 5, delayFn: () => Promise.resolve() });
  await timed.postJson({ url: 'https://x/list', ks: 'k', body: {}, safeToResend: true });
  assert.equal(calls, 2, 'a timed-out read is resent');

  let c503 = 0;
  const busy = async () => { c503++; return { ok: false, status: 503, headers: { get: () => null }, text: async () => 'err' }; };
  const http = new Http({ fetch: busy, maxRetries: 3, delayFn: () => Promise.resolve() });
  await assert.rejects(() => http.postJson({ url: 'https://x/list', ks: 'k', body: {}, safeToResend: true }));
  assert.equal(c503, 1, 'a received status is retried only for GET/HEAD');
});

test('R-3: POST whose 503 body read fails is NOT retried (a response was received)', async () => {
  let calls = 0;
  const fake = async () => {
    calls++;
    return { ok: false, status: 503, headers: { get: () => null }, text: async () => { throw new TypeError('terminated'); } };
  };
  const http = new Http({ fetch: fake, maxRetries: 3, delayFn: () => Promise.resolve() });
  await assert.rejects(() => http.postJson({ url: 'https://x/create', ks: 'k', body: {}, idempotencyKey: 'idem-1' }));
  assert.equal(calls, 1, 'the server answered, so the write may already have run');
});

test('R-2: GET whose body read fails is still retried', async () => {
  let calls = 0;
  const fake = async () => {
    calls++;
    if (calls < 2) return { ok: false, status: 503, headers: { get: () => null }, text: async () => { throw new TypeError('terminated'); } };
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{"ok":true}' };
  };
  const http = new Http({ fetch: fake, maxRetries: 3, delayFn: () => Promise.resolve() });
  const { data } = await http.request({ method: 'GET', url: 'https://x/y', ks: 'k' });
  assert.deepEqual(data, { ok: true });
  assert.equal(calls, 2);
});

test('R-1: GET is retried on any network error', async () => {
  let calls = 0;
  const fake = async () => {
    calls++;
    if (calls < 3) throw new TypeError('fetch failed');
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{"ok":true}' };
  };
  const http = new Http({ fetch: fake, maxRetries: 3, delayFn: () => Promise.resolve() });
  const { data } = await http.request({ method: 'GET', url: 'https://x/y', ks: 'k' });
  assert.deepEqual(data, { ok: true });
  assert.equal(calls, 3);
});

test('R-4: abort signal stops retry loop immediately', async () => {
  let calls = 0;
  const ctrl = new AbortController();
  const fake = async () => {
    calls++;
    ctrl.abort();
    return { ok: false, status: 503, headers: { get: () => null }, text: async () => 'err' };
  };
  const http = new Http({ fetch: fake, maxRetries: 3, delayFn: () => Promise.resolve() });
  await assert.rejects(() => http.request({ method: 'GET', url: 'https://x/y', ks: 'k', signal: ctrl.signal }));
  assert.ok(calls <= 2, 'abort must stop retries immediately (got ' + calls + ' calls)');
});

test('R-5: delayFn is called between retries', async () => {
  let delayCalls = 0;
  let calls = 0;
  const fake = async () => {
    calls++;
    return { ok: false, status: 503, headers: { get: () => null }, text: async () => 'err' };
  };
  const http = new Http({
    fetch: fake, maxRetries: 2,
    delayFn: () => { delayCalls++; return Promise.resolve(); },
  });
  await assert.rejects(() => http.request({ method: 'GET', url: 'https://x/y', ks: 'k' }));
  assert.equal(calls, 3);
  assert.equal(delayCalls, 2, 'delayFn called once per retry (not before first attempt)');
});

// ── Response size budget (P-1) ────────────────────────────────────────────────

test('P-1: response exceeding maxResponseBytes by Content-Length throws response_too_large', async () => {
  const fake = async () => ({
    ok: true, status: 200,
    headers: { get: (h) => h === 'content-length' ? '9999999' : null },
    text: async () => 'x'.repeat(100),
  });
  const http = new Http({ fetch: fake, maxResponseBytes: 1000 });
  await assert.rejects(() => http.postJson({ url: 'https://x/y', ks: 'k', body: {} }), (e) => {
    assert.ok(e instanceof KalturaError);
    assert.equal(e.code, 'response_too_large');
    return true;
  });
});

test('P-1: response body exceeding maxResponseBytes throws response_too_large', async () => {
  const big = 'x'.repeat(2001);
  const fake = async () => ({
    ok: true, status: 200,
    headers: { get: () => null },
    text: async () => big,
  });
  const http = new Http({ fetch: fake, maxResponseBytes: 2000 });
  await assert.rejects(() => http.postJson({ url: 'https://x/y', ks: 'k', body: {} }), (e) => {
    assert.ok(e instanceof KalturaError);
    assert.equal(e.code, 'response_too_large');
    return true;
  });
});

test('P-1: response_too_large is NOT retried', async () => {
  let calls = 0;
  const fake = async () => {
    calls++;
    return {
      ok: true, status: 200,
      headers: { get: (h) => h === 'content-length' ? '99999999' : null },
      text: async () => '',
    };
  };
  const http = new Http({ fetch: fake, maxRetries: 3, maxResponseBytes: 1000, delayFn: () => Promise.resolve() });
  await assert.rejects(() => http.postJson({ url: 'https://x/y', ks: 'k', body: {} }), (e) => {
    assert.equal(e.code, 'response_too_large');
    return true;
  });
  assert.equal(calls, 1, 'response_too_large must not be retried');
});

// ── Streaming response size guard (S-1) ───────────────────────────────────────

test('S-1: chunked body without Content-Length is aborted mid-stream, not fully buffered first', async () => {
  const chunkSize = 500;
  const totalChunks = 20; // 10 000 bytes total — far bigger than the 1 000-byte limit below
  let pulled = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (pulled >= totalChunks) { controller.close(); return; }
      pulled++;
      controller.enqueue(new TextEncoder().encode('x'.repeat(chunkSize)));
    },
  });
  const fake = async () => ({
    ok: true, status: 200,
    headers: { get: () => null }, // no Content-Length — forces the streaming guard to do the work
    body: stream,
    // No text() provided: proves the streaming path never falls back to buffering the full body.
  });
  const http = new Http({ fetch: fake, maxResponseBytes: 1000, maxRetries: 0 });
  await assert.rejects(() => http.postJson({ url: 'https://x/y', ks: 'k', body: {} }), (e) => {
    assert.ok(e instanceof KalturaError);
    assert.equal(e.code, 'response_too_large');
    return true;
  });
  // The 1000-byte limit is crossed on the 3rd 500-byte chunk (1500 bytes running total).
  // A small look-ahead margin is allowed for stream backpressure, but the reader must stop
  // long before all 20 chunks (10 000 bytes) are pulled — i.e. aborted mid-stream.
  assert.ok(pulled <= 5, `expected reading to stop shortly after the limit was crossed, but pulled ${pulled}/${totalChunks} chunks`);
});

// ── 402 payment_required (real Http, real local server) ──────────────────────

test('402 maps to payment_required and is never retried (real server, one request)', async () => {
  const { createServer } = await import('node:http');
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    req.resume();
    res.writeHead(402, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'Usage limit reached' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    const http = new Http({ maxRetries: 3, delayFn: () => Promise.resolve() });
    const url = `http://127.0.0.1:${port}/agent/list`;
    const calls = [
      { method: 'GET' },
      { method: 'POST', body: {}, json: true, idempotencyKey: 'idem-1' },
    ];
    for (const call of calls) {
      requests = 0;
      await assert.rejects(() => http.request({ url, ks: 'k', ...call }), (e) => {
        assert.ok(e instanceof KalturaError);
        assert.equal(e.code, 'payment_required');
        assert.equal(e.status, 402);
        assert.equal(e.detail, 'Usage limit reached. The server refused the request as Payment Required, which points to a plan or entitlement limit. Check the plan with your Kaltura contact. A temporary load limit is not reported this way: a live conversation gets the retryable capacity_unavailable instead.');
        return true;
      });
      assert.equal(requests, 1, `${call.method}: 402 is not retryable, so exactly one request`);
    }
  } finally {
    await new Promise((r) => server.close(r));
  }
});
