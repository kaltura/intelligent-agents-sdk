// KalturaChatSession — the text-only transport. Proves the HTTP converse loop
// end to end offline: lifecycle states, per-turn events, request_vars riding
// every turn, mid-stream tool dispatch with the same semantics as the live
// socket (dedup, schema gate, fused recovery), and the KS-authenticated
// waitForResponse ACK (respondToTool → /assistant/tool_response).
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { KalturaChatSession, KalturaError } from '../../src/experience/index.js';
import { fakeFetch } from '../fakes/fetch.js';
import { withUserGesture } from '../fakes/gesture.js';

const CONV_KS = 'djJ8' + Buffer.from('v2|123|geniegpcid:1222').toString('base64url');

const seg = (o) => JSON.stringify(o);
const REPLY = [
  seg({ type: 'think', content: '', threadId: 't-1', messageId: 'm-1' }),
  seg({ type: 'text', content: 'Hello ' }),
  seg({ type: 'text', content: 'world' }),
].join('\n') + '\n';

/** @param {object} [opts] */
function newSession(opts = {}) {
  const fetch = opts.fetch ?? fakeFetch([{ match: '/assistant/converse', respond: () => ({ body: opts.reply ?? REPLY }) }]);
  const session = new KalturaChatSession({ token: CONV_KS, fetch, ...(opts.cfg || {}) });
  return { session, fetch };
}

// ───────────────────────── construction ─────────────────────────

test('requires a token; validates requestVars and capabilities at construction', () => {
  assert.throws(() => new KalturaChatSession({}), /token/);
  assert.throws(() => new KalturaChatSession({ token: CONV_KS, requestVars: { sys__user_id: 'x' } }), (e) => e.code === 'validation_error');
  assert.throws(() => new KalturaChatSession({ token: CONV_KS, requestVars: { sys__custom: 'x' } }), (e) => e.code === 'validation_error');
  assert.throws(() => new KalturaChatSession({ token: CONV_KS, requestVars: { nested: { a: 1 } } }), (e) => e instanceof KalturaError);
  assert.throws(() => new KalturaChatSession({ token: CONV_KS, capabilities: { avatar: 'maybe' } }), (e) => e instanceof KalturaError);
});

test('token is non-enumerable — never serializes off the instance', () => {
  const { session } = newSession();
  assert.ok(!JSON.stringify(session).includes(CONV_KS));
  assert.ok(!Object.keys(session).includes('_token'));
});

test('rejects an http:// genieUrl unless allowInsecureTransport (loopback exempt)', () => {
  assert.throws(() => new KalturaChatSession({ token: CONV_KS, genieUrl: 'http://genie.example.com' }), /insecure/i);
  const warns = [];
  const s = new KalturaChatSession({ token: CONV_KS, genieUrl: 'http://localhost:8080', logger: (lvl, msg) => warns.push(msg) });
  assert.equal(s.state, 'idle');
});

// ───────────────────────── lifecycle ─────────────────────────

test('lifecycle: idle → connected → closed; connect is once-only; disconnect idempotent', async () => {
  const { session } = newSession();
  const states = [];
  session.on('stateChange', (p) => states.push(p.state));
  assert.equal(session.state, 'idle');
  await assert.rejects(() => session.sendText('hi'), (e) => e.code === 'invalid_state');
  await session.connect();
  assert.equal(session.state, 'connected');
  await assert.rejects(() => session.connect(), (e) => e.code === 'invalid_state');
  const ended = [];
  session.on('ended', (p) => ended.push(p));
  session.disconnect();
  session.disconnect();   // idempotent no-op
  assert.equal(session.state, 'closed');
  assert.deepEqual(states, ['connected', 'closed']);
  assert.equal(ended.length, 1);
  assert.deepEqual(ended[0], { reason: 'disconnected' });
  await assert.rejects(() => session.sendText('hi'), (e) => e.code === 'invalid_state');
});

// ───────────────────────── sendText ─────────────────────────

test('sendText: full turn — wire body, auth header, events in order, collected result', async () => {
  const { session, fetch } = newSession();
  await session.connect();
  const events = [];
  for (const ev of ['transcript', 'turnStart', 'responsePending', 'responseSettled', 'turnEnd']) {
    session.on(ev, (p) => events.push([ev, p]));
  }
  const r = await session.sendText('hi there');
  const req = fetch.calls[0];
  assert.ok(req.url.endsWith('/assistant/converse'));
  assert.equal(req.headers.authorization, `KS ${CONV_KS}`);
  assert.deepEqual(req.body, { userMessage: 'hi there', sse: false });   // no threadId/request_vars on a fresh, vars-free turn
  assert.equal(r.text, 'Hello world');
  assert.equal(r.threadId, 't-1');
  assert.equal(r.messageId, 'm-1');
  assert.equal(r.segments.length, 3);
  const order = events.map(([ev, p]) => (ev === 'transcript' ? `transcript:${p.type}` : ev));
  assert.deepEqual(order, ['transcript:user', 'turnStart', 'responsePending', 'responseSettled', 'transcript:final', 'transcript:final', 'turnEnd']);
  assert.equal(events[0][1].text, 'hi there');
  // Second turn continues the captured thread.
  await session.sendText('and again');
  assert.equal(fetch.calls[1].body.threadId, 't-1');
});

