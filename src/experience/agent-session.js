/**
 * KalturaAgentSession — one conversation, switchable transports.
 *
 * A thin facade that runs a single agent conversation over either transport —
 * `KalturaAvatarSession` (live video + voice) or `KalturaChatSession`
 * (text-only HTTPS) — and can switch between them MID-CONVERSATION without
 * losing the thread: `switchMode()` tears down the current transport,
 * constructs the other one seeded with the same `threadId` and the same
 * canonical `request_vars` map, and reconnects. The brain sees one continuous
 * conversation (thread continuity holds in both directions).
 *
 * What the facade owns:
 *   - one state machine: `idle → connecting → connected ⇄ switching → closed | failed`
 *     (transport-level `stateChange` events are NOT forwarded raw — subscribe
 *     to the facade's own `stateChange {state, reason?}`).
 *   - the canonical `request_vars` map — `updateRequestVars` / `setDynamicPrompt`
 *     merge here first, then delegate, so a mid-conversation switch always
 *     rebuilds the next transport with the full current context.
 *   - the `onToolCall`/`onOAuthRequired` handler registries — handlers
 *     registered once on the facade are re-registered on every transport it
 *     attaches.
 *   - forwarding of the events an app needs to render the conversation:
 *       - on both transports: `transcript`, `turnStart`, `turnEnd`, `toolCall`,
 *         `toolCallResult`, `toolCallInvalid`, `toolCallStopped`, `oauthRequired`,
 *         `oauthRequiredResult`, `error`, `warning`,
 *         `responsePending`, `responseSettled`, `agentActionDenied`, `ended`;
 *       - avatar mode only: `turnFailed`, `speechChunk`, `avatarStartTalking`,
 *         `avatarStopTalking`, `interrupted`, `screenShareChanged`,
 *         `mediaReady`, `connectTimings`, `mediaRecovering`, `mediaRecovered`.
 *     Same payload shapes as the transport. Listeners registered on the facade
 *     survive every `switchMode()`.
 *
 * Events that pair with a transport-only method stay on the transport:
 * `disclosure` (`acknowledgeDisclosure()`), `micStarted` (`startMic()`,
 * `micStream`), `brainStalled`, `toolSpiralDetected`, `sessionCompleted`, and
 * the rest of the mic/video/reconnect surface. Read them off
 * the `transport` getter and rewire on each `transportChanged {mode, transport}`
 * event.
 *
 * Switching is tear-down-and-reconstruct by design: no live mutation of
 * a running transport, so each transport keeps its own verified lifecycle.
 * A `sendText()` that arrives while a switch is in flight is buffered (up to
 * {@link SWITCH_SEND_BUFFER_MAX}) and dispatched on the new transport; if the
 * switch fails, buffered sends reject with the switch error.
 */
import { Emitter } from './emitter.js';
import { KalturaAvatarSession } from './session.js';
import { KalturaChatSession } from './chat-session.js';
import { unsupported } from './screen-share.js';
import { KalturaError } from '../core/errors.js';
import { assertRequestVars } from '../management/conversations.js';
import { sanitizeJson } from '../core/safety.js';

/**
 * Events forwarded 1:1 from whichever transport is attached (`ended` is handled
 * separately so the facade can add its own reason). The last two rows only fire in
 * avatar mode; a chat transport never emits those names.
 */
const FORWARDED_EVENTS = [
  'transcript', 'turnStart', 'turnEnd', 'turnFailed',
  'toolCall', 'toolCallResult', 'toolCallInvalid', 'toolCallStopped',
  'oauthRequired', 'oauthRequiredResult',
  'error', 'warning', 'responsePending', 'responseSettled',
  'agentActionDenied',
  'speechChunk', 'avatarStartTalking', 'avatarStopTalking', 'interrupted', 'screenShareChanged',
  'mediaReady', 'connectTimings', 'mediaRecovering', 'mediaRecovered',
];

/** Max sendText() calls buffered while a switchMode() is in flight. */
const SWITCH_SEND_BUFFER_MAX = 8;

/**
 * The rejection a `connect()`/`switchMode()` promise gets when `disconnect()` lands while it is
 * in flight. `disconnect()` already tore the transport down and emitted the single `ended`, so
 * the in-flight call only has to tell its caller — it must not move the facade to `failed`.
 * @param {'connect'|'switchMode'} where
 */
