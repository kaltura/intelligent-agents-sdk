/**
 * KalturaChatSession — the text-only conversation transport.
 *
 * Talks to the SAME brain and the SAME thread as `KalturaAvatarSession`,
 * over plain HTTPS instead of a socket + WebRTC: each `sendText()` turn is one
 * `POST /assistant/converse` NDJSON stream, authenticated with the same
 * conversation KS. No mic, no camera, no video element, no socket.io — this
 * module never imports getUserMedia, WHEP, or a socket factory, so a chat-only
 * page ships none of that and never triggers a permission prompt.
 *
 * Feature parity with the avatar transport where the wire allows it:
 *   - `request_vars` / `setDynamicPrompt` — same canonical-map merge semantics;
 *     the full map rides EVERY turn (HTTP has no join to persist it).
 *   - client-side commands — `onToolCall` with the same per-turn semantic dedup,
 *     schema check, and fused-segment recovery as the live socket.
 *   - `waitForResponse:true` tools — `respondToTool()` POSTs the same
 *     `/assistant/tool_response` ACK with the same KS; because segments are
 *     parsed MID-STREAM, the brain unblocks and finishes the SAME turn.
 *   - thread continuity — seed `cfg.threadId` with another session's
 *     `threadId` getter to continue that conversation here (works both
 *     directions, avatar ⇄ chat).
 *
 * Emits the transport-agnostic event subset (`transcript`, `turnStart`,
 * `turnEnd`, `toolCall`, `toolCallResult`, `toolCallInvalid`, `toolCallStopped`, `stateChange`,
 * `oauthRequired`, `oauthRequiredResult`, `responsePending`, `responseSettled`,
 * `brainStalled`, `toolSpiralDetected`, `sessionCompleted`, `warning`, `error`,
 * `ended`) with the same payload
 * shapes as `KalturaAvatarSession`, so app code written against the events
 * works unchanged when `KalturaAgentSession` swaps transports.
 *
 * ZERO runtime deps; `fetch` is injectable for tests (default global fetch).
 */
import { Emitter } from './emitter.js';
import { assertRequestVars, remapConverseError } from '../management/conversations.js';
import { validateCapabilities } from '../management/capabilities.js';
import { inspectKs } from '../management/ks-inspect.js';
import { KalturaError, errorFromResponse, errorFromErrorSegments } from '../core/errors.js';
import { fetchWithTimeout, TOOL_RESPONSE_TIMEOUT_MS } from './fetch-timeout.js';
import { normalizeKickoff } from '../core/opening.js';
import { makeAuditEmitter } from '../core/session.js';
import { sanitizeJson } from '../core/safety.js';
import { resolveEndpoints } from '../core/endpoints.js';
import { randId } from '../core/ids.js';
import { pickResponseHeaders, makeResponseNotifier } from '../core/response-headers.js';
import {
  parseConverseStream, parseToolCall, parseToolResponseName, parseOAuthRequired, canonicalJson,
  validateToolArgs, SPOKEN_TYPES, converseBodyOrThrow,
} from '../core/stream.js';
import { createSessionCompleter } from './session-complete.js';
import { formNumberKeys, assertNumberValues, waitsForApp } from './pending-tool.js';
import { RepeatGuard, inUserGesture } from './repeat-guard.js';

// A bare `keepalive` segment (Genie pinging a still-open-but-otherwise-quiet stream)
// is not perceivable output — it must not settle the "thinking" signal or the
// brain-stall watchdog below, the exact peer of KalturaAvatarSession excluding
// `think` from the same two gates. Without this, the FIRST keepalive ping (which
// can repeat forever if the backend call it's waiting on is stuck) silently
// turns off "thinking" and never signals anything else — dead air with no warning.
const NON_PERCEIVABLE_TYPES = new Set(['think', 'keepalive']);

// Same backstop as KalturaAvatarSession (see its PENDING_TOOL_ACK_MAX_AGE_MS
// doc): well above the largest client({timeout}) bound, so sweeping an entry
// never removes one that is still valid.
const PENDING_TOOL_ACK_MAX_AGE_MS = 10 * 60_000;