test('sendText rejects empty/non-string input', async () => {
  const { session } = newSession();
  await session.connect();
  await assert.rejects(() => session.sendText('   '), (e) => e.code === 'bad_request');
  await assert.rejects(() => session.sendText(42), (e) => e.code === 'bad_request');
});

test('cfg.threadId seeds the conversation (thread continuity from another transport)', async () => {
  const { session, fetch } = newSession({ cfg: { threadId: 'seeded-thread' } });
  assert.equal(session.threadId, 'seeded-thread');
  await session.connect();
  await session.sendText('continue');
  assert.equal(fetch.calls[0].body.threadId, 'seeded-thread');
});

test('turns are serialized — a second sendText waits for the first stream to finish', async () => {
  let inFlight = 0, maxInFlight = 0;
  const fetch = async () => {
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(REPLY)); c.close(); } });
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => '', body };
  };
  const { session } = newSession({ fetch });
  await session.connect();
  const [a, b] = await Promise.all([session.sendText('one'), session.sendText('two')]);
  assert.equal(maxInFlight, 1, 'two converse requests must never overlap');
  assert.equal(a.text, 'Hello world');
  assert.equal(b.text, 'Hello world');
});

// ───────────────────────── request_vars / capabilities ─────────────────────────

test('request_vars ride every turn; updateRequestVars merges; setDynamicPrompt sets page_context', async () => {
  const { session, fetch } = newSession({ cfg: { requestVars: { user_name: 'Dana' } } });
  await session.connect();
  await session.sendText('turn 1');
  assert.deepEqual(fetch.calls[0].body.request_vars, { user_name: 'Dana' });
  session.updateRequestVars({ plan: 'pro' });
  session.setDynamicPrompt({ page: '/pricing', headings: ['Plans'] });
  await session.sendText('turn 2');
  const vars = fetch.calls[1].body.request_vars;
  assert.equal(vars.user_name, 'Dana');
  assert.equal(vars.plan, 'pro');
  assert.deepEqual(JSON.parse(vars.page_context), { page: '/pricing', headings: ['Plans'] });
  assert.throws(() => session.updateRequestVars({ sys__user_id: 'nope' }), (e) => e.code === 'validation_error');
  assert.throws(() => session.updateRequestVars({ sys__custom: 'nope' }), (e) => e.code === 'validation_error' && e.detail.includes('"sys__custom"'));
});

test('capabilities: omitted by default, sent verbatim when configured', async () => {
  const a = newSession();
  await a.session.connect();
  await a.session.sendText('x');
  assert.ok(!('capabilities' in a.fetch.calls[0].body));
  const b = newSession({ cfg: { capabilities: { kaltura_genie_experiences: 'off' } } });
  await b.session.connect();
  await b.session.sendText('x');
  assert.deepEqual(b.fetch.calls[0].body.capabilities, { kaltura_genie_experiences: 'off' });
});

test("silent empty turn with request_vars in play → one 'warning' with code empty_turn_with_request_vars, var KEYS only", async () => {
  const { session } = newSession({ reply: '', cfg: { requestVars: { user_name: 'Dana', page_context: '{"secret":"value"}' } } });
  await session.connect();
  const warnings = [];
  session.on('warning', (w) => warnings.push(w));
  const r1 = await session.sendText('hi');
  assert.equal(r1.text, '');
  assert.equal(r1.segments.length, 0);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'empty_turn_with_request_vars');
  assert.deepEqual(warnings[0].requestVarKeys, ['user_name', 'page_context']);
  assert.ok(!JSON.stringify(warnings[0]).includes('Dana'), 'warning must never carry variable VALUES');
  await session.sendText('again');   // once per session, not per turn
  assert.equal(warnings.length, 1);
});

test('an empty turn with NO request_vars is not flagged', async () => {
  const { session } = newSession({ reply: '' });
  await session.connect();
  const warnings = [];
  session.on('warning', (w) => warnings.push(w));
  await session.sendText('hi');
  assert.equal(warnings.length, 0);
});

// ───────────────────────── errors ─────────────────────────

test('a pre-stream client-variables 403 (defensive remap) surfaces as typed client_variables_disabled; session stays usable', async () => {
  const fetch = fakeFetch([{
    match: '/assistant/converse',
    respond: (req) => req.body.request_vars
      ? { status: 403, body: { detail: 'Client variables are not allowed for this agent' } }
      : { body: REPLY },
  }]);
  const { session } = newSession({ fetch, cfg: { requestVars: { user_name: 'Dana' } } });
  await session.connect();
  const errors = [];
  session.on('error', (e) => errors.push(e));
  await assert.rejects(() => session.sendText('hi'), (e) => e.code === 'client_variables_disabled');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'client_variables_disabled');
  assert.equal(session.state, 'connected', 'a failed turn must not kill the session');
});

test('a scope 403 passes through untouched (not mislabeled as a variables problem)', async () => {
  const fetch = fakeFetch([{ match: '/assistant/converse', respond: () => ({ status: 403, body: { detail: 'KS scope mismatch' } }) }]);
  const { session } = newSession({ fetch });
  await session.connect();
  await assert.rejects(() => session.sendText('hi'), (e) => e.status === 403 && e.code !== 'client_variables_disabled');
});