const closedMidFlight = (where) => new KalturaError({
  type: 'about:blank', title: 'disconnected', code: 'invalid_state',
  detail: `disconnect() was called while ${where}() was in flight — the session is closed.`,
});

export class KalturaAgentSession extends Emitter {
  /**
   * @param {object} cfg
   * @param {'avatar'|'chat'} [cfg.mode] Starting transport (default `'avatar'`).
   * @param {string|{ks:string}} cfg.token CONVERSATION KS — shared by both transports.
   * @param {Record<string, string|number|boolean|null>} [cfg.requestVars] Initial `{{var}}` request_vars map (canonical copy lives on the facade).
   * @param {string} [cfg.threadId] Seed thread id to continue an existing conversation.
   * @param {(level:string, msg:string, ...rest:any[])=>void} [cfg.logger]
   * @param {(e:object)=>void} [cfg.onAuditEvent] Structured audit hook, passed to every transport.
   * @param {string} [cfg.subjectId] Opaque subject id for audit events.
   * @param {string|number} [cfg.partnerId] Audit partner-id override.
   * @param {boolean} [cfg.allowInsecureTransport] Localhost/dev only.
   * @param {import('../core/endpoints.js').KalturaRegion} [cfg.region] Region your partner lives in, passed to both transports (picks their default `genieUrl`).
   * @param {object} [cfg.avatar] KalturaAvatarSession-specific cfg (`videoEl`, `conversationManagerUrl`, `srsBaseUrl`, `turnServerUrl`, `socketFactory`, mic options, `capabilities`, …) — required before the first avatar connect/switch.
   * @param {object} [cfg.chat] KalturaChatSession-specific cfg (`genieUrl`, `fetch`, `capabilities`, ...).
   * @param {string|{text:string, echo?:boolean}} [cfg.kickoff] A first turn the SDK sends for you, exactly once per
   *   conversation, on the FIRST transport only (`connect()`); a `switchMode()` transport never re-sends it.
   *   Set it here, not inside `cfg.avatar`/`cfg.chat`. Same shape and events as the transports' own `kickoff`.
   * @param {{avatar?:(cfg:object)=>object, chat?:(cfg:object)=>object}} [cfg.transportFactories] Test/advanced hook: override how a transport is constructed (receives the merged per-transport cfg, must return a transport-shaped object).
   */
  constructor(cfg) {
    super();
    if (!cfg || !cfg.token) throw new KalturaError({ type: 'about:blank', title: 'token required', code: 'bad_request', detail: 'new KalturaAgentSession({ token }) needs a conversation KS.' });
    const mode = cfg.mode || 'avatar';
    if (mode !== 'avatar' && mode !== 'chat') throw new KalturaError({ type: 'about:blank', title: 'bad mode', code: 'bad_request', detail: `cfg.mode must be "avatar" or "chat" (got "${mode}").` });
    // Same secret posture as the transports: the token never sits on an
    // enumerable property — not directly, and not via the retained cfg.
    const { token, ...rest } = cfg;
    this._cfg = rest;
    Object.defineProperty(this, '_token', { value: token, writable: true, enumerable: false, configurable: true });
    this._mode = mode;
    // Canonical request_vars for the whole conversation — every transport this
    // facade constructs (including after a switch) is seeded from this map.
    this._requestVars = assertRequestVars(cfg.requestVars, 'KalturaAgentSession requestVars');
    this._threadId = cfg.threadId;
    /** @type {Map<string, Array<{handler: Function, schema?: object, rebind?: (t: object|null) => void}>>} */
    this._toolRegistry = new Map();
    // onOAuthRequired handlers — same re-register-on-every-transport pattern as
    // _toolRegistry, minus the name key (there's exactly one OAuth event shape).
    /** @type {Array<{handler: Function, rebind?: (t: object|null) => void}>} */
    this._oauthRegistry = [];
    this._transport = null;
    this._detachFns = [];
    this._switchBuffer = [];
    this._switching = null;
    // Top-level `kickoff` rides only the first transport (see _buildTransport); cleared once
    // connect() has handed it over, so a later switchMode() transport never re-sends it.
    this._kickoffPending = cfg.kickoff !== undefined;
    /** @type {'idle'|'connecting'|'connected'|'switching'|'closed'|'failed'} */
    this.state = 'idle';
  }