export class KalturaChatSession extends Emitter {
  /**
   * @param {object} cfg
   * @param {string|{ks:string}} cfg.token CONVERSATION KS (raw string or a minted Token object) — same token kind the avatar transport uses.
   * @param {import('../core/endpoints.js').KalturaRegion} [cfg.region] Region your partner lives in. Default `'nvp1'` (US). Picks the default `genieUrl`. An unknown code throws `bad_request`.
   * @param {string} [cfg.genieUrl] Genie base URL. Overrides the region value.
   * @param {string} [cfg.threadId] Seed thread id — pass another session's `threadId` to continue that conversation.
   * @param {Record<string, string|number|boolean|null>} [cfg.requestVars] Initial `{{var}}` request_vars map (validated now; rides every turn).
   * @param {Record<string, 'on'|'off'>} [cfg.capabilities] Per-request capability overrides (validated now; sent verbatim on every turn). Omit to use the intellect's configured defaults.
   * @param {typeof fetch} [cfg.fetch] Injectable fetch (default global) — for tests/instrumentation.
   * @param {(level:string, msg:string, ...rest:any[])=>void} [cfg.logger]
   * @param {(info:import('../core/response-headers.js').ResponseInfo)=>void} [cfg.onResponse] Called when the converse call gets a response (success or failure) with `{ method, path, status, ok, attempt, requestId, headers }`. `headers` holds the diagnostic response headers, redacted. Failures also carry them on `err.headers`. A throwing hook is ignored.
   * @param {(e:object)=>void} [cfg.onAuditEvent] Structured audit hook (same event stream as the avatar transport).
   * @param {string} [cfg.subjectId] Opaque operator-assigned subject id stamped onto audit events (never a name/PHI).
   * @param {string|number} [cfg.partnerId] Override for the audit partner id (else read from a plaintext token, if possible).
   * @param {boolean} [cfg.allowInsecureTransport] Localhost/dev only — allow an http:// genieUrl (loud warning).
   * @param {() => number} [cfg.now] Injectable clock (deterministic tests).
   * @param {number} [cfg.brainStallMs] How long to wait for perceivable output before emitting a
   *   repeating `brainStalled` warning — the exact peer of `KalturaAvatarSession`'s watchdog (same
   *   event shape `{afterMs, count}`, same default, same "warn forever, never cancel the turn"
   *   behavior — a tool-call turn or a stuck backend call can legitimately run long). Default 12000.
   * @param {number} [cfg.toolSpiralLimit] Soft tool-call-loop limit before emitting
   *   `toolSpiralDetected` — the peer of `KalturaAvatarSession`'s `cfg.toolSpiralLimit` (same
   *   signal-only contract: counts raw `type:"tool"` segments per turn, dedup-independent, and
   *   fires at most once per turn once the count reaches this limit). Unlike the avatar transport
   *   there is no hard-limit cold-reconnect escalation here — a chat turn is a plain HTTPS request
   *   with no socket to rebuild, so a stuck turn is bounded by the caller's own `sendText({signal})`
   *   abort, not by this session. Default 10. Set 0/false to disable.
   * @param {number} [cfg.toolRepeatLimit] How many times an identical tool call may run with no user input in
   *   between. The next one is not run and is reported as `toolCallStopped`. It stops a tool handler that answers a
   *   call with `sendText()` from looping. User input is text sent from a key press or a click or with `{ fromUser: true }`. Same option and
   *   event as `KalturaAvatarSession`. Default 30. `0` turns it off.
   * @param {boolean} [cfg.sessionCompleteOnEnd] Signal genie (`POST {genieUrl}/thread/session_completed`) the moment this conversation truly ends. Default true; `false` disables the POST and its listeners entirely. See `KalturaAvatarSession`'s cfg doc for the full option set (identical names/defaults on both transports).
   * @param {string} [cfg.sessionCompletePath] Default `'/thread/session_completed'`.
   * @param {number} [cfg.sessionCompleteTimeoutMs] Default 5000.
   * @param {boolean} [cfg.pageLifecycleAware] Default true when `document.addEventListener` exists.
   * @param {number} [cfg.hiddenGraceMs] Default 30000.
   * @param {boolean} [cfg.completeOnHiddenGrace] Default true.
   * @param {boolean} [cfg.completeOnBfcache] Default true.
   * @param {boolean} [cfg.crossTabPresence] Default true in a browser (`document` + `BroadcastChannel` both exist) — Node has a global `BroadcastChannel` too, but presence tracking is a same-device-tab feature and must not open one server-side.
   * @param {string} [cfg.presenceChannelPrefix] Default `'kaltura-agents:thread'`.
   * @param {number} [cfg.presenceHeartbeatMs] Default 4000.
   * @param {number} [cfg.presenceStaleMs] Default 12000.
   * @param {'throw'|'warn'} [cfg.onErrorSegment] What `sendText()` does when the server refuses a turn
   *   in-band (HTTP 200 plus a `type:"error"` segment, for example `No permission for thread` for a
   *   `threadId` another user owns). `'throw'` (default) emits `error` and rejects with a
   *   {@link KalturaError} (`thread_access_denied` or `stream_error`, segments in `err.body`).
   *   `'warn'` resolves with the segments as before and emits a `warning` with the same code.
   *   Any other value throws `bad_request`.
   * @param {string|{text:string, echo?:boolean}} [cfg.kickoff]  A first turn the SDK sends for you on `connect()`,
   *   exactly once per session object, through the same serialized path as `sendText()`. Its user-side
   *   `transcript` echo is skipped unless `echo: true`. Empty/whitespace text sends nothing. Any other
   *   type throws `bad_request`. A failed send surfaces as a `warning` (`code: 'kickoff_failed'`).
   */
  constructor(cfg) {
    super();
    if (!cfg || !cfg.token) throw new KalturaError({ type: 'about:blank', title: 'token required', code: 'bad_request', detail: 'new KalturaChatSession({ token }) needs a conversation KS.' });
    this._log = cfg.logger || (() => {});
    this._notify = makeResponseNotifier(cfg.onResponse, this._log);
    this._warned = new Set();
    const raw = typeof cfg.token === 'object' && typeof cfg.token.ks === 'string' ? cfg.token.ks : cfg.token;
    if (typeof raw !== 'string' || !raw) throw new KalturaError({ type: 'about:blank', title: 'token required', code: 'bad_request', detail: 'token must be a KS string or a { ks } object.' });
    // Token is a secret: store it non-enumerable so it can't be JSON.stringify'd /
    // console.logged off the instance by accident (same posture as KalturaAvatarSession).
    Object.defineProperty(this, '_token', { value: raw, writable: true, enumerable: false, configurable: true });
    this._genieUrl = resolveEndpoints(cfg, ['genieUrl'], (m) => this._warnOnce('insecure-genie', m)).genieUrl;
    // Canonical request_vars map for the whole session — validated up front so a
    // bad value fails at construction, not silently at the first turn.
    this._requestVars = assertRequestVars(cfg.requestVars, 'KalturaChatSession requestVars');
    if (cfg.capabilities !== undefined) validateCapabilities(cfg.capabilities, 'KalturaChatSession capabilities');
    this._capabilities = cfg.capabilities;
    { const f = cfg.fetch || globalThis.fetch; this._fetch = typeof f === 'function' ? f.bind(globalThis) : f; }
    if (cfg.onErrorSegment !== undefined && cfg.onErrorSegment !== 'throw' && cfg.onErrorSegment !== 'warn') {
      throw new KalturaError({ type: 'about:blank', title: 'bad onErrorSegment', code: 'bad_request', detail: `KalturaChatSession onErrorSegment must be 'throw' or 'warn', got ${JSON.stringify(cfg.onErrorSegment)}.` });
    }
    this._onErrorSegment = cfg.onErrorSegment ?? 'throw';
    this._threadId = cfg.threadId;
    this._lastMessageId = undefined;
    const info = inspectKs(raw);
    this._partnerId = cfg.partnerId !== undefined ? String(cfg.partnerId) : (info.partnerId || '');
    this._subjectId = cfg.subjectId != null ? String(cfg.subjectId) : null;
    this._audit = makeAuditEmitter(cfg.onAuditEvent, this._partnerId, 'ovp/chat-session', this._subjectId);
    this._now = cfg.now || (() => Date.now());
    // Tool-dispatch state — same semantics as KalturaAvatarSession (per-turn
    // semantic dedup, schema map, fused-blob recovery, bounded pending-ACK map).
    this._toolCallHandlers = new Map();
    this._toolCallSchemas = new Map();
    this._firedToolCalls = new Set();
    this._turnDispatchedToolNames = new Set();
    this._pendingFusedBlobs = [];
    this._pendingToolAcks = new Map();
    // OAuth consent-redirect dispatch — same shape as KalturaAvatarSession's.
    this._oauthRequiredHandlers = [];
    this._firedOAuthRequired = new Set();
    this._sessionGen = 0;
    this._turnChain = Promise.resolve();   // serializes sendText turns (one converse at a time)
    this._activeTurnAbort = null;
    this._brainStallMs = cfg.brainStallMs ?? 12000;
    this._brainStallTimer = null;
    this._brainStallFireCount = 0;
    this._stallHold = new Set();   // ids of client tool calls the watchdog is waiting on the app for
    // Tool-call spiral soft-limit signal — see `_checkToolSpiral` and the cfg.toolSpiralLimit
    // doc above. Per-turn counter, reset in `_converseTurn` at the same point the other
    // per-turn dedup state resets.
    this._toolSpiralLimit = cfg.toolSpiralLimit ?? 10;
    this._turnToolSegCount = 0;
    this._toolSpiralSignaled = false;
    // Stops an identical tool call that keeps running with no user in the loop (see repeat-guard.js). 0, a negative number or NaN turns it off.
    this._toolRepeatLimit = Math.max(0, cfg.toolRepeatLimit ?? 30) || 0;
    this._repeatGuard = new RepeatGuard();
    /** @type {number|null} */ this._turnEndedAt = null;
    // Signal genie the moment the conversation truly ends — the exact peer of
    // KalturaAvatarSession's completer (see session-complete.js).
    this._completer = createSessionCompleter({
      fetch: this._fetch,
      genieUrl: this._genieUrl,
      path: cfg.sessionCompletePath || '/thread/session_completed',
      getToken: () => this._token,
      audit: this._audit,
      emit: (ev, payload) => this.emit(ev, payload),
      log: this._log,
      now: this._now,
      enabled: cfg.sessionCompleteOnEnd ?? true,
      timeoutMs: cfg.sessionCompleteTimeoutMs ?? 5000,
      pageLifecycleAware: cfg.pageLifecycleAware ?? (typeof document !== 'undefined' && typeof document.addEventListener === 'function'),
      hiddenGraceMs: cfg.hiddenGraceMs ?? 30000,
      completeOnHiddenGrace: cfg.completeOnHiddenGrace ?? true,
      completeOnBfcache: cfg.completeOnBfcache ?? true,
      // Gated on `document` too, not just the constructor — Node ships a global
      // BroadcastChannel that would otherwise open a real channel (and keep the
      // process alive) outside a browser. Presence tracking is a same-device-tab
      // feature; it has no meaning server-side.
      crossTabPresence: cfg.crossTabPresence ?? (typeof document !== 'undefined' && typeof BroadcastChannel === 'function'),
      presenceChannelPrefix: cfg.presenceChannelPrefix || 'kaltura-agents:thread',
      presenceHeartbeatMs: cfg.presenceHeartbeatMs ?? 4000,
      presenceStaleMs: cfg.presenceStaleMs ?? 12000,
    });
    if (this._threadId) this._completer.noteThreadId(this._threadId);
    this._kickoff = normalizeKickoff(cfg.kickoff, 'KalturaChatSession');
    this._kickoffSent = false;
    /** @type {'idle'|'connected'|'closed'} */
    this.state = 'idle';
  }