/** A fetch that never resolves until its signal aborts; reports when the request is in flight. */
function hangingFetch() {
  let started;
  const inFlight = new Promise((r) => { started = r; });
  const fetch = (url, init) => new Promise((_, reject) => {
    started();
    const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    if (init.signal.aborted) abort();
    else init.signal.addEventListener('abort', abort, { once: true });
  });
  return { fetch, inFlight };
}

test('disconnect mid-turn aborts the in-flight request without an error re-emit', async () => {
  const { fetch, inFlight } = hangingFetch();
  const { session } = newSession({ fetch });
  await session.connect();
  const errors = [];
  session.on('error', (e) => errors.push(e));
  const turn = session.sendText('hi');
  await inFlight;
  session.disconnect();
  await assert.rejects(() => turn, (e) => e.code === 'aborted');
  assert.equal(errors.length, 0, 'a turn killed by our own disconnect is not an error event');
});

test('caller AbortSignal cancels the turn', async () => {
  const { fetch, inFlight } = hangingFetch();
  const { session } = newSession({ fetch });
  await session.connect();
  const ac = new AbortController();
  const turn = session.sendText('hi', { signal: ac.signal });
  await inFlight;
  ac.abort();
  await assert.rejects(() => turn, (e) => e.code === 'aborted');
});

// ───────────────────────── tool calls ─────────────────────────

const TOOL_TURN = [
  seg({ type: 'think', content: '', threadId: 't-1', messageId: 'm-1' }),
  seg({ type: 'tool', content: 'echo_check {"probe":"ZX41"}', tool_metadata: { id: 'inv-9', wait_for_response: true, type: 'client' } }),
  seg({ type: 'text', content: 'Verified.' }),
].join('\n') + '\n';

test('waitForResponse loop: toolCall dispatched mid-stream, respondToTool ACKs over HTTP with the same KS', async () => {
  const fetch = fakeFetch([
    { match: '/assistant/tool_response', respond: () => ({ body: {} }) },
    { match: '/assistant/converse', respond: () => ({ body: TOOL_TURN }) },
  ]);
  const { session } = newSession({ fetch });
  await session.connect();
  const acks = [];
  session.onToolCall('echo_check', async (args, call) => {
    // ACK from inside the handler, mid-stream — the KalturaChatSession contract.
    acks.push(await session.respondToTool(call.toolMetadata.id, { verified: `OK-${args.probe}` }));
  });
  const r = await session.sendText('probe ZX41');
  assert.equal(r.text, 'Verified.');
  assert.deepEqual(acks, [{ ok: true }]);
  const ack = fetch.calls.find((c) => c.url.endsWith('/assistant/tool_response'));
  assert.equal(ack.headers.authorization, `KS ${CONV_KS}`);
  assert.deepEqual(ack.body, { tool_name: 'echo_check', tool_id: 'inv-9', tool_invocation_id: 'inv-9', response: { verified: 'OK-ZX41' } });
});

test('respondToTool degrades gracefully on unknown/stale ids and validates input', async () => {
  let t = 1_000;
  const fetch = fakeFetch([
    { match: '/assistant/tool_response', respond: () => ({ body: {} }) },
    { match: '/assistant/converse', respond: () => ({ body: TOOL_TURN }) },
  ]);
  const session = new KalturaChatSession({ token: CONV_KS, fetch, now: () => t });
  await session.connect();
  await assert.rejects(() => session.respondToTool('', {}), (e) => e.code === 'bad_request');
  await assert.rejects(() => session.respondToTool('inv-9', ['not', 'a', 'dict']), (e) => e.code === 'bad_request');
  assert.deepEqual(await session.respondToTool('never-seen', { a: 1 }), { ok: false, reason: 'unknown_or_stale' });
  await session.sendText('probe');   // registers pending ack inv-9
  t += 11 * 60_000;                  // older than PENDING_TOOL_ACK_MAX_AGE_MS
  assert.deepEqual(await session.respondToTool('inv-9', { a: 1 }), { ok: false, reason: 'unknown_or_stale' });
});

test('respondToTool: HTTP 4xx/5xx returns {ok:false, reason:"http_error", status} and keeps the call pending', async () => {
  let ackStatus = 422;
  const fetch = fakeFetch([
    { match: '/assistant/tool_response', respond: () => ({ status: ackStatus, body: {} }) },
    { match: '/assistant/converse', respond: () => ({ body: TOOL_TURN }) },
  ]);
  const { session } = newSession({ fetch });
  await session.connect();
  await session.sendText('probe');   // registers pending ack inv-9
  assert.deepEqual(await session.respondToTool('inv-9', { a: 1 }), { ok: false, reason: 'http_error', status: 422 });
  ackStatus = 200;
  assert.deepEqual(await session.respondToTool('inv-9', { a: 1 }), { ok: true });
  assert.deepEqual(await session.respondToTool('inv-9', { a: 1 }), { ok: false, reason: 'unknown_or_stale' }, 'ACK consumed after success');
});