  /**
   * Connect the starting transport. Resolves when the transport is live.
   * On failure the facade lands in `failed` (`stateChange` reason
   * `transport_failed`) and the transport's typed error is re-thrown —
   * construct a new KalturaAgentSession to retry. A denied or missing mic
   * is not a failure: the avatar transport connects mic-less and emits a
   * `warning` (`mic_permission_denied` / `mic_not_found` / `mic_in_use` /
   * `mic_attach_failed`).
   * @returns {Promise<void>}
   */
  async connect() {
    if (this.state !== 'idle') throw new KalturaError({ type: 'about:blank', title: 'already started', code: 'invalid_state', detail: `connect() is only valid once, from state "idle" (state="${this.state}") — construct a new KalturaAgentSession to reconnect.` });
    this._setState('connecting');
    try {
      const t = this._buildTransport(this._mode);
      this._kickoffPending = false;   // handed to the first transport (or rejected by its constructor)
      this._attach(t);
      await t.connect();
      if (this._isClosed()) throw closedMidFlight('connect');
      this._setState('connected');
    } catch (e) {
      this._kickoffPending = false;
      // disconnect() landed while the transport was connecting: it already tore the transport
      // down and emitted `ended`. The facade stays `closed`; only the caller's promise rejects.
      if (this._isClosed()) throw closedMidFlight('connect');
      this._teardownTransport({ final: false });
      this._setState('failed', 'transport_failed');
      throw e;
    }
  }

  /**
   * Switch the live conversation to the other transport, keeping the thread.
   *
   * Same-target calls are idempotent no-ops. Requires a connected session;
   * a call while another switch is in flight throws typed `invalid_state`.
   * Sequence: capture the current `threadId` → tear down the old transport →
   * construct the target transport seeded with that thread and the canonical
   * request_vars → attach it (emits `transportChanged`) → connect it → emit
   * `modeChanged {mode, threadContinuity}`. `threadContinuity` is `false` only
   * when no turn had happened yet (no thread existed to carry over).
   *
   * On failure the facade lands in `failed` (no automatic rollback — the old
   * transport is already gone) and the error is re-thrown. A `disconnect()`
   * while the switch is in flight wins instead: the facade lands in `closed`
   * with its single `ended {reason:'disconnected'}`, and the switch promise
   * rejects with typed `invalid_state`.
   * @param {'avatar'|'chat'} target
   * @returns {Promise<void>}
   */
  async switchMode(target) {
    if (target !== 'avatar' && target !== 'chat') throw new KalturaError({ type: 'about:blank', title: 'bad mode', code: 'bad_request', detail: `switchMode(target) must be "avatar" or "chat" (got "${target}").` });
    if (this.state === 'switching') throw new KalturaError({ type: 'about:blank', title: 'switch in flight', code: 'invalid_state', detail: 'switchMode() called while another switch is in flight — await the first switch.' });
    this._requireConnected('switchMode');
    if (target === this._mode) return;   // idempotent no-op
    const run = (async () => {
      this._setState('switching', 'user_requested');
      this._threadId = this._transport.threadId ?? this._threadId;
      const hadThread = this._threadId !== undefined && this._threadId !== null;
      this._teardownTransport({ final: false });
      const t = this._buildTransport(target);
      this._mode = target;   // before _attach so transportChanged carries the new mode
      this._attach(t);
      await t.connect();
      // disconnect() landed while the new transport was connecting (its connect() may still
      // have resolved a beat later). The facade is `closed`; never flip it back to `connected`.
      if (this._isClosed()) throw closedMidFlight('switchMode');
      this._setState('connected');
      this.emit('modeChanged', { mode: target, threadContinuity: hadThread });
    })();
    this._switching = run;
    try {
      await run;
      const buffered = this._switchBuffer.splice(0);
      for (const b of buffered) b.resolve(this._deliver(b.text, b.opts));
    } catch (e) {
      // disconnect() already tore the transport down, rejected the buffered sends and emitted
      // `ended`. Leave `closed` alone — a `failed` here would be a second terminal state.
      if (this._isClosed()) throw closedMidFlight('switchMode');
      this._teardownTransport({ final: false });
      this._setState('failed', 'transport_failed');
      const buffered = this._switchBuffer.splice(0);
      for (const b of buffered) b.reject(e);
      throw e;
    } finally {
      this._switching = null;
    }
  }