  /**
   * Mark the session live. No network happens here — a chat turn is a plain
   * HTTPS request, so there is nothing to pre-establish; this exists for
   * transport-interface parity (KalturaAgentSession drives every transport
   * through the same connect → send → disconnect lifecycle). Throws typed
   * `invalid_state` if the session is already connected or closed — construct
   * a new KalturaChatSession to start over.
   * @returns {Promise<void>}
   */
  async connect() {
    if (this.state !== 'idle') {
      throw new KalturaError({ type: 'about:blank', title: 'already started', code: 'invalid_state', detail: `connect() is only valid once, from state "idle" (state="${this.state}") — construct a new KalturaChatSession to reconnect.` });
    }
    this._setState('connected');
    this._completer.wire();
    this._maybeSendKickoff();
  }

  /**
   * The configured kickoff, for debugging/observability: `{ text, echo, sent }`, or `null`
   * when none was configured (read-only).
   * @returns {{text:string, echo:boolean, sent:boolean}|null}
   */
  get kickoff() {
    return this._kickoff ? { text: this._kickoff.text, echo: this._kickoff.echo, sent: this._kickoffSent } : null;
  }

  /**
   * Queue `cfg.kickoff` as the first turn, exactly once. Rides `_turnChain` like `sendText()`,
   * so a `sendText()` issued right after `connect()` runs after the kickoff reply. A rejected
   * turn surfaces as a `warning` (`code: 'kickoff_failed'`); it never rejects `connect()`.
   */
  _maybeSendKickoff() {
    if (!this._kickoff || this._kickoffSent || this.state !== 'connected') return;
    this._kickoffSent = true;
    this._queueTurn(this._kickoff.text, { echo: this._kickoff.echo })
      .catch((e) => this.emit('warning', { code: 'kickoff_failed', message: 'The kickoff text could not be sent.', detail: String(e?.detail || e?.message || e) }));
  }