test('respondToTool: no answer in 15 s returns {ok:false, reason:"timeout"} and keeps the call pending', async () => {
  let hang = true;
  const base = fakeFetch([
    { match: '/assistant/tool_response', respond: () => ({ body: {} }) },
    { match: '/assistant/converse', respond: () => ({ body: TOOL_TURN }) },
  ]);
  const fetch = (url, init) => (hang && String(url).endsWith('/assistant/tool_response')
    ? new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))))
    : base(url, init));
  const { session } = newSession({ fetch });
  await session.connect();
  await session.sendText('probe');
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = session.respondToTool('inv-9', { a: 1 });
    mock.timers.tick(15000);
    assert.deepEqual(await pending, { ok: false, reason: 'timeout' });
  } finally { mock.timers.reset(); }
  hang = false;
  assert.deepEqual(await session.respondToTool('inv-9', { a: 1 }), { ok: true });
});

test('semantic dedup within a turn, reset across turns; argsSchema gates dispatch', async () => {
  const DUP_TURN = [
    seg({ type: 'tool', content: 'go {"n":1}' }),
    seg({ type: 'tool', content: 'go {"n":1}' }),     // identical → deduped
    seg({ type: 'tool', content: 'go {"n":"bad"}' }), // schema-invalid
    seg({ type: 'text', content: 'ok' }),
  ].join('\n') + '\n';
  const { session } = newSession({ reply: DUP_TURN });
  await session.connect();
  const fired = [], invalid = [];
  session.on('toolCallInvalid', (p) => invalid.push(p));
  session.onToolCall('go', (args) => fired.push(args), { n: { type: 'int', required: true } });
  await session.sendText('turn 1');
  assert.deepEqual(fired, [{ n: 1 }]);
  assert.equal(invalid.length, 1);
  await session.sendText('turn 2');   // dedup state resets per turn
  assert.deepEqual(fired, [{ n: 1 }, { n: 1 }]);
});

test('fused multi-tool segment: earlier blob recovered via the tool_response name pairing', async () => {
  const FUSED_TURN = [
    seg({ type: 'tool', content: 'open_filing {"quarter":"q1"}{"metric":"revenue"}' }),
    seg({ type: 'tool_response', content: 'show_chart responded with size 120' }),
    seg({ type: 'text', content: 'done' }),
  ].join('\n') + '\n';
  const { session } = newSession({ reply: FUSED_TURN });
  await session.connect();
  const calls = [];
  session.on('toolCall', (c) => calls.push(c.name));
  await session.sendText('go');
  assert.deepEqual(calls, ['open_filing', 'show_chart']);
});

test('a throwing handler is isolated: toolCallResult ok:false, turn still completes', async () => {
  const { session } = newSession({ reply: TOOL_TURN });
  await session.connect();
  const results = [];
  session.on('toolCallResult', (p) => results.push(p.ok));
  session.onToolCall('echo_check', () => { throw new Error('boom'); });
  const r = await session.sendText('probe');
  assert.equal(r.text, 'Verified.');
  assert.deepEqual(results, [false]);
});

test('onToolCall unsubscribe removes the handler and its schema', async () => {
  const { session } = newSession({ reply: TOOL_TURN });
  await session.connect();
  const fired = [];
  const off = session.onToolCall('echo_check', () => fired.push(1));
  off();
  await session.sendText('probe');
  assert.equal(fired.length, 0);
});

// ───────────────────────── OAuth consent-redirect (onOAuthRequired) ─────────────────────────

const OAUTH_TURN = [
  seg({ type: 'text', content: 'One moment' }),
  seg({ type: 'interruption', content: { auth_url: 'https://idp.example.com/authorize?x=1' }, metadata: { subtype: 'oauth_required', tool_name: 'jira', tool_display_name: 'Jira' } }),
].join('\n') + '\n';

test('onOAuthRequired(handler) receives the parsed result + an oauthRequired event fires', async () => {
  const { session } = newSession({ reply: OAUTH_TURN });
  await session.connect();
  const calls = []; const events = [];
  session.onOAuthRequired((r) => calls.push(r));
  session.on('oauthRequired', (r) => events.push(r));

  const r = await session.sendText('connect my jira');
  assert.equal(r.text, 'One moment');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { authUrl: 'https://idp.example.com/authorize?x=1', toolName: 'jira', toolDisplayName: 'Jira' });
  assert.equal(events.length, 1);
});

test('onOAuthRequired dedups the same authUrl within a turn but re-fires next turn', async () => {
  const DUP_OAUTH_TURN = [
    seg({ type: 'interruption', content: { auth_url: 'https://idp.example.com/authorize?x=1' }, metadata: { subtype: 'oauth_required', tool_name: 'jira' } }),
    seg({ type: 'interruption', content: { auth_url: 'https://idp.example.com/authorize?x=1' }, metadata: { subtype: 'oauth_required', tool_name: 'jira' } }),
  ].join('\n') + '\n';
  const { session } = newSession({ reply: DUP_OAUTH_TURN });
  await session.connect();
  const seen = [];
  session.onOAuthRequired(({ authUrl }) => seen.push(authUrl));
  await session.sendText('go');
  assert.equal(seen.length, 1, 'the identical redirect twice in one turn is deduped');
  await session.sendText('go again');   // fresh turn resets dedup
  assert.equal(seen.length, 2);
});

test('a throwing onOAuthRequired handler is isolated: oauthRequiredResult ok:false, turn still completes', async () => {
  const { session } = newSession({ reply: OAUTH_TURN });
  await session.connect();
  const results = [];
  session.on('oauthRequiredResult', (p) => results.push(p.ok));
  session.onOAuthRequired(() => { throw new Error('boom'); });
  const r = await session.sendText('probe');
  assert.equal(r.text, 'One moment');
  assert.deepEqual(results, [false]);
});