  /**
   * Send one user text turn on the current transport. In chat mode this
   * resolves with the collected turn (see `KalturaChatSession.sendText`); in
   * avatar mode it resolves `true` once the text reached the server, or `false`
   * if the session ended while the text was held (see
   * {@link KalturaAvatarSession#speak}). The reply arrives via `transcript`
   * events, as always. While a switch is in flight the send
   * is buffered and dispatched on the new transport (rejects if the switch
   * fails, or if more than {@link SWITCH_SEND_BUFFER_MAX} sends pile up).
   * @param {string} text
   * @param {{signal?: AbortSignal, fromUser?: boolean}} [opts] `signal`: chat mode only, aborts the in-flight turn.
   *   `fromUser`: both modes, see {@link KalturaAvatarSession#speak}.
   * @returns {Promise<object|boolean>}
   */
  async sendText(text, opts = {}) {
    if (this.state === 'switching') {
      if (this._switchBuffer.length >= SWITCH_SEND_BUFFER_MAX) throw new KalturaError({ type: 'about:blank', title: 'switch buffer full', code: 'invalid_state', detail: `more than ${SWITCH_SEND_BUFFER_MAX} sendText() calls buffered during a mode switch — await switchMode() before sending more.` });
      return new Promise((resolve, reject) => this._switchBuffer.push({ text, opts, resolve, reject }));
    }
    this._requireConnected('sendText');
    return this._deliver(text, opts);
  }

  /** @param {string} text @param {object} opts */
  _deliver(text, opts) {
    return this._mode === 'chat' ? this._transport.sendText(text, opts) : this._transport.speak(text, { fromUser: opts?.fromUser });
  }

  /**
   * Register a client-command handler for the whole conversation — the facade
   * re-registers it on every transport it attaches (including after a
   * switch), so tool handling survives mode changes. Same contract as
   * `KalturaAvatarSession.onToolCall`. Returns unsubscribe.
   * @param {string} name
   * @param {(args:object, call:object)=>unknown} handler
   * @param {object} [argsSchema]
   * @returns {() => void}
   */
  onToolCall(name, handler, argsSchema) {
    if (typeof name !== 'string' || !name.trim()) throw new KalturaError({ type: 'about:blank', title: 'bad onToolCall', code: 'bad_request', detail: 'onToolCall(name, handler) needs a non-empty tool name.' });
    if (typeof handler !== 'function') throw new KalturaError({ type: 'about:blank', title: 'bad onToolCall', code: 'bad_request', detail: 'onToolCall(name, handler) needs a handler function.' });
    const key = name.trim();
    const entry = { handler, schema: argsSchema };
    const list = this._toolRegistry.get(key) || [];
    list.push(entry);
    this._toolRegistry.set(key, list);
    let liveUnsub = this._transport ? this._transport.onToolCall(key, handler, argsSchema) : null;
    entry.rebind = (t) => { liveUnsub = t ? t.onToolCall(key, handler, argsSchema) : null; };
    return () => {
      const l = this._toolRegistry.get(key);
      if (l) { const i = l.indexOf(entry); if (i >= 0) l.splice(i, 1); if (!l.length) this._toolRegistry.delete(key); }
      if (liveUnsub) { liveUnsub(); liveUnsub = null; }
      entry.rebind = () => {};
    };
  }

  /**
   * Register an OAuth2 consent-redirect handler for the whole conversation —
   * the facade re-registers it on every transport it attaches (including
   * after a switch), same as `onToolCall`. Same contract as
   * `KalturaAvatarSession.onOAuthRequired`. Returns unsubscribe.
   * @param {(result:{authUrl:string,toolName:string|null,toolDisplayName:string|null})=>unknown} handler
   * @returns {() => void}
   */
  onOAuthRequired(handler) {
    if (typeof handler !== 'function') throw new KalturaError({ type: 'about:blank', title: 'bad onOAuthRequired', code: 'bad_request', detail: 'onOAuthRequired(handler) needs a handler function.' });
    const entry = { handler };
    this._oauthRegistry.push(entry);
    let liveUnsub = this._transport ? this._transport.onOAuthRequired(handler) : null;
    entry.rebind = (t) => { liveUnsub = t ? t.onOAuthRequired(handler) : null; };
    return () => {
      const i = this._oauthRegistry.indexOf(entry);
      if (i >= 0) this._oauthRegistry.splice(i, 1);
      if (liveUnsub) { liveUnsub(); liveUnsub = null; }
      entry.rebind = () => {};
    };
  }