  /**
   * Append one turn to `_turnChain` and return its promise. The chain itself
   * never rejects (a failed turn still rejects the returned promise for its
   * caller), so a failed turn never blocks the next one.
   * @param {string} text @param {{signal?: AbortSignal, echo?: boolean, byUser?: boolean}} opts
   */
  _queueTurn(text, opts) {
    const run = () => this._converseTurn(text, opts);
    const turn = this._turnChain.then(run, run);
    this._turnChain = turn.then(() => {}, () => {});
    return turn;
  }

  /**
   * Send one user text turn and stream the reply. Turns are serialized: a
   * second sendText() awaits the previous turn's stream end. Segments are
   * processed MID-STREAM, so an `onToolCall` handler that calls
   * {@link respondToTool} unblocks a `waitForResponse:true` brain within the
   * same turn.
   *
   * Events fired during the turn: `transcript` (`{text, type:'user'}`) for the
   * sent text, `turnStart`/`responsePending` at dispatch, `transcript`
   * (`{text, type:'final'}`) per spoken segment, `toolCall`/`toolCallResult`/
   * `toolCallInvalid`/`toolCallStopped` per client command, then `responseSettled`/`turnEnd`.
   *
   * Request variables need the intellect's `allow_client_variables` gate ON
   * (it is on by default). When you send request variables and the gate is OFF,
   * one of two things happens:
   * - Silent empty turn: the turn resolves with empty `text` and zero
   *   segments, no error. The session emits a once-per-session `warning`
   *   (`code: 'empty_turn_with_request_vars'`, var KEYS only, never values).
   * - Loud error: the request is rejected with a 403 that says client variables
   *   are not allowed. `sendText()` rejects with `KalturaError`
   *   `client_variables_disabled` and the session also emits `error`. The
   *   session stays connected.
   *
   * Fix both by turning the gate on:
   * `intellects.setClientVariablesEnabled(configId, true, adminKs)`.
   * @param {string} text
   * @param {{signal?: AbortSignal, fromUser?: boolean}} [opts] Abort cancels the in-flight turn. `fromUser: true` says
   *   the user gave this input in a way the browser cannot see, or there is no browser: a button on a host page, a
   *   message your server passes on. It starts the repeat count over (`toolRepeatLimit`). Never set it for text your
   *   code sends on its own.
   * @returns {Promise<{text:string, threadId:string|undefined, messageId:string|undefined, segments:object[]}>}
   *   The collected turn — `text` is the concatenated spoken/visible prose.
   */
  async sendText(text, opts = {}) {
    this._requireConnected('sendText');
    if (typeof text !== 'string' || !text.trim()) throw new KalturaError({ type: 'about:blank', title: 'bad sendText', code: 'bad_request', detail: 'sendText(text) needs a non-empty string.' });
    return this._queueTurn(text, { ...opts, byUser: opts?.fromUser === true || inUserGesture() });   // read now: a gesture lapses within seconds, and the turn may wait in the queue
  }

  /** @param {string} text @param {{signal?: AbortSignal, echo?: boolean, byUser?: boolean}} opts `echo:false` skips the user-side `transcript` emit (kickoff only). `byUser`: the user's input (a key press, a click, `fromUser`). */
  async _converseTurn(text, opts) {
    this._requireConnected('sendText');   // re-check: state may have changed while queued
    const gen = this._sessionGen;
    const turnId = randId(12);
    const ac = new AbortController();
    this._activeTurnAbort = ac;
    if (opts.signal) {
      if (opts.signal.aborted) ac.abort();
      else opts.signal.addEventListener('abort', () => ac.abort(), { once: true });
    }
    // New turn: reset the per-turn dedup state (same reset points as the live socket).
    this._firedToolCalls.clear();
    this._turnDispatchedToolNames.clear();
    this._pendingFusedBlobs = [];
    this._turnToolSegCount = 0;
    this._toolSpiralSignaled = false;
    this._firedOAuthRequired.clear();
    this._repeatGuard.textSent(!!opts.byUser, this._turnEndedAt === null ? 0 : this._now() - this._turnEndedAt);
    if (opts.echo !== false) this.emit('transcript', { text, type: 'user', speechId: null, words: [] });
    this.emit('turnStart', { speechId: null, turnId, isNewTurn: true });
    this.emit('responsePending', {});
    this._armBrainWatchdog();
    const body = { userMessage: text, sse: false };
    if (this._threadId) body.threadId = this._threadId;
    if (this._requestVars && Object.keys(this._requestVars).length) body.request_vars = this._requestVars;
    if (this._capabilities !== undefined) body.capabilities = this._capabilities;
    let collectedText = '';
    const segments = [];
    let settled = false;
    const settle = () => { if (!settled) { settled = true; this.emit('responseSettled', {}); } };
    try {
      const stream = await this._converseFetch(body, ac.signal);
      for await (const seg of parseConverseStream(stream)) {
        if (!(seg.type && NON_PERCEIVABLE_TYPES.has(seg.type))) settle();
        // Watchdog clears ONLY on segments a caller can actually perceive — spoken content or a
        // GenUI widget. `tool`/`tool_response`/`think`/`keepalive` never clear it, so a tool-only
        // spiral (or a stuck backend call pinging bare keepalives) still surfaces `brainStalled`.
        if (seg.type && (SPOKEN_TYPES.has(seg.type) || seg.type === 'unisphere-tool')) this._clearBrainWatchdog();
        segments.push(seg);
        this._completer.touch();
        if (seg.threadId && !this._threadId) { this._threadId = seg.threadId; this._completer.noteThreadId(this._threadId); }
        if (seg.messageId && !this._lastMessageId) this._lastMessageId = seg.messageId;
        if (seg.type === 'tool') this._checkToolSpiral();
        const call = parseToolCall(seg);
        if (call) this._dispatchToolCall(call);
        else this._recoverFusedToolResponse(parseToolResponseName(seg));
        const oauth = parseOAuthRequired(seg);
        if (oauth) this._dispatchOAuthRequired(oauth);
        if (seg.type && SPOKEN_TYPES.has(seg.type) && typeof seg.content === 'string' && seg.content) {
          collectedText += seg.content;
          this.emit('transcript', { text: seg.content, type: 'final', speechId: null, words: [] });
        }
      }
      const segErr = errorFromErrorSegments(segments, {
        path: '/assistant/converse', threadId: this._threadId,
        partial: { text: collectedText, threadId: this._threadId, messageId: this._lastMessageId },
      });
      if (segErr && this._onErrorSegment === 'throw') throw segErr;
      if (segErr) this.emit('warning', { code: segErr.code, message: segErr.detail, detail: segErr.body });
      this._audit('turn.converse', 'success', { action: 'sendText' });
      if (!segments.length) this._checkEmptyTurn();
      return { text: collectedText, threadId: this._threadId, messageId: this._lastMessageId, segments };
    } catch (e) {
      const err = remapConverseError(e instanceof KalturaError ? e : new KalturaError({ type: 'about:blank', title: 'converse failed', code: ac.signal.aborted ? 'aborted' : 'network_error', detail: String(e && e.message || e) }));
      this._audit('turn.converse', 'fail', { action: 'sendText', reason: err.code });
      // A disconnect() mid-turn already emitted 'ended'; don't double-report through 'error'.
      if (gen === this._sessionGen) this.emit('error', err);
      throw err;
    } finally {
      settle();
      this._clearBrainWatchdog();
      this._activeTurnAbort = null;
      this._turnEndedAt = this._now();
      this.emit('turnEnd', { speechId: null, turnId });
    }
  }