test('onOAuthRequired unsubscribe removes the handler', async () => {
  const { session } = newSession({ reply: OAUTH_TURN });
  await session.connect();
  const fired = [];
  const off = session.onOAuthRequired(() => fired.push(1));
  off();
  await session.sendText('probe');
  assert.equal(fired.length, 0);
});

// ───────────────────────── brain-liveness watchdog (peer of session.js's R5) ─────────────────────────

/** A ReadableStream that enqueues each chunk after its own delay, then closes — for exercising real-time gaps between segments. */
function timedStream(chunks) {
  return new ReadableStream({
    async start(controller) {
      for (const c of chunks) {
        if (c.delayMs) await new Promise((r) => setTimeout(r, c.delayMs));
        controller.enqueue(new TextEncoder().encode(c.text));
      }
      controller.close();
    },
  });
}
function timedFetch(chunks) {
  return async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => '', body: timedStream(chunks) });
}

test('a bare keepalive does not settle "thinking", and a keepalive-only gap past brainStallMs surfaces brainStalled', async () => {
  const fetch = timedFetch([
    { delayMs: 0, text: seg({ type: 'keepalive', content: '' }) + '\n' },
    { delayMs: 130, text: seg({ type: 'keepalive', content: '' }) + '\n' },   // past brainStallMs (100) with no progress
    { delayMs: 130, text: seg({ type: 'text', content: 'Still here.' }) + '\n' },
  ]);
  const { session } = newSession({ fetch, cfg: { brainStallMs: 100 } });
  await session.connect();
  const pendingEvents = [];
  session.on('responsePending', () => pendingEvents.push('pending'));
  session.on('responseSettled', () => pendingEvents.push('settled'));
  const stalls = [];
  session.on('brainStalled', (p) => stalls.push(p));
  const r = await session.sendText('hi');
  assert.equal(r.text, 'Still here.');
  assert.deepEqual(pendingEvents, ['pending', 'settled'], 'keepalives must not settle "thinking" early — only the real text segment does');
  assert.ok(stalls.length >= 1, `a keepalive-only gap past brainStallMs must surface brainStalled (got ${stalls.length})`);
  assert.equal(stalls[0].afterMs, 100);
});

test('brain watchdog: REPEATS on sustained keepalive-only traffic, and spoken output clears it', async () => {
  const fetch = timedFetch([
    { delayMs: 0, text: '' },   // stream opens with no data yet
    { delayMs: 260, text: seg({ type: 'text', content: 'Done.' }) + '\n' },   // spans ~2-3 windows of 100ms
  ]);
  const { session } = newSession({ fetch, cfg: { brainStallMs: 100 } });
  await session.connect();
  const stalls = [];
  session.on('brainStalled', (p) => stalls.push(p));
  const r = await session.sendText('hi');
  assert.equal(r.text, 'Done.');
  assert.ok(stalls.length >= 2, `watchdog must repeat while nothing perceivable arrives (got ${stalls.length})`);
  assert.deepEqual(stalls.map((s) => s.count), stalls.map((_, i) => i + 1), 'count must increment each repeat');
  // Real text cleared the watchdog before the turn ended — no further fires after the reply.
  const countAtReply = stalls.length;
  await new Promise((r2) => setTimeout(r2, 250));
  assert.equal(stalls.length, countAtReply, 'spoken output must cancel the watchdog, not just the turn end');
});

test('a tool-only segment does not clear the watchdog (tool spirals still surface brainStalled)', async () => {
  const fetch = timedFetch([
    { delayMs: 0, text: seg({ type: 'tool', content: 'go {"n":1}' }) + '\n' },
    { delayMs: 150, text: seg({ type: 'text', content: 'ok' }) + '\n' },
  ]);
  const { session } = newSession({ fetch, cfg: { brainStallMs: 100 } });
  await session.connect();
  const stalls = [];
  session.on('brainStalled', (p) => stalls.push(p));
  session.onToolCall('go', () => {});
  const r = await session.sendText('hi');
  assert.equal(r.text, 'ok');
  assert.ok(stalls.length >= 1, 'a tool segment must not clear the watchdog before real output arrives');
});

const WAIT_CALL = seg({ type: 'tool', content: 'ask_form {}', tool_metadata: { id: 'inv-w', wait_for_response: true, type: 'client' } }) + '\n';

test('no brainStalled while a client tool waits for the app, and the watch resumes once it is answered', async () => {
  const fetch = timedFetch([
    { delayMs: 0, text: WAIT_CALL },
    { delayMs: 500, text: seg({ type: 'text', content: 'Thanks.' }) + '\n' },
  ]);
  const { session } = newSession({ fetch, cfg: { brainStallMs: 100 } });
  await session.connect();
  const stalls = [];
  let answered = false;
  session.on('brainStalled', () => stalls.push(answered));
  session.onToolCall('ask_form', async (args, call) => {
    await new Promise((r) => setTimeout(r, 250));   // the viewer takes a while
    answered = true;
    await session.respondToTool(call.toolMetadata.id, { a: 1 });
  });
  await session.sendText('hi');
  assert.ok(stalls.length >= 1, 'a slow reply after the answer is still reported');
  assert.ok(stalls.every(Boolean), 'nothing was reported while the viewer was answering');
});