  /**
   * ACK a `wait_for_response:true` tool call on the current transport (same
   * contract on both — one wire ACK, two transports).
   * @param {string} id @param {object|null} response `null` skips.
   * @returns {Promise<{ok:boolean, reason?:string, status?:number}>}
   */
  async respondToTool(id, response) {
    this._requireConnected('respondToTool');
    return this._transport.respondToTool(id, response);
  }

  /**
   * Inject a context payload as the `page_context` request var (sugar over
   * {@link updateRequestVars}). Merged into the facade's canonical map first,
   * so it survives a transport switch, then delegated to the live transport.
   * @param {object} data JSON-serializable context object.
   */
  setDynamicPrompt(data) {
    this._requireConnected('setDynamicPrompt');
    this._requestVars = { ...(this._requestVars || {}), page_context: JSON.stringify(sanitizeJson(data) ?? null) };
    this._transport.setDynamicPrompt(data);
  }

  /**
   * MERGE new `{{var}}` request_vars into the conversation's canonical map,
   * then delegate to the live transport. The merged map seeds every transport
   * this facade constructs from now on.
   * @param {Record<string, string|number|boolean|null>} vars
   */
  updateRequestVars(vars) {
    this._requireConnected('updateRequestVars');
    const checked = assertRequestVars(vars, 'updateRequestVars');
    this._requestVars = { ...(this._requestVars || {}), ...(checked || {}) };
    this._transport.updateRequestVars(vars);
  }

  /**
   * Share the user's screen with the agent. Avatar mode only: in chat mode it throws
   * `screen_share_unsupported`. Delegates to `KalturaAvatarSession#startScreenShare`, so the
   * options, the other error codes and the `screenShareChanged {active}` event are the same.
   * A `switchMode()` ends a running share and emits `screenShareChanged {active:false}`.
   * @param {{stream?:MediaStream, intervalMs?:number, maxWidth?:number, quality?:number}} [opts]
   * @returns {Promise<void>}
   */
  async startScreenShare(opts = {}) {
    this._requireConnected('startScreenShare');
    const t = this._transport;
    if (typeof t.startScreenShare !== 'function') throw unsupported('Screen share needs avatar mode. Call switchMode("avatar") first.');
    return t.startScreenShare(opts);
  }

  /** Stop a share started by {@link startScreenShare}. Does nothing when none is running, including in chat mode. */
  stopScreenShare() { this._transport?.stopScreenShare?.(); }

  /** True while a screen share started by {@link startScreenShare} is running. @returns {boolean} */
  get screenSharing() { return !!this._transport?.screenSharing; }

  /**
   * End the conversation. Idempotent; safe from any state. Tears down the
   * live transport (if any), drops the token, and emits a single
   * `ended {reason:'disconnected'}`. Terminal — construct a new
   * KalturaAgentSession to talk again.
   * @param {{final?:boolean, reason?:string}} [opts]  Passed straight through
   *   to the live transport's `disconnect(opts)` — see `KalturaAvatarSession.disconnect`.
   */
  disconnect(opts = {}) {
    if (this.state === 'closed') return;
    this._teardownTransport(opts);
    this._token = null;
    const buffered = this._switchBuffer.splice(0);
    const err = new KalturaError({ type: 'about:blank', title: 'disconnected', code: 'invalid_state', detail: 'session was disconnected while a sendText() was buffered.' });
    for (const b of buffered) b.reject(err);
    this._setState('closed');
    this.emit('ended', { reason: 'disconnected' });
  }

  /** Current transport mode (read-only). @returns {'avatar'|'chat'} */
  get mode() { return this._mode; }