  /**
   * Soft-limit signal for a runaway tool-call spiral — the `KalturaAvatarSession`
   * peer of `_checkToolSpiral`, minus the hard-limit cold-reconnect escalation
   * (there is no socket here to rebuild). Counts every RAW `type:"tool"` segment
   * in the turn, dedup-independent — a spiral IS repeats of the same call, and
   * `_dispatchToolCall`'s own dedup already drops those before a handler runs, so
   * counting only new dispatches would never trip. Fires `toolSpiralDetected`
   * exactly once per turn once the count reaches `_toolSpiralLimit` — SIGNAL
   * ONLY, the app decides how to react (e.g. `respondToTool` an `ok:false` and
   * let the persona's own "never retry" rule take it from there).
   */
  _checkToolSpiral() {
    if (!this._toolSpiralLimit) return;
    this._turnToolSegCount++;
    if (!this._toolSpiralSignaled && this._turnToolSegCount >= this._toolSpiralLimit) {
      this._toolSpiralSignaled = true;
      this._audit('tool.spiral_detected', 'fail', { count: this._turnToolSegCount });
      this.emit('toolSpiralDetected', { count: this._turnToolSegCount, limit: this._toolSpiralLimit });
    }
  }

  /** POST /assistant/converse and return the raw NDJSON body stream (typed error on non-2xx). @param {object} body @param {AbortSignal} signal */
  async _converseFetch(body, signal) {
    const res = await this._fetch(`${this._genieUrl}/assistant/converse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `KS ${this._token}` },
      body: JSON.stringify(body),
      signal,
    });
    const requestId = res.headers?.get?.('x-request-id') || res.headers?.get?.('x-kaltura-request-id') || '';
    const headers = pickResponseHeaders(res.headers);
    this._notify({ method: 'POST', path: '/assistant/converse', status: res.status, ok: res.ok, attempt: 1, requestId, headers });
    if (!res.ok) {
      const t = await res.text();
      let parsed = t; try { parsed = JSON.parse(t); } catch { /* keep text */ }
      throw errorFromResponse({ status: res.status, path: '/assistant/converse', body: parsed, requestId, headers });
    }
    if (!res.body) throw new KalturaError({ type: 'about:blank', title: 'no stream body', code: 'server_error', detail: 'converse response had no readable body.' });
    return converseBodyOrThrow(res, { path: '/assistant/converse', requestId, headers });
  }

  /**
   * Register a handler for an AGENT-initiated client-side command — the exact
   * peer of `KalturaAvatarSession.onToolCall` (same dedup, same optional
   * dispatch-time `argsSchema` check, same `toolCallResult`/`toolCallInvalid`
   * re-emits; see that method's doc for the full contract). Returns unsubscribe.
   * @param {string} name
   * @param {(args:object, call:{name:string,args:object,raw:string})=>unknown} handler
   * @param {Record<string, import('../core/stream.js').ToolArgSchema>} [argsSchema]
   * @returns {() => void}
   */
  onToolCall(name, handler, argsSchema) {
    if (typeof name !== 'string' || !name.trim()) throw new KalturaError({ type: 'about:blank', title: 'bad onToolCall', code: 'bad_request', detail: 'onToolCall(name, handler) needs a non-empty tool name.' });
    if (typeof handler !== 'function') throw new KalturaError({ type: 'about:blank', title: 'bad onToolCall', code: 'bad_request', detail: 'onToolCall(name, handler) needs a handler function.' });
    const key = name.trim();
    const list = this._toolCallHandlers.get(key) || [];
    list.push(handler);
    this._toolCallHandlers.set(key, list);
    if (argsSchema && typeof argsSchema === 'object') this._toolCallSchemas.set(key, argsSchema);
    return () => { const l = this._toolCallHandlers.get(key); if (!l) return; const i = l.indexOf(handler); if (i >= 0) l.splice(i, 1); if (!l.length) { this._toolCallHandlers.delete(key); this._toolCallSchemas.delete(key); } };
  }

  /**
   * Register a handler for the OAuth2 consent-redirect event — the exact peer
   * of `KalturaAvatarSession.onOAuthRequired` (same dedup-by-authUrl, same
   * `oauthRequiredResult` re-emit; see that method's doc for the full
   * contract). Returns unsubscribe.
   * @param {(result:{authUrl:string,toolName:string|null,toolDisplayName:string|null})=>unknown} handler
   * @returns {() => void}
   */
  onOAuthRequired(handler) {
    if (typeof handler !== 'function') throw new KalturaError({ type: 'about:blank', title: 'bad onOAuthRequired', code: 'bad_request', detail: 'onOAuthRequired(handler) needs a handler function.' });
    this._oauthRequiredHandlers.push(handler);
    return () => { const i = this._oauthRequiredHandlers.indexOf(handler); if (i >= 0) this._oauthRequiredHandlers.splice(i, 1); };
  }

  /**
   * ACK a `wait_for_response:true` client tool call — the exact peer of
   * `KalturaAvatarSession.respondToTool` (same `/assistant/tool_response`
   * POST, same KS auth, same graceful `{ok:false, reason:'unknown_or_stale'}`
   * degradation, `{ok:false, reason:'http_error', status}` on an HTTP 4xx/5xx and
   * `{ok:false, reason:'timeout'}` after 15 s with no answer;
   * see that method's doc for the full contract). Because chat
   * segments are parsed mid-stream, calling this from an `onToolCall` handler
   * unblocks the brain within the SAME turn. After an HTTP error, retry only 422, 413 or 5xx: a 404 is final.
   * @param {string} id `call.toolMetadata.id` from the tool call being acknowledged.
   * @param {object|null} response JSON-serializable result (plain object), or `null` to skip.
   * @returns {Promise<{ok:boolean, reason?:string, status?:number}>}
   */
  async respondToTool(id, response) {
    this._requireConnected('respondToTool');
    if (typeof id !== 'string' || !id) throw new KalturaError({ type: 'about:blank', title: 'bad respondToTool', code: 'bad_request', detail: 'respondToTool(id, response) needs a non-empty id — pass call.toolMetadata.id from the tool call being acknowledged.' });
    if (response !== null && (typeof response !== 'object' || Array.isArray(response))) throw new KalturaError({ type: 'about:blank', title: 'bad respondToTool', code: 'bad_request', detail: 'respondToTool response must be a plain JSON object or null (not an array or scalar).' });
    const pending = this._pendingToolAcks.get(id);
    if (!pending || this._now() - pending.at > PENDING_TOOL_ACK_MAX_AGE_MS) {
      this._pendingToolAcks.delete(id);
      this._audit('tool.ack', 'fail', { reason: 'unknown_or_stale' });
      return { ok: false, reason: 'unknown_or_stale' };
    }
    assertNumberValues(response, pending.numberKeys);
    const gen = this._sessionGen;
    // The reply to this answer can land before the POST resolves, so its stall window starts now.
    const held = this._stallHold.delete(id);
    if (!this._stallHold.size && this._brainStallTimer) this._armBrainWatchdog();
    const stillWaiting = () => { if (held) this._stallHold.add(id); };
    let res;
    try {
      res = await fetchWithTimeout(this._fetch, `${this._genieUrl}/assistant/tool_response`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `KS ${this._token}` },
        body: JSON.stringify({ tool_name: pending.name, tool_id: id, tool_invocation_id: id, response: sanitizeJson(response) }),
      }, TOOL_RESPONSE_TIMEOUT_MS);
    } catch (err) {
      // A timed-out POST keeps the pending entry, so the app can retry with the same id.
      stillWaiting();
      if (/** @type {any} */ (err)?.code === 'timeout') { this._audit('tool.ack', 'fail', { reason: 'timeout' }); return { ok: false, reason: 'timeout' }; }
      throw err;
    }
    if (gen !== this._sessionGen) { this._pendingToolAcks.delete(id); this._audit('tool.ack', 'fail', { reason: 'session_rebuilt' }); return { ok: false, reason: 'session_rebuilt' }; }
    // A 404 is final (answered, timed out, or another user's token), so the call is no longer waiting.
    if (res && res.status === 404) { this._pendingToolAcks.delete(id); this._audit('tool.ack', 'fail', { reason: 'http_error', status: 404 }); return { ok: false, reason: 'http_error', status: 404 }; }
    // Any other rejected POST keeps the pending entry, so the app can retry with the same id.
    if (res && res.ok === false) { stillWaiting(); this._audit('tool.ack', 'fail', { reason: 'http_error', status: res.status }); return { ok: false, reason: 'http_error', status: res.status }; }
    this._pendingToolAcks.delete(id);
    this._audit('tool.ack', 'success', { action: pending.name });
    return { ok: true };
  }

  /**
   * Inject a structured context payload as the `page_context` request var —
   * the exact peer of `KalturaAvatarSession.setDynamicPrompt` (sugar over
   * {@link updateRequestVars}; pair with the `PAGE_CONTEXT_PROMPT` preset).
   * Takes effect on the NEXT sendText() turn (HTTP has no mid-turn push).
   * @param {object} data JSON-serializable context object.
   */
  setDynamicPrompt(data) {
    this._requireConnected('setDynamicPrompt');
    // Object-injection scrub, NOT prompt-injection defense — same caveat as the avatar peer.
    this._requestVars = { ...(this._requestVars || {}), page_context: JSON.stringify(sanitizeJson(data) ?? null) };
  }

  /**
   * MERGE new `{{var}}` request_vars into the session's canonical map — the
   * exact peer of `KalturaAvatarSession.updateRequestVars` (same validation,
   * same merge semantics; see that method's doc). The full merged map rides
   * every subsequent sendText() turn.
   * @param {Record<string, string|number|boolean|null>} vars
   */
  updateRequestVars(vars) {
    this._requireConnected('updateRequestVars');
    const checked = assertRequestVars(vars, 'updateRequestVars');
    this._requestVars = { ...(this._requestVars || {}), ...(checked || {}) };
  }

  /**
   * End the session. Idempotent: safe to call from any state, repeat calls
   * no-op. Aborts an in-flight turn, clears pending tool ACKs, and drops the
   * token. Terminal — construct a new KalturaChatSession to talk again.
   * @param {{final?:boolean, reason?:string}} [opts]  `final` (default true) signals genie
   *   that the conversation is truly over (`POST {genieUrl}/thread/session_completed`); pass
   *   `{final:false}` for an internal teardown that isn't a real end (e.g. a mode switch
   *   elsewhere preserving thread continuity). `reason` rides the `session.complete` audit event.
   */
  disconnect(opts = {}) {
    if (this.state === 'closed') return;
    this._sessionGen++;
    this._clearBrainWatchdog();
    this._activeTurnAbort?.abort();
    this._pendingToolAcks.clear();
    // Fire the completion signal before the token is dropped below — finalize() reads the
    // token synchronously before its first await, same posture as KalturaAvatarSession.disconnect.
    if (opts.final !== false) this._completer.finalize(opts.reason || 'disconnect').catch(() => {});
    this._completer.unwire();
    this._token = null;   // don't hold the secret past the session
    this._audit('session.disconnect', 'success', {});
    this._setState('closed');
    this.emit('ended', { reason: 'disconnected' });
  }

  /**
   * Send the "conversation is truly over" signal to genie without tearing anything down —
   * for apps with their own teardown flow (server-side, logout hooks, cross-device end-session
   * buttons a same-device `BroadcastChannel` can't see). Idempotent: a repeat call after a
   * successful send resolves `{ok:true, reason:'already_sent'}`. Failures resolve, they do not
   * throw: `{ok:false, reason}` with `reason` one of `disabled`, `no_thread`, `no_token`,
   * `http_error` (plus `status`), `network_error`. When another open tab of the same thread
   * remains, it resolves `{ok:true, reason:'suppressed', peers}` and sends nothing.
   * @returns {Promise<{ok:boolean, reason?:string, peers?:number, status?:number}>}
   * @throws {KalturaError} `invalid_state` after `disconnect()`.
   */
  async completeThread() {
    if (this.state === 'closed') throw new KalturaError({ type: 'about:blank', title: 'not connected', code: 'invalid_state', detail: 'completeThread() requires a session that has not already disconnected.' });
    return this._completer.finalize('manual');
  }

  /**
   * The conversation thread id (read-only). `undefined` until the server
   * assigns one on the first turn, unless seeded via `cfg.threadId`. Hand this
   * to another transport (e.g. a `KalturaAvatarSession`) to continue the same
   * conversation there.
   * @returns {string|undefined}
   */
  get threadId() { return this._threadId; }

  /** The partner id this session was constructed with/inferred (read-only). @returns {string} */
  get partnerId() { return this._partnerId; }

  // ─────────────────────────── internals ───────────────────────────

  /** Same per-turn dispatch semantics as KalturaAvatarSession._dispatchToolCall (semantic dedup, schema gate, fused-blob queue, pending-ACK tracking). @param {{name:string,args:object,raw:string,fusedArgs?:object[],toolMetadata?:{id:string,waitForResponse?:boolean}}} call @returns {boolean} */
  _dispatchToolCall(call) {
    if (!call || typeof call.name !== 'string') return false;
    const key = `${call.name}:${canonicalJson(call.args || {})}`;
    if (this._firedToolCalls.has(key)) return false;   // already handled this turn
    this._firedToolCalls.add(key);
    this._turnDispatchedToolNames.add(call.name);
    if (Array.isArray(call.fusedArgs) && call.fusedArgs.length) this._pendingFusedBlobs.push(...call.fusedArgs);
    const waits = !!(call.toolMetadata?.waitForResponse && call.toolMetadata.id);
    if (waits) {
      this._sweepStalePendingToolAcks();
      this._pendingToolAcks.set(call.toolMetadata.id, { name: call.name, at: this._now(), numberKeys: formNumberKeys(call) });
    }
    const schema = this._toolCallSchemas.get(call.name);
    if (schema) {
      const check = validateToolArgs(call.args, schema);
      if (!check.ok) {
        this._audit('tool.invoke', 'fail', { action: call.name, client: true, reason: 'invalid_args' });
        this.emit('toolCallInvalid', { call, errors: check.errors });
        return true;
      }
    }
    // Repeat guard (see repeat-guard.js). Like an invalid call, a stopped one runs no handler and can still be answered.
    const count = this._toolRepeatLimit ? this._repeatGuard.run(key) : 0;
    if (count > this._toolRepeatLimit) {
      this._audit('tool.invoke', 'fail', { action: call.name, client: true, reason: 'repeat_limit' });
      this._log('warn', `tool call "${call.name}" was not run: it already ran ${this._toolRepeatLimit} times since the last user input the SDK saw (toolRepeatLimit). A handler that answers the call with sendText() causes this. For user input the SDK cannot see, send it with { fromUser: true }`);
      this.emit('toolCallStopped', { call, count, limit: this._toolRepeatLimit });
      return true;
    }
    if (waits) this._stallHold.add(call.toolMetadata.id);   // a handler has it: silence now means the app has not answered yet
    this._audit('tool.invoke', 'success', { action: call.name, client: true });
    this.emit('toolCall', call);
    const handlers = this._toolCallHandlers.get(call.name);
    if (handlers) for (const h of handlers.slice()) {
      let result;
      try { result = h(call.args, call); }
      catch (e) { this._log('error', `onToolCall("${call.name}") handler threw`, e); this.emit('toolCallResult', { call, ok: false, error: e }); continue; }
      if (result && typeof (/** @type {any} */ (result)).then === 'function') {
        /** @type {Promise<unknown>} */ (result).then(
          (value) => { if (value !== undefined) this.emit('toolCallResult', { call, ok: true, value }); },
          (error) => { this._log('error', `onToolCall("${call.name}") handler rejected`, error); this.emit('toolCallResult', { call, ok: false, error }); },
        );
      } else if (result !== undefined) {
        this.emit('toolCallResult', { call, ok: true, value: result });
      }
    }
    return true;
  }

  /** Same dedup-by-authUrl dispatch as KalturaAvatarSession._dispatchOAuthRequired. @param {{authUrl:string,toolName:string|null,toolDisplayName:string|null}} result */
  _dispatchOAuthRequired(result) {
    if (!result || typeof result.authUrl !== 'string') return;
    if (this._firedOAuthRequired.has(result.authUrl)) return;
    this._firedOAuthRequired.add(result.authUrl);
    this._audit('tool.invoke', 'success', { action: result.toolName || 'oauth', client: true, reason: 'oauth_required' });
    this.emit('oauthRequired', result);
    for (const h of this._oauthRequiredHandlers.slice()) {
      let value;
      try { value = h(result); }
      catch (e) { this._log('error', 'onOAuthRequired handler threw', e); this.emit('oauthRequiredResult', { result, ok: false, error: e }); continue; }
      if (value && typeof (/** @type {any} */ (value)).then === 'function') {
        /** @type {Promise<unknown>} */ (value).then(
          (v) => { if (v !== undefined) this.emit('oauthRequiredResult', { result, ok: true, value: v }); },
          (error) => { this._log('error', 'onOAuthRequired handler rejected', error); this.emit('oauthRequiredResult', { result, ok: false, error }); },
        );
      } else if (value !== undefined) {
        this.emit('oauthRequiredResult', { result, ok: true, value });
      }
    }
  }

  /** Fused-segment blob recovery — same order-based attribution as the avatar peer. @param {string|null} name */
  _recoverFusedToolResponse(name) {
    if (!name || !this._pendingFusedBlobs.length || this._turnDispatchedToolNames.has(name)) return;
    const args = this._pendingFusedBlobs.shift();
    this._dispatchToolCall({ name, args, raw: `${name} ${canonicalJson(args)}` });
  }

  /** Age-sweep the pending-ACK map so it self-bounds (same rule as the avatar peer). */
  _sweepStalePendingToolAcks() {
    const now = this._now();
    for (const [id, pending] of this._pendingToolAcks) {
      if (now - pending.at > PENDING_TOOL_ACK_MAX_AGE_MS) this._pendingToolAcks.delete(id);
    }
  }

  /** @param {string} where */
  _requireConnected(where) {
    if (this.state !== 'connected') throw new KalturaError({ type: 'about:blank', title: 'not connected', code: 'invalid_state', detail: `${where}() requires a connected session (state="${this.state}").` });
  }

  /** @param {string} key @param {string} msg */
  _warnOnce(key, msg) { if (!this._warned.has(key)) { this._warned.add(key); this._log('warn', '[security] ' + msg); } }

  /**
   * Diagnose the silent-empty-turn failure mode, the peer of
   * `KalturaAvatarSession._checkEmptyTurn`:
   * with the intellect's `allow_client_variables` gate OFF, a converse turn
   * that sends request variables can resolve with zero segments and NO error.
   * Emits a typed `warning`
   * (`code: 'empty_turn_with_request_vars'`, var KEYS only — never values)
   * at most once per session. A single empty turn can be benign, so this is
   * a diagnostic, never an error.
   */
  _checkEmptyTurn() {
    const keys = Object.keys(this._requestVars || {});
    if (!keys.length || this._warned.has('empty-turn-request-vars')) return;
    this._warned.add('empty-turn-request-vars');
    this._log('warn', `turn ended with no output while request variables were sent (keys: ${keys.join(', ')}). If this repeats, the intellect's allow_client_variables gate is likely OFF (this failure is silent; no error is returned). Turn it on with intellects.setClientVariablesEnabled(id, true, adminKs).`);
    this.emit('warning', {
      code: 'empty_turn_with_request_vars',
      message: 'Turn produced no output while request variables were sent — likely allow_client_variables is off on the intellect (a silent failure; the server returns no error).',
      requestVarKeys: keys,
    });
  }

  /** @param {'idle'|'connected'|'closed'} s */
  _setState(s) { this.state = s; this.emit('stateChange', { state: s }); }

  // ─────────────────────────── brain-liveness watchdog ───────────────────────────
  // The exact peer of KalturaAvatarSession's `_armBrainWatchdog`/`_clearBrainWatchdog`
  // (same event shape, same "warn forever, never cancel" behavior — a long tool-call
  // turn or a slow backend call can legitimately outlast several fire cycles).

  /** Arm the watchdog at turn start; fires `brainStalled` repeatedly (every `_brainStallMs`) until cleared by perceivable output. */
  _armBrainWatchdog() {
    if (!this._brainStallMs) return;
    this._clearBrainWatchdog();
    this._stallHold.clear();   // a new window: an earlier unanswered call no longer explains silence
    const fire = () => {
      if (this.state !== 'connected') return;
      if (!waitsForApp(this._stallHold, this._pendingToolAcks, this._now(), PENDING_TOOL_ACK_MAX_AGE_MS)) {
        this._brainStallFireCount++;
        this.emit('brainStalled', { afterMs: this._brainStallMs, count: this._brainStallFireCount });
      }
      this._brainStallTimer = setTimeout(fire, this._brainStallMs);
    };
    this._brainStallTimer = setTimeout(fire, this._brainStallMs);
  }
  /** Stop the watchdog (real output arrived, or the turn/session ended). */
  _clearBrainWatchdog() { if (this._brainStallTimer) { clearTimeout(this._brainStallTimer); this._brainStallTimer = null; } this._brainStallFireCount = 0; }
}