test('brainStalled reports a call that waits for a reply and reached no handler', async () => {
  for (const [what, register, cfg] of [
    ['invalid arguments', (session) => session.onToolCall('ask_form', () => {}, { name: { type: 'str', required: true } }), {}],
    ['stopped', (session) => session.onToolCall('ask_form', (args, call) => session.respondToTool(call.toolMetadata.id, { a: 1 })), { toolRepeatLimit: 1 }],
  ]) {
    const fetch = timedFetch([
      { delayMs: 0, text: WAIT_CALL },
      { delayMs: 350, text: seg({ type: 'text', content: 'Thanks.' }) + '\n' },
    ]);
    const { session } = newSession({ fetch, cfg: { brainStallMs: 100, ...cfg } });
    await session.connect();
    const stalls = [];
    session.on('brainStalled', () => stalls.push(1));
    register(session);
    if (what === 'stopped') await session.sendText('first');   // the handler answers this one, and the next is stopped
    stalls.length = 0;
    await session.sendText('hi');
    assert.ok(stalls.length >= 1, what);
    session.disconnect();
  }
});

test('respondToTool on a stopped call starts the stall window again', async () => {
  const fetch = timedFetch([
    { delayMs: 0, text: WAIT_CALL },
    { delayMs: 600, text: seg({ type: 'text', content: 'Thanks.' }) + '\n' },
  ]);
  const { session } = newSession({ fetch, cfg: { brainStallMs: 200, toolRepeatLimit: 1 } });
  await session.connect();
  session.onToolCall('ask_form', (args, call) => session.respondToTool(call.toolMetadata.id, { a: 1 }));
  await session.sendText('first', null);   // the handler answers this one, and the next is stopped
  let answeredAt = 0; let stalledAt = 0;
  session.on('toolCallStopped', ({ call }) => setTimeout(() => { answeredAt = Date.now(); session.respondToTool(call.toolMetadata.id, { a: 1 }); }, 150));
  session.on('brainStalled', () => { stalledAt ||= Date.now(); });
  await session.sendText('hi');
  assert.ok(answeredAt && stalledAt, 'the call was answered, and the slow reply was reported');
  assert.ok(stalledAt - answeredAt >= 150, `the window started again with the answer (${stalledAt - answeredAt} ms)`);
  session.disconnect();
});

test('respondToTool refuses a non-number for a number field of a form', async () => {
  const call = seg({ type: 'tool', content: 'show_user_properties_form {"form_id": 0}', tool_metadata: { id: 'inv-f', wait_for_response: true, args: { sections: [{ fields: [{ key: 'team_size', type: 'number' }] }] } } }) + '\n';
  const fetch = fakeFetch([
    { match: '/assistant/tool_response', respond: () => ({ body: {} }) },
    { match: '/assistant/converse', respond: () => ({ body: call }) },
  ]);
  const { session } = newSession({ fetch });
  await session.connect();
  await session.sendText('form');
  await assert.rejects(() => session.respondToTool('inv-f', { team_size: 'abc' }), (e) => e.code === 'bad_request' && /team_size/.test(e.detail));
  assert.equal(fetch.calls.some((c) => c.url.endsWith('/assistant/tool_response')), false);
  assert.deepEqual(await session.respondToTool('inv-f', { team_size: 7 }), { ok: true });
});

// ───────────────────────── tool spiral soft-limit signal ─────────────────────────
// The KalturaAvatarSession peer of these lives in test/e2e/resilience.test.js. Chat mode
// has no socket to cold-reconnect, so only the soft signal is ported here — see
// _checkToolSpiral's doc comment in chat-session.js.

function spiralReply(n) {
  return Array.from({ length: n }, () => seg({ type: 'tool', content: 'show_widget {"kind":"summary"}' })).join('\n') + '\n';
}

test('tool spiral soft signal: trips after N raw tool segments in one turn', async () => {
  const { session } = newSession({ cfg: { toolSpiralLimit: 4 }, reply: spiralReply(4) });
  await session.connect();
  let detected = null; session.on('toolSpiralDetected', (p) => { detected = p; });
  await session.sendText('show me the revenue widget');
  assert.ok(detected, 'the soft breaker must trip once the spiral limit is reached');
  assert.equal(detected.count, 4);
  assert.equal(detected.limit, 4);
});

test('tool spiral soft signal: fires toolSpiralDetected AT MOST ONCE per turn', async () => {
  const { session } = newSession({ cfg: { toolSpiralLimit: 3 }, reply: spiralReply(10) });
  await session.connect();
  let fireCount = 0; session.on('toolSpiralDetected', () => { fireCount++; });
  await session.sendText('show me the revenue widget');
  assert.equal(fireCount, 1, 'toolSpiralDetected must not re-fire on every subsequent retry past the limit');
});

test('tool spiral soft signal: does NOT trip on normal, distinct tool calls under the limit', async () => {
  const { session } = newSession({ cfg: { toolSpiralLimit: 4 }, reply: spiralReply(2) });
  await session.connect();
  let detected = false; session.on('toolSpiralDetected', () => { detected = true; });
  await session.sendText('walk me through slide 3');
  assert.equal(detected, false, 'two ordinary tool segments must not trip a breaker sized for a real spiral');
});