  /**
   * The conversation thread id (read-only) — live transport's if attached,
   * else the last captured value. `undefined` before the first turn.
   * @returns {string|undefined}
   */
  get threadId() { return this._transport ? (this._transport.threadId ?? this._threadId) : this._threadId; }

  /**
   * Phase times of the current or last `connect()` of the live transport, in ms
   * (read-only). `undefined` in chat mode and before the first connect. See
   * `KalturaAvatarSession#timings`.
   * @returns {object|undefined}
   */
  get timings() { return this._transport?.timings; }

  /**
   * The live transport instance (read-only) — `KalturaAvatarSession` or
   * `KalturaChatSession`, `null` when none is attached. Use it for
   * mode-specific APIs (mic, `interrupt()`, disclosure, `videoEl`, …) and
   * rewire such listeners on each `transportChanged` event.
   * @returns {object|null}
   */
  get transport() { return this._transport; }

  // ─────────────────────────── internals ───────────────────────────

  /** @param {'avatar'|'chat'} mode */
  _buildTransport(mode) {
    const shared = {
      token: this._token,
      requestVars: this._requestVars,
      threadId: this._threadId,
      logger: this._cfg.logger,
      onAuditEvent: this._cfg.onAuditEvent,
      subjectId: this._cfg.subjectId,
      partnerId: this._cfg.partnerId,
      allowInsecureTransport: this._cfg.allowInsecureTransport,
      region: this._cfg.region,
    };
    if (this._kickoffPending) shared.kickoff = this._cfg.kickoff;
    const factory = this._cfg.transportFactories?.[mode];
    if (mode === 'avatar') {
      const merged = { ...shared, ...(this._cfg.avatar || {}) };
      return factory ? factory(merged) : new KalturaAvatarSession(merged);
    }
    const merged = { ...shared, ...(this._cfg.chat || {}) };
    return factory ? factory(merged) : new KalturaChatSession(merged);
  }

  /** Wire the forwarding bridge + tool registry onto a fresh transport. @param {object} t */
  _attach(t) {
    this._transport = t;
    for (const ev of FORWARDED_EVENTS) {
      const fwd = (payload) => this.emit(ev, payload);
      t.on(ev, fwd);
      this._detachFns.push(() => t.off(ev, fwd));
    }
    // Transport death (socket drop, server end) while we think we're live is a
    // facade-level failure; a teardown WE initiated never reaches this handler
    // (the bridge is detached first).
    const onEnded = (payload) => {
      if (this.state === 'connected') this._setState('failed', 'transport_failed');
      this.emit('ended', payload || {});
    };
    t.on('ended', onEnded);
    this._detachFns.push(() => t.off('ended', onEnded));
    for (const list of this._toolRegistry.values()) for (const entry of list) entry.rebind(t);
    for (const entry of this._oauthRegistry) entry.rebind(t);
    this.emit('transportChanged', { mode: this._mode, transport: t });
  }

  /** Detach the bridge, unbind tool handlers, disconnect and drop the transport. @param {{final?:boolean, reason?:string}} [opts] */
  _teardownTransport(opts) {
    for (const fn of this._detachFns.splice(0)) { try { fn(); } catch { /* listener already gone */ } }
    for (const list of this._toolRegistry.values()) for (const entry of list) entry.rebind(null);
    for (const entry of this._oauthRegistry) entry.rebind(null);
    const t = this._transport;
    const wasSharing = !!t?.screenSharing;
    this._transport = null;
    if (t) { try { t.disconnect(opts); } catch (e) { this._cfg.logger?.('warn', 'transport disconnect threw', e); } }
    if (wasSharing) this.emit('screenShareChanged', { active: false });   // the bridge is already detached
  }

  /** @param {string} where */
  _requireConnected(where) {
    if (this.state !== 'connected') throw new KalturaError({ type: 'about:blank', title: 'not connected', code: 'invalid_state', detail: `${where}() requires a connected session (state="${this.state}").` });
  }

  /** @param {'idle'|'connecting'|'connected'|'switching'|'closed'|'failed'} s @param {string} [reason] */
  _setState(s, reason) { this.state = s; this.emit('stateChange', reason ? { state: s, reason } : { state: s }); }
  /** Read after an `await`: `disconnect()` may have closed the session while a transport was connecting. */
  _isClosed() { return this.state === 'closed'; }
}