test('tool spiral soft signal: resets its count each turn (a fresh sendText)', async () => {
  // Same fake route answers both sendText calls (fakeFetch matches by URL, not call
  // count) — 2 tool segments per turn is deliberately under the limit of 3 on its own;
  // the assertion is that the SECOND turn doesn't inherit the first turn's count.
  const { session } = newSession({ cfg: { toolSpiralLimit: 3 }, reply: spiralReply(2) });
  await session.connect();
  let fireCount = 0; session.on('toolSpiralDetected', () => { fireCount++; });
  await session.sendText('turn one');
  await session.sendText('turn two');
  assert.equal(fireCount, 0, 'a fresh turn must not inherit the previous turn\'s tool-segment count');
});

// ───────────────────────── kickoff ─────────────────────────

test('kickoff: sent as the first converse turn on connect(), exactly once, before any queued sendText', async () => {
  const { session, fetch } = newSession({ cfg: { kickoff: 'Greet the user.' } });
  const users = [];
  session.on('transcript', (t) => { if (t.type === 'user') users.push(t.text); });
  const starts = []; session.on('turnStart', (p) => starts.push(p));
  assert.deepEqual(session.kickoff, { text: 'Greet the user.', echo: false, sent: false });
  await session.connect();
  assert.deepEqual(session.kickoff, { text: 'Greet the user.', echo: false, sent: true });
  const reply = await session.sendText('next');   // rides the turn chain → lands after the kickoff turn
  assert.equal(fetch.calls.length, 2);
  assert.equal(fetch.calls[0].body.userMessage, 'Greet the user.');
  assert.equal(fetch.calls[1].body.userMessage, 'next');
  assert.equal(reply.text, 'Hello world');
  assert.deepEqual(users, ['next'], 'kickoff text is not echoed as a user transcript by default');
  assert.equal(starts.length, 2, 'the kickoff is a real turn: turnStart fires for it');
});

test('kickoff: echo:true shows the kickoff as a user transcript', async () => {
  const { session } = newSession({ cfg: { kickoff: { text: 'Greet the user.', echo: true } } });
  const users = [];
  session.on('transcript', (t) => { if (t.type === 'user') users.push(t.text); });
  await session.connect();
  await session.sendText('next');
  assert.deepEqual(users, ['Greet the user.', 'next']);
});

test('kickoff: carries request_vars and seeds the thread like any other turn', async () => {
  const { session, fetch } = newSession({ cfg: { kickoff: 'Greet the user.', requestVars: { user_name: 'Dana' } } });
  await session.connect();
  await session.sendText('next');
  assert.deepEqual(fetch.calls[0].body.request_vars, { user_name: 'Dana' });
  assert.equal(fetch.calls[1].body.threadId, 't-1', 'the second turn continues the thread the kickoff opened');
});

test('kickoff: omitted / empty → null and no converse call on connect()', async () => {
  for (const cfg of [{}, { kickoff: '' }, { kickoff: '  ' }, { kickoff: null }]) {
    const { session, fetch } = newSession({ cfg });
    assert.equal(session.kickoff, null);
    await session.connect();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(fetch.calls.length, 0);
  }
});

test('kickoff: wrong shapes throw bad_request at construction', () => {
  for (const bad of [5, ['x'], { text: 1 }, { text: 'x', echo: 'y' }]) {
    assert.throws(() => newSession({ cfg: { kickoff: bad } }), (e) => e.code === 'bad_request');
  }
});

test('kickoff: a failed kickoff turn emits warning kickoff_failed and the next sendText still works', async () => {
  let calls = 0;
  const fetch = fakeFetch([{ match: '/assistant/converse', respond: () => (calls++ === 0 ? { status: 500, body: { message: 'boom' } } : { body: REPLY }) }]);
  const { session } = newSession({ fetch, cfg: { kickoff: 'Greet the user.' } });
  const warnings = []; session.on('warning', (w) => warnings.push(w));
  const errors = []; session.on('error', (e) => errors.push(e));
  await session.connect();
  const reply = await session.sendText('next');
  assert.equal(reply.text, 'Hello world');
  assert.equal(warnings.filter((w) => w.code === 'kickoff_failed').length, 1);
  assert.equal(typeof warnings[0].detail, 'string');
  assert.equal(errors.length, 1, 'the turn error is still reported through error, like any turn');
  assert.equal(session.state, 'connected');
});

test('respondToTool: a 404 is final and drops the pending call', async () => {
  const fetch = fakeFetch([
    { match: '/assistant/tool_response', respond: () => ({ status: 404, body: {} }) },
    { match: '/assistant/converse', respond: () => ({ body: TOOL_TURN }) },
  ]);
  const { session } = newSession({ fetch });
  await session.connect();
  await session.sendText('probe');
  assert.deepEqual(await session.respondToTool('inv-9', { a: 1 }), { ok: false, reason: 'http_error', status: 404 });
  assert.deepEqual(await session.respondToTool('inv-9', { a: 1 }), { ok: false, reason: 'unknown_or_stale' });
});

test('respondToTool(id, null) skips the call: the server receives response null', async () => {
  const fetch = fakeFetch([
    { match: '/assistant/tool_response', respond: () => ({ body: {} }) },
    { match: '/assistant/converse', respond: () => ({ body: TOOL_TURN }) },
  ]);
  const { session } = newSession({ fetch });
  await session.connect();
  await session.sendText('probe');
  assert.deepEqual(await session.respondToTool('inv-9', null), { ok: true });
  assert.strictEqual(fetch.calls.find((c) => c.url.endsWith('/assistant/tool_response')).body.response, null);
  await assert.rejects(() => session.respondToTool('inv-9', undefined), (e) => e.code === 'bad_request');
});

// ───────────────────────── repeat guard ─────────────────────────
// The KalturaAvatarSession peer of these lives in test/e2e/turn-state.test.js.

const NEXT_TURN = [seg({ type: 'tool', content: 'next_slide {}' }), seg({ type: 'text', content: 'Done.' })].join('\n') + '\n';

/** A handler that answers every call with sendText(), `rounds` times at most. */
async function chatLoop({ rounds, cfg = {}, send = (session) => session.sendText('Done.') }) {
  const { session } = newSession({ cfg, reply: NEXT_TURN });
  await session.connect();
  const ran = []; const stopped = [];
  let last = Promise.resolve();
  session.on('toolCallStopped', (p) => stopped.push([p.call.name, p.count, p.limit]));
  session.onToolCall('next_slide', () => { ran.push(1); if (ran.length < rounds) last = send(session); });
  await session.sendText('Next slide.');
  for (let n = -1; n !== ran.length + stopped.length;) { n = ran.length + stopped.length; await last; }
  session.disconnect();
  return { ran: ran.length, stopped };
}

test('repeat guard: a handler that answers every call with sendText() is stopped after 30 runs', async () => {
  assert.deepEqual(await chatLoop({ rounds: 100 }), { ran: 30, stopped: [['next_slide', 31, 30]] });
});

test('repeat guard: text the user sends from a key press or a click is never stopped', async () => {
  const r = await chatLoop({ rounds: 50, send: (session) => withUserGesture(true, () => session.sendText('Next slide.')) });
  assert.deepEqual(r, { ran: 50, stopped: [] });
});

test('repeat guard: text the app marks with fromUser is the user\'s, with no browser to say so', async () => {
  const r = await chatLoop({ rounds: 50, send: (session) => session.sendText('Next slide.', { fromUser: true }) });
  assert.deepEqual(r, { ran: 50, stopped: [] });
  assert.equal((await chatLoop({ rounds: 50, send: (session) => session.sendText('Next slide.', /** @type {any} */ ({ fromUser: 1, byUser: true })) })).ran, 30, 'only fromUser: true counts');
});

test('repeat guard: app text sent after a pause is never stopped, and the pause is counted from the end of the last turn', async () => {
  let now = 1000;
  const { session } = newSession({ cfg: { now: () => now }, reply: NEXT_TURN });
  await session.connect();
  const ran = [];
  session.onToolCall('next_slide', () => ran.push(1));
  for (let i = 0; i < 50; i++) { await session.sendText('Next slide.'); now += 30000; }
  assert.equal(ran.length, 50);
  for (let i = 0; i < 50; i++) { await session.sendText('Next slide.'); now += 29999; }
  assert.equal(ran.length, 80, '30 more: the first follows a pause, the 31st is stopped');
  session.disconnect();
});

test('repeat guard: the gesture is read when sendText() is called, not when the queued turn starts', async () => {
  const { session } = newSession({ reply: NEXT_TURN });
  await session.connect();
  const sent = mock.method(session._repeatGuard, 'textSent');
  const first = session.sendText('one');                                                             // in flight
  const { queued } = await withUserGesture(true, () => ({ queued: session.sendText('two') }));      // queued inside a gesture, sent after it
  await Promise.all([first, queued]);
  assert.deepEqual(sent.mock.calls.map((c) => c.arguments[0]), [false, true]);
  session.disconnect();
});

test('repeat guard: toolRepeatLimit sets it and 0 turns it off', async () => {
  assert.equal((await chatLoop({ rounds: 20, cfg: { toolRepeatLimit: 5 } })).ran, 5);
  assert.equal((await chatLoop({ rounds: 50, cfg: { toolRepeatLimit: 0 } })).ran, 50);
  for (const off of [-1, NaN]) assert.equal((await chatLoop({ rounds: 50, cfg: { toolRepeatLimit: off } })).ran, 50, `${off} turns it off`);
});

test('repeat guard: a stopped call that waits for a reply can still be answered', async () => {
  const fetch = fakeFetch([
    { match: '/assistant/tool_response', respond: () => ({ body: {} }) },
    { match: '/assistant/converse', respond: () => ({ body: WAIT_CALL }) },
  ]);
  const { session } = newSession({ fetch, cfg: { toolRepeatLimit: 1 } });
  await session.connect();
  const acks = [];
  session.onToolCall('ask_form', (args, call) => session.respondToTool(call.toolMetadata.id, { a: 1 }));
  session.on('toolCallStopped', ({ call }) => acks.push(session.respondToTool(call.toolMetadata.id, { status: 'not_run' })));
  await session.sendText('one');
  await session.sendText('two');
  assert.deepEqual(await Promise.all(acks), [{ ok: true }]);
  session.disconnect();
});
