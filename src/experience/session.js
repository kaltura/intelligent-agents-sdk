/**
 * KalturaAvatarSession — the live interactive avatar runtime as one class.
 *
 * Wraps the session server's Socket.IO control plane + the two WebRTC peer
 * connections (ASR mic uplink, STV WHEP video downlink) behind a typed event
 * surface and a small method set. Implements the documented connect machine
 * (WIRE-PROTOCOL §3, steps 0–11), the `speechId` barge-in guard (§4f), the
 * caption-follows-audio rule (§4d), capacity polling (§4b), and the
 * greeting-clip fix (approve only after STV video is playable, §3 step 10–11).
 *
 * ZERO runtime deps. Everything platform-specific is INJECTED:
 *   - socketFactory(url, opts) → a socket.io-compatible client ({on,emit,disconnect,id})
 *   - rtcConstructor (default globalThis.RTCPeerConnection)
 *   - fetch (default globalThis.fetch) — for the WHEP POST
 *   - getUserMedia (default navigator.mediaDevices.getUserMedia) — for the mic
 *   - videoEl — an HTMLVideoElement (or playable-shim in tests) for the downlink
 * So the whole machine is unit-testable in plain Node with fakes — no browser.
 *
 * `videoEl` is optional: omit it for a headless/custom-render integration and
 * listen for the 'track' event ({track, streams}) instead — fired the moment
 * the STV peer's ontrack fires, whether or not videoEl is configured. Same
 * event, same shape, as KalturaScriptedVideoSession's own 'track' event.
 *
 * When videoEl IS configured, 'videoMetadata' ({videoWidth, videoHeight})
 * fires once per connect, as soon as the decoder resolves the stream's
 * native dimensions — the backend's actual output resolution isn't a
 * published/fixed contract (see README.md#avatar-audio-and-video-rendering), so this event is the only reliable source of truth for it.
 *
 * 'streamReady' fires much earlier, at the initial signaling handshake
 * (§3 step 1) — before any video track exists. It means "we reached the
 * signaling server", not "video is visible"; don't use it to hide a loading
 * UI. Use 'mediaReady' (below) or 'videoMetadata' instead.
 *
 * 'mediaReady' fires exactly once per connect, unconditionally, and does
 * NOT require `videoEl`. Its shapes: `{mode:'video', videoWidth, videoHeight}`
 * when the first video frame is painted (`0` for both without a `videoEl`),
 * `{mode:'video', videoWidth:0, videoHeight:0, degraded:true}` when no frame
 * arrived within `timeouts.firstFrame` (with warning 'media_no_video'), or
 * `{mode:'audio'}` when the session falls back to audio-only (no STV
 * capacity). This is the event to gate a loading UI on.
 *
 * Does NOT police `token`'s entitlement scope — a real KS's privileges are
 * AES-encrypted with the partner secret and unreadable client-side (see
 * ks-inspect.js), so any such check is inert for production tokens. Which KS
 * kind a browser session should carry is an app-level decision made when you
 * mint the token server-side (see SECURITY.md's KS guidance for agents).
 */
import { Emitter } from './emitter.js';
import { TranscriptTracker } from './transcript.js';
import {
  normalizeServerTurn, iceServersFor, turnUrlKeys, withoutTurnQuery, iceConfig, createPeerConnection, buildJoin, buildStvNewSession, whepUrl, whepUrlHasPrivateIp, whepResourceUrl,
  buildTextEntered, isAudioMode, CAPACITY_BACKOFF, DEFAULT_CM_URL, classifyAgentAction,
} from './wire.js';
import { inspectKs } from '../management/ks-inspect.js';
import { assertRequestVars } from '../management/conversations.js';
import { TurnMonitor } from './turn-monitor.js';
import { TurnBoundary } from './turn-boundary.js';
import { RepeatGuard, inUserGesture } from './repeat-guard.js';
import { isOpeningSpeechId, isServerLine, isUninterruptibleSpeechId } from './speech-id.js';
import { DiagnosticsLog } from './diagnostics.js';
import { KalturaError, errorFromErrorSegments } from '../core/errors.js';
import { isSilentOpening, normalizeKickoff, SILENT_OPENING_LABEL } from '../core/opening.js';
import { redact } from '../core/redact.js';
import { IceTrace } from './ice-diagnostics.js';
import { checkNetwork } from './network-check.js';
import { randId } from '../core/ids.js';
import { SDK_VERSION } from '../core/version.js';
import { makeAuditEmitter } from '../core/session.js';
import { sanitizeJson, clampInbound } from '../core/safety.js';
import { SPOKEN_TYPES, canonicalJson, SPIRAL_RECOVERY_PREFIX, validateToolArgs, parseToolResponseName, parseOAuthRequired } from '../core/stream.js';
import { assertSecureTransport } from '../core/transport-guard.js';
import { resolveEndpoints } from '../core/endpoints.js';
import { createSessionCompleter } from './session-complete.js';
import { AvatarMedia } from './avatar-media.js';
import { whepPost, WHEP_DEFAULTS } from './whep.js';
import { fetchWithTimeout, TOOL_RESPONSE_TIMEOUT_MS } from './fetch-timeout.js';
import { formNumberKeys, assertNumberValues, waitsForApp } from './pending-tool.js';
import { SCREEN_SHARE_DEFAULTS, createStillCapturer, screenShareError, unsupported } from './screen-share.js';

// Backstop for a pending tool-ACK entry the app never acknowledges:
// `_dispatchToolCall`/`respondToTool` clear entries on ACK/disconnect/cold-reconnect,
// but a session that stays connected indefinitely with a caller that simply never calls
// `respondToTool()` for some id would otherwise retain that entry forever. Well above the
// largest `client({timeout})` bound (120s, `tools.js`), so it only sweeps calls the app never acknowledged.
const PENDING_TOOL_ACK_MAX_AGE_MS = 10 * 60_000;
// Tap-to-talk mode: how long speak() holds text for a pending reply that never talks, and, once that
// reply has finished generating, how long it gets to start talking.
const TAP_REPLY_WAIT_MS = 30000;
const TAP_REPLY_END_GRACE_MS = 3000;

// One-time `submitStructuredDataForm()` notice (fixed text, never carries viewer values).
const FORM_NOT_SEEN_MSG = '[KalturaAvatarSession] submitStructuredDataForm() sends the values to the server. The agent does not see them. To give the agent the values, send them in a message with speak(), or as request variables with updateRequestVars() that your prompt reads.';

// `joinRoom` (5 s) covers `clientConfiguration`. `joinComplete` has its own, longer budget
// (20 s): under load it can arrive after 5 s, and a 5 s cap surfaced a JoinRoomTimeout while
// join was about to complete. Both are bounded by `overall`.
// `firstFrame` is how long the video may take to paint its first frame once the WHEP answer is applied.
// `prepareIdle` is how long a `prepare()`d socket may sit unused before it is closed.
// Override any of these with `cfg.timeouts`.
const TIMEOUTS = { overall: 30000, serverConnect: 10000, joinRoom: 5000, joinComplete: 20000, agent: 10000, asr: 30000, firstFrame: 6000, prepareIdle: 60000, whepTry: WHEP_DEFAULTS.whepTry, whepTries: WHEP_DEFAULTS.whepTries, whepBackoff: WHEP_DEFAULTS.whepBackoff, whepRelease: 3000, recover: 15000, healthTick: 1000, videoStall: 4000, iceStuck: 10000, coldAttempts: 2, coldBackoff: 500 };

// Socket.IO reconnection backoff. Its own defaults (1000 ms, max 5000 ms) make a dropped socket
// wait a full second before the first retry; these start sooner. Override with
// `cfg.reconnectionDelay` / `cfg.reconnectionDelayMax`.
const RECONNECTION_DELAY_MS = 250;
const RECONNECTION_DELAY_MAX_MS = 2000;

// How long to wait in 'reconnecting' for Socket.IO connection-state recovery before
// giving up and ending the session cleanly (never a silent hang). Overridable via
// cfg.reconnectWindowMs.
const RECONNECT_WINDOW_MS = 22000;
/** Re-subscribes the stall watchdog tries before it rebuilds the whole session. */
const MAX_STALL_RESUBSCRIBES = 2;

// Media (WebRTC) ICE states that mean the peer is in trouble. 'disconnected' is often
// transient (ICE may self-heal); 'failed' is terminal for that connection and needs an
// ICE restart / re-negotiation. We act on both, escalating from restart → rebuild.
const ICE_DOWN = new Set(['failed', 'disconnected']);
const ICE_UP = new Set(['connected', 'completed']);
/** The media recovery on one channel that ends the session when ICE never came back up since the first. */
const MAX_ICE_RECOVERIES = 3;
/** Remaining life under which TURN credentials are renewed before new relay allocations, and the TTL at or under which that check is skipped. */
const TURN_REFRESH_MARGIN_MS = 60000;
const TURN_REFRESH_MIN_TTL_S = 120;
/** Events read for server TURN credentials: session setup, and events named for TURN or ICE servers. */
const TURN_SETUP_EVENTS = new Set(['onServerConnected', 'clientConfiguration', 'joinComplete', 'stvNewSession']);
const TURN_EVENT_RE = /^(on)?[-_]?(turn|ice)[-_]?(credentials?|servers?|config(uration)?)$/i;

/**
 * Copy of a config object with no `turn`, at the top level or one level down (where the harvest
 * reads it), so TURN credentials stay out of `session.clientConfig`.
 * @param {any} c @returns {any}
 */
function withoutTurn(c) {
  const isObj = (/** @type {any} */ v) => v && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(c)) return c;
  const drop = (/** @type {any} */ o) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'turn'));
  return Object.fromEntries(Object.entries(c).filter(([k]) => k !== 'turn').map(([k, v]) => [k, isObj(v) && 'turn' in v ? drop(v) : v]));
}

/**
 * Which entry of a peer's ICE list a TURN error URL points at: `'server'` or `'configured'` when
 * only that entry lists the URL, else `null` (both list it, the browser's spelling is ambiguous,
 * or the list holds neither). `'configured'` counts only next to the server entry.
 * @param {RTCIceServer[]} list @param {{username:string, credential:string}} server
 * @param {{username:string, credential:string}|null} configured @param {unknown} url
 * @returns {'server'|'configured'|null}
 */
function turnErrorOwner(list, server, configured, url) {
  const of = (/** @type {any} */ e, /** @type {any} */ c) => !!c && e.username === c.username && e.credential === c.credential;
  const keys = (/** @type {RTCIceServer[]} */ l) => new Set(l.flatMap((e) => /** @type {string[]} */ ([]).concat(e.urls).flatMap((u) => turnUrlKeys(u))));
  const srv = keys(list.filter((e) => of(e, server)));
  const cfg = keys(list.filter((e) => of(e, configured) && !of(e, server)));
  const other = keys(list.filter((e) => !of(e, server) && !of(e, configured)));
  const hits = (/** @type {Set<string>} */ set) => turnUrlKeys(url, true).some((k) => set.has(k));
  if (hits(other)) return null;
  if (hits(srv)) return hits(cfg) ? null : 'server';
  return hits(cfg) && srv.size ? 'configured' : null;
}

// Socket.IO disconnect reasons after which the SDK waits in 'reconnecting' for
// connection-state recovery. Any other reason (io server/client disconnect, namespace
// disconnect) ends the session with no recovery.
const RECOVERABLE_DISCONNECT = new Set(['transport error', 'transport close', 'forced close', 'ping timeout']);

// Default WebRTC mic constraints (the standard browser-native Tier-1 baseline for
// suppressing echo, background noise, and gain issues ahead of any enhanced DSP
// stage). See cfg.micConstraints.
const DEFAULT_MIC_CONSTRAINTS = Object.freeze({ echoCancellation: true, noiseSuppression: true, autoGainControl: true });

/** The connect step each awaited socket event belongs to: the `phase` on a `timeout` error. */
const PHASE_BY_EVENT = Object.freeze({
  onServerConnected: 'serverConnect', clientConfiguration: 'join', joinComplete: 'joinComplete',
  showAgent: 'agent', askPermissions: 'agent', 'asr-webrtc-ready': 'asr', 'asr-webrtc-answer': 'asr',
});

/** Socket error events → stable SDK codes (WIRE-PROTOCOL §4b). */
const FATAL_CODE = {
  throwToNoAgent: { code: 'capacity_unavailable', num: 6001, retry: true, detail: 'No avatar capacity is free right now. Try again shortly.' },
  throwToExceededTier: { code: 'tier_exceeded', num: 6002, retry: false, detail: 'The account is over its plan limit for live conversations.' },
  throwToBadRequest: { code: 'bad_request', num: 400, retry: false, detail: 'The server rejected the request as invalid.' },
  removePeer: { code: 'peer_removed', num: 401, retry: false, detail: 'The server removed this participant from the conversation.' },
  unsupportedClient: { code: 'unsupported_client', num: 0, retry: false, detail: 'The server refused this session. Get a new token and call connect() again.' },
};

/**
 * The SDK error codes that end a session unrecoverably (derived from FATAL_CODE above, so
 * it can never drift from what `_wireSocket()` actually emits). Exported for plugins —
 * e.g. `./chroma-key.js` — that must distinguish a fatal `'error'` event (tear down now)
 * from a transient/recoverable one (the session may reconnect on its own).
 */
export const FATAL_ERROR_CODES = Object.freeze(new Set(Object.values(FATAL_CODE).map((v) => v.code)));

export class KalturaAvatarSession extends Emitter {
  /**
   * @param {object} cfg
   * @param {string} cfg.token              Enriched conversation KS from appInit (entitlement ON for the standard flow — see SECURITY.md's KS guidance for agents).
   * @param {string} [cfg.conversationManagerUrl] From appInit (default the US prod host).
   * @param {import('../core/endpoints.js').KalturaRegion} [cfg.region] Region your partner lives in. Default `'nvp1'` (US). Picks the default `genieUrl`. An unknown code throws `bad_request`.
   * @param {string} [cfg.genieUrl]         The brain's host for `respondToTool()`'s direct ACK POST. Overrides the region value (same resolution as `Management`).
   * @param {string} cfg.srsBaseUrl         From appInit (WHEP egress host).
   * @param {string} cfg.turnServerUrl      From appInit (TURN host).
   * @param {(url:string,opts:object)=>any} cfg.socketFactory  socket.io-compatible factory (INJECTED; never bundled).
   * @param {HTMLVideoElement|null} [cfg.videoEl]  Element that renders the avatar: video plus audio, unless `cfg.audioEl` is set. Omit for headless/custom rendering (listen for 'track' or read {@link KalturaAvatarSession#avatarStream}). The SDK sets `.srcObject` once and calls `play()` once per binding — size/frame it yourself with `object-fit: cover`. Swap it at runtime with {@link KalturaAvatarSession#setVideoEl}. See README.md#avatar-audio-and-video-rendering.
   * @param {HTMLAudioElement|null} [cfg.audioEl]  Recommended: a dedicated element for the avatar's audio track (split shape: video on `videoEl`, audio here). Browsers pause a media element removed from the document, so keep this one on a stable DOM node; a UI re-render that replaces the `<video>` then costs the picture, not the voice. Also lets you route, mix, or record the voice independently. Swap at runtime with {@link KalturaAvatarSession#setAudioEl}; pass `null` there to merge audio back into `videoEl`.
   * @param {typeof RTCPeerConnection} [cfg.rtcConstructor]
   * @param {typeof fetch} [cfg.fetch]
   * @param {()=>Promise<any>} [cfg.getUserMedia]
   * @param {(constraints:object)=>Promise<MediaStream>} [cfg.getDisplayMedia]  Replaces `navigator.mediaDevices.getDisplayMedia` for `startScreenShare()`. For tests and non-browser hosts.
   * @param {(stream:MediaStream, opts:{maxWidth:number,quality:number})=>Promise<{grab:()=>Promise<ArrayBuffer>,close:()=>void}>} [cfg.screenCapture]  Replaces the built-in frame grabber for `startScreenShare()`. `grab()` returns one JPEG still.
   * @param {object|false} [cfg.micConstraints]  Browser-native `MediaTrackConstraints` merged into every `getUserMedia({audio})` call this session makes (`connect()`, `switchMic()`). Default `{echoCancellation:true, noiseSuppression:true, autoGainControl:true}` — the standard Tier-1 browser-native baseline. Pass `false` to send bare `audio:true` (e.g. when `cfg.noiseProcessor` expects RAW, unprocessed audio — stacking browser-native suppression under a second DSP stage double-processes the signal and can degrade quality). Pass a partial object to override individual fields.
   * @param {(stream:any)=>Promise<any>} [cfg.noiseProcessor]  Pluggable, externally-supplied DSP hook (BYO: a third-party lib's processor or a bespoke one; the SDK core bundles none). Called with the raw `MediaStream` from `getUserMedia` at `connect()` and every `switchMic()`; must resolve to a `MediaStream` (the same one, unmodified, is fine) or `{stream, stop}`, and that stream's audio track is what reaches the ASR uplink. `stop()` runs when the session releases the processor. A falsy result falls back to the raw stream. A throwing processor fails mic acquisition closed (raw stream stopped) with code `noise_processor_failed`: a `warning` during the background acquire in `connect()`, a thrown KalturaError from `startMic()`/`switchMic()`. A processor must not silently swallow its own setup failure. See `./experience/noise-suppressor` for a ready-made `AudioWorklet`-based implementation of this interface.
   * @param {'immediate'|'deferred'} [cfg.micStartMode]  When to acquire the mic. `'immediate'` (default) starts `getUserMedia` inside `connect()` but never waits on it: the permission prompt runs alongside the socket handshake, the track is attached the moment it lands (`micStarted` fires), and a denied/missing/busy mic emits one `warning` (`mic_permission_denied` / `mic_not_found` / `mic_in_use`) while the session connects mic-less — `speak()` works, `startMic()` retries. `'deferred'` connects with NO mic — the ASR uplink negotiates a sendonly audio slot with no track (the session-server handshake is byte-identical to the immediate path) — and the app calls {@link KalturaAvatarSession#startMic} later, from a real user gesture, so the browser's permission prompt is click-anchored. Until `startMic()` resolves, `startTapToTalk()`/`switchMic()` throw `mic_not_started`; typed turns (`speak()`) and `mute()`/`unmute()` work normally.
   * @param {string} [cfg.threadId]         Resume a prior conversation's memory.
   * @param {string} [cfg.entryId]          The media entry this session's context is scoped to, if any. Sent on every `join`/reconnect `buildJoin()` call; immutable for the session's lifetime.
   * @param {string} [cfg.contextId]        The category/entry id this session's context (and its knowledge base, if any) is scoped to — renders as the `sys__context_id` reserved template variable. Sent on every `join`/reconnect `buildJoin()` call; immutable for the session's lifetime.
   * @param {string} [cfg.contextType]      The type of `cfg.contextId` (e.g. `'entry'` vs `'category'`) — renders as the `sys__context_type` reserved template variable. Sent alongside `cfg.contextId`; immutable for the session's lifetime.
   * @param {string} [cfg.partnerId]
   * @param {boolean} [cfg.isFirefox]       Forces ICE policy 'all' on both channels.
   * @param {string} [cfg.disclosureText]   AI-disclosure text emitted before any avatar speech (EU AI Act Art. 50).
   * @param {boolean} [cfg.requireDisclosureAck]  Gate the first turn on acknowledgeDisclosure() (regulated deployments).
   * @param {string|{text:string, echo?:boolean}} [cfg.kickoff]  A first typed turn the SDK sends for you, exactly once
   *   per session object, as soon as the server accepts input (right after the opening turn ends, or after
   *   `acknowledgeDisclosure()` when `requireDisclosureAck` is set). Pair it with a `SILENT_OPENING` opening phrase
   *   so the first words are an interruptible model reply. Goes through the same path as `speak()`, so the reply is interruptible.
   *   Never re-sent on `resume()` or a reconnect. Its server echo is dropped from `transcript {type:'user'}`
   *   unless `echo: true`. Empty/whitespace text sends nothing. Any other type throws `bad_request`.
   * @param {{username:string,credential:string,expiry?:number}} [cfg.turnCredentials]  TURN username and credential for `turnServerUrl`. `appInit` returns none. When omitted, the SDK's default TURN credentials apply. Read once, at construction. The TURN entry the server sends is listed first and these follow it. Credentials for a host the server entry does not name are used alone.
   * @param {boolean} [cfg.allowInsecureTransport]  Permit ws/http transport (localhost/dev ONLY — emits a loud warning; never in production).
   * @param {(event:object)=>void} [cfg.onAuditEvent]  Redacted structured security events (session.connect/disconnect/auth.fail/protocol.violation). NIST AU-2/AU-3.
   * @param {string} [cfg.preferredVideoCodec]  Force a specific codec for the STV downlink via `setCodecPreferences`. Leave unset. The default is H264; any other value (`'VP8'`, `'VP9'`, `'AV1'`) still negotiates successfully but the video track never produces a frame (audio is unaffected, no error is thrown).
   * @param {number} [cfg.maxAsrBitrateKbps]  Cap the ASR mic uplink's bitrate via `setParameters()` (applied to the audio sender). Adjustable mid-session via `setAsrBandwidth()`.
   * @param {typeof RTCRtpReceiver} [cfg.rtcRtpReceiverConstructor]
   * @param {number} [cfg.statsIntervalMs]  Poll `RTCPeerConnection.getStats()` on both channels at this interval and emit `connectionQuality` (RTT/packet-loss/jitter/bitrate) — a portable connectivity beacon reporting the raw `getStats()` numbers only, no scoring/telemetry-backend wiring. Unset (default) disables it; a session that never opts in pays zero `getStats()` cost.
   * @param {(level:string,msg:string,data?:unknown)=>void} [cfg.logger]
   * @param {boolean} [cfg.recoverFromSpiral]  After a `tool_spiral_hard_limit` cold reconnect succeeds, auto-resend the abandoned turn (nudged to answer in words only) so the user's question isn't silently dropped — see `_checkHardToolSpiral`/`_coldReconnect`. Default true; set false to only get `toolSpiralRecovering`'s `lastTurnText` and handle the resend yourself.
   * @param {number} [cfg.toolRepeatLimit]  How many times an identical tool call may run with no user input in between. The next one is not run and is reported as `toolCallStopped`. It stops a tool handler that answers a call with `speak()` from looping. User input is voice, a tap, a click, or text sent from a key press or a click or with `{ fromUser: true }`. Default 30. `0` turns it off.
   * @param {number} [cfg.maxReconnectAttempts]  Passed through as socket.io's own `reconnectionAttempts` (caps its native reconnection engine) AND surfaced as `attempt`/`maxAttempts` on `reconnecting`/`connectivityChanged`. Default 5.
   * @param {number} [cfg.reconnectionDelay]  First wait, in ms, before socket.io retries a dropped socket. Default 250.
   * @param {number} [cfg.reconnectionDelayMax]  Longest wait, in ms, between those retries. Default 2000.
   * @param {Partial<{overall:number, serverConnect:number, joinRoom:number, joinComplete:number, agent:number, asr:number, firstFrame:number, prepareIdle:number, whepTry:number, whepTries:number, whepBackoff:number, whepRelease:number, recover:number, healthTick:number, videoStall:number, iceStuck:number, coldAttempts:number, coldBackoff:number}>} [cfg.timeouts]  Override any wait, in ms (`whepTries` and `coldAttempts` are counts). Unset keys keep their default: `overall` 30000, `serverConnect` 10000, `joinRoom` 5000, `joinComplete` 20000, `agent` 10000, `asr` 30000, `firstFrame` 6000, `prepareIdle` 60000, `whepTry` 5000, `whepTries` 3, `whepBackoff` 1000, `whepRelease` 3000, `recover` 15000, `healthTick` 1000, `videoStall` 4000, `iceStuck` 10000, `coldAttempts` 2, `coldBackoff` 500. What each one bounds: docs/architecture-reference/connection-and-handshake.md and resilience-and-failure-handling.md.
   * @param {number} [cfg.reconnectWindowMs]  Bounds the 'reconnecting' state independent of socket.io's own attempt count — if no recovery lands within this window, the session ends cleanly rather than hanging. Default 22000.
   * @param {Record<string, string|number|boolean|null>} [cfg.requestVars]  Join-time `{{var}}` values — seeds the session's canonical request_vars map, sent on every `join`/reconnect `buildJoin()` call and updated mid-session by {@link updateRequestVars}/{@link setDynamicPrompt}; validated with the same `assertRequestVars` as {@link updateRequestVars}.
   * @param {number} [cfg.localVadThreshold]  Client-side VAD threshold gating `localSpeakingChanged`: the summed byte-frequency level (0 to 4080) at or above which the mic counts as speaking. Default 300.
   * @param {()=>AudioContext} [cfg.getAudioContext]  Factory for the VAD `AudioContext` (default `() => new AudioContext()`).
   * @param {typeof MediaStream} [cfg.mediaStreamConstructor]
   * @param {string} [cfg.subjectId]  Opaque, operator-assigned subject id (HIPAA 164.312(a)(2)(i)) stamped onto every audit event. NEVER the patient's name/PHI.
   * @param {(text:string, ctx?:object)=>(string|undefined|false|Promise<string|undefined|false>)} [cfg.onBeforeSend]  Inspect/transform/BLOCK outbound user text before it reaches the brain (OWASP LLM01/LLM06). Return a string to send that instead, `undefined` to send unchanged, `false`/throw to block the turn.
   * @param {(action:{type:string,payload?:any})=>(boolean|Promise<boolean>)} [cfg.onAgentAction]  Gate an agent-initiated action (OWASP LLM06 Excessive Agency; Agentic ASI 01/02). Return/resolve `false` to veto.
   * @param {{navigate?:'off', genui?:boolean, structuredDataForm?:boolean, toolCall?:boolean|string[]}} [cfg.agentActions]  Declarative capability policy checked before `onAgentAction`.
   * @param {number} [cfg.maxTurnsPerMinute]  Rate-limit user turns per rolling minute (0 disables). Default 0.
   * @param {()=>number} [cfg.now]  Injectable clock (deterministic tests). Default `Date.now`.
   * @param {boolean} [cfg.debug]  Enable debug-only socket emissions.
   * @param {number} [cfg.idleTimeoutMs]  Disconnect after this much inactivity (0 disables). Default 900000 (15 min).
   * @param {string} [cfg.stickyId]  Sticky routing id for load-balanced reconnects. Default a random id.
   * @param {number} [cfg.brainStallMs]  How long to wait for a brain response before surfacing a stall signal. Default 12000.
   * @param {number} [cfg.toolSpiralLimit]  Soft tool-call-loop limit before nudging the agent to stop (Agentic ASI loop guard). Default 10.
   * @param {number} [cfg.speechStartGraceMs]  How long after a reply is complete with no audio before the `speech_not_started` warning. 0 disables. Default 3000. Raise it if your agent starts speaking later than that after its reply text is complete.
   * @param {number} [cfg.turnQuietMs]  How long a reply may stay silent before a spoken request that follows is counted as a new request, in ms. Default 20000. Minimum 1000; a lower or invalid value is ignored. `Infinity` turns the rule off. See `docs/wire-protocol/end-to-end-turn.md`.
   * @param {number} [cfg.slowTurnMs]  Time from a turn the user began (typed, tapped or spoken) to the avatar talking before the `slow_turn` warning. 0 disables. Default 10000.
   * @param {number} [cfg.toolHeavyLimit]  Tool calls in one turn before the `tool_heavy_turn` warning. 0 disables. Default 5.
   * @param {number} [cfg.hardToolSpiralLimit]  Hard tool-call-loop limit that forces a cold reconnect. Default `toolSpiralLimit * 3`.
   * @param {boolean} [cfg.networkAware]  React to `online`/`offline` browser events. Default true when `addEventListener` exists.
   * @param {boolean} [cfg.sessionCompleteOnEnd]  Master switch for signalling genie (`POST {genieUrl}/thread/session_completed`) the moment this conversation truly ends: tab close, backgrounding, or an explicit disconnect(). Default true. `false` disables the POST and its listeners entirely.
   * @param {string} [cfg.sessionCompletePath]  Escape hatch if the route moves. Default `'/thread/session_completed'`.
   * @param {number} [cfg.sessionCompleteTimeoutMs]  Abort budget for the signal when sent from `completeThread()` or the idle auto-logoff — never applied on a page-lifecycle (`pagehide`/hidden-grace) path, which must never await anything. Default 5000.
   * @param {boolean} [cfg.pageLifecycleAware]  Wire `pagehide`/`visibilitychange`/`pageshow` so the signal fires on tab-close/backgrounding. Default true when `document.addEventListener` exists (mirrors `cfg.networkAware`).
   * @param {number} [cfg.hiddenGraceMs]  After the page goes hidden, wait this long with no activity before completing — catches iOS Safari / Chrome Android tab-kills where `pagehide` never fires. Cancelled by returning to visible, by `pageshow`, or by any conversation activity. Default 30000.
   * @param {boolean} [cfg.completeOnHiddenGrace]  Kill-switch for the hidden-grace heuristic. Default true.
   * @param {boolean} [cfg.completeOnBfcache]  Fire on `pagehide {persisted:true}` (the page is being frozen into the back/forward cache) — the SDK can't survive that freeze anyway (socket/WHEP already torn down). Default true.
   * @param {boolean} [cfg.completeOnServerEnd]  Fire when the server itself ends the conversation (`conversationEnded`). Default false. The server already ends the thread.
   * @param {boolean} [cfg.crossTabPresence]  Suppress the signal while another tab/window has the same thread open (via `BroadcastChannel`). Default true in a browser (`document` + `BroadcastChannel` both exist). Node has a global `BroadcastChannel` too, but presence tracking is a same-device-tab feature and must not open one server-side. Same-origin/same-device only by design. A duplicate session on another device is not detected.
   * @param {string} [cfg.presenceChannelPrefix]  Channel name is `` `${prefix}:${threadId}` ``. Default `'kaltura-agents:thread'`.
   * @param {number} [cfg.presenceHeartbeatMs]  Cross-tab liveness beat interval. Default 4000.
   * @param {number} [cfg.presenceStaleMs]  Drop a peer tab unseen this long. Default 12000.
   */
  constructor(cfg) {
    super();
    if (!cfg || !cfg.token) throw new KalturaError({ type: 'about:blank', title: 'token required', code: 'bad_request', detail: 'KalturaAvatarSession needs an enriched conversation token from appInit.' });
    const info = inspectKs(cfg.token);
    // Assume the entitlement-ON contract this class expects; only flip to false when a
    // (synthetic/plaintext) token proves otherwise — a real, encrypted KS can't be inspected.
    this._entitlementEnforced = !(info.ok && info.disableEntitlement === true);
    if (typeof cfg.socketFactory !== 'function') throw new KalturaError({ type: 'about:blank', title: 'socketFactory required', code: 'bad_request', detail: 'Inject a socket.io-compatible socketFactory(url, opts) — the SDK never bundles socket.io.' });

    // Diagnostics first (the transport-security checks below warn through these).
    this._log = cfg.logger || (() => {});
    this._warned = new Set();
    // Token is a secret: store it non-enumerable so it can't be JSON.stringify'd /
    // console.logged off the instance by accident (defense in depth + redaction layer).
    Object.defineProperty(this, '_token', { value: cfg.token, writable: true, enumerable: false, configurable: true });
    this._cmUrl = (cfg.conversationManagerUrl || DEFAULT_CM_URL).replace(/\/$/, '');
    this._region = cfg.region;
    this._srsBaseUrl = (cfg.srsBaseUrl || '').replace(/\/$/, '');
    // HTTPS-checked inside resolveEndpoints (same rule as the two URLs below).
    this._genieUrl = resolveEndpoints(cfg, ['genieUrl'], (m) => this._warnOnce('insecure-genie', m)).genieUrl;
    // Join-time request_vars — validated up front so a bad value
    // fails at construction, not silently at the first join/reconnect.
    // This map is CANONICAL for the whole session: updateRequestVars()/
    // setDynamicPrompt() merge into it, every join/reconnect resends it via
    // buildJoin, and every mid-session updateGenieContext emit sends it whole
    // (the payload always carries every field: request_vars, capabilities,
    // contextId/contextType).
    this._requestVars = assertRequestVars(cfg.requestVars, 'KalturaAvatarSession requestVars');
    // The session's genie capabilities — single source of truth, sent on every
    // join AND re-sent verbatim on every mid-session context update so an
    // update can never wipe them (see _emitGenieContext).
    this._capabilities = { avatar: 'on', generate_followup_questions: 'on' };
    // Transport-security enforcement (OWASP WSS/TLS; NIST SC-8). Production must use
    // https/wss; localhost/dev may opt out with allowInsecureTransport (loud warning).
    this._allowInsecure = !!cfg.allowInsecureTransport;
    assertSecureTransport(this._cmUrl, 'conversationManagerUrl', this._allowInsecure, (m) => this._warnOnce('insecure-cm', m));
    assertSecureTransport(this._srsBaseUrl, 'srsBaseUrl', this._allowInsecure, (m) => this._warnOnce('insecure-srs', m));
    // TURN: the per-session credentials the server sends (harvested in _wireSocket) go first, and
    // the configured entry (cfg.turnServerUrl + cfg.turnCredentials, or the SDK default) follows.
    this._turnServerUrl = cfg.turnServerUrl || '';
    // Both hold credentials: non-enumerable, so they never land in a JSON.stringify of the session.
    // Copied: a caller that later changes or clears its object must not change the peers' credentials.
    /** @type {{username?:string, credential?:string}|undefined} */
    this._turnCredentials = cfg.turnCredentials ? { username: cfg.turnCredentials.username, credential: cfg.turnCredentials.credential } : undefined;
    /** @type {{entry:{urls:string[],username:string,credential:string}, expiresAt:number|null, ttlSec:number|null, bad:boolean, refreshUsed:boolean}|null} */
    this._serverTurn = null;
    /** True once the relay refused the configured entry while the server entry worked. */
    this._fallbackBad = false;
    /** @type {WeakMap<object, RTCIceServer[]>} ICE servers each peer gathers with, for the 401 check. */
    this._peerServers = new WeakMap();
    /** @type {WeakMap<object, RTCIceServer[]>} ICE servers set on a peer, used from its next ICE restart. */
    this._peerNextServers = new WeakMap();
    /** @type {WeakMap<object, (...args: any[]) => void>} The catch-all listener on each socket, to remove it with the others. */
    this._anyListeners = new WeakMap();
    Object.defineProperty(this, '_turnCredentials', { enumerable: false });
    Object.defineProperty(this, '_serverTurn', { enumerable: false });
    Object.defineProperty(this, '_peerServers', { enumerable: false });
    Object.defineProperty(this, '_peerNextServers', { enumerable: false });
    this._recoverCount = { asr: 0, stv: 0 };   // media recoveries per channel since its ICE was last up
    this._socketFactory = cfg.socketFactory;
    this._RTC = cfg.rtcConstructor || globalThis.RTCPeerConnection;
    this._RTCRtpReceiver = cfg.rtcRtpReceiverConstructor || globalThis.RTCRtpReceiver;
    this._preferredVideoCodec = cfg.preferredVideoCodec || null;
    this._maxAsrBitrateKbps = cfg.maxAsrBitrateKbps ?? null;
    this._statsIntervalMs = cfg.statsIntervalMs ?? null;
    this._statsTimer = null;
    this._prevStats = { asr: null, stv: null };   // {bytes, ts} per channel, for bitrate deltas
    // Bind to globalThis so the native browser `fetch` keeps its receiver — calling
    // an unbound `this._fetch(...)` for the WHEP POST throws "Illegal invocation"
    // (same fix as core/http.js). A user-injected fetch is bound harmlessly.
    { const f = cfg.fetch || globalThis.fetch; this._fetch = typeof f === 'function' ? f.bind(globalThis) : f; }
    this._getUserMedia = cfg.getUserMedia || defaultGetUserMedia;
    this._getDisplayMedia = cfg.getDisplayMedia || defaultGetDisplayMedia;
    this._screenCapture = cfg.screenCapture || createStillCapturer;
    /** The running share: `{stream, capturer, timer, ownsStream, intervalMs}`, or null. */
    this._screenShare = null;
    if (cfg.micStartMode != null && cfg.micStartMode !== 'immediate' && cfg.micStartMode !== 'deferred') {
      throw new KalturaError({ type: 'about:blank', title: 'invalid micStartMode', code: 'bad_request', detail: `cfg.micStartMode must be 'immediate' or 'deferred' (got "${cfg.micStartMode}").` });
    }
    this._micStartMode = cfg.micStartMode || 'immediate';
    this._asrAudioSender = null;   // the ASR uplink's audio RTCRtpSender — set by _connectAsr on both the tracked and trackless paths, so startMic()/switchMic() replaceTrack on one uniform handle
    this._micPromise = null;       // a mic acquire/attach in flight: connect()'s immediate-mode acquire, or a switchMic() that already nulled _micStream. startMic() joins it instead of prompting twice
    // Tier-1 WebRTC constraints baseline (standard browser-native defaults — see cfg.micConstraints doc).
    // `false` opts all the way out (bare audio:true); an object merges over the default.
    this._micConstraints = cfg.micConstraints === false ? false : { ...DEFAULT_MIC_CONSTRAINTS, ...(cfg.micConstraints || {}) };
    // Pluggable Tier-2 DSP hook — BYO processor, never bundled (see cfg.noiseProcessor doc).
    this._noiseProcessor = typeof cfg.noiseProcessor === 'function' ? cfg.noiseProcessor : null;
    this._noiseProcessorStop = null;   // set by _acquireMic() when the processor returns {stream,stop}
    // Client-side VAD (localSpeakingChanged) — lazily activated only while a listener is
    // registered (see on()/off() overrides below), so sessions that never ask for it pay
    // zero AnalyserNode/Web-Audio cost.
    this._vadThreshold = cfg.localVadThreshold ?? 300;
    this._getAudioContext = cfg.getAudioContext || (() => new AudioContext());
    this._MediaStreamCtor = cfg.mediaStreamConstructor || globalThis.MediaStream;
    // Routes the STV downlink's video + audio tracks to the app's element(s). The two tracks
    // arrive in separate ontrack events with separate streams, so they are merged into
    // SDK-owned streams here instead of assigning `e.streams[0]` per track (see avatar-media.js).
    this._avatarMedia = new AvatarMedia({ videoEl: cfg.videoEl, audioEl: cfg.audioEl, mediaStreamConstructor: this._MediaStreamCtor, onWarning: (w) => this.emit('warning', w), log: this._log });
    this._vadCtx = null; this._vadAnalyser = null; this._vadSource = null; this._vadData = null;
    this._vadTimer = null; this._vadTrack = null; this._vadSpeaking = false;
    this._threadId = cfg.threadId;
    this._entryId = cfg.entryId;
    this._contextId = cfg.contextId;
    this._contextType = cfg.contextType;
    this._partnerId = cfg.partnerId !== undefined ? String(cfg.partnerId) : (info.partnerId || '');
    this._isFirefox = !!cfg.isFirefox;
    this._disclosureText = cfg.disclosureText || 'You are speaking with an AI-generated avatar.';
    this._requireDisclosureAck = !!cfg.requireDisclosureAck;
    this._disclosureAcked = false;
    this._pendingApprove = null;
    // Approve held by a cold reconnect that fired mid-pause — released by
    // resume(). Separate from _pendingApprove so acknowledgeDisclosure() can't release it.
    this._pausedPendingApprove = null;
    this._disclosure = null;   // populated at connect; queryable via getDisclosure()
    this._disclosurePending = false;   // set true at connect when requireDisclosureAck blocks speak()
    // Client kickoff — see cfg.kickoff. `_kickoffSent` flips once, in `_maybeSendKickoff()`,
    // so no later connect-shaped path (resume, cold reconnect) can ever send it again.
    this._kickoff = normalizeKickoff(cfg.kickoff, 'KalturaAvatarSession');
    this._kickoffSent = false;
    this._kickoffEcho = null;   // the text whose server echo we drop once (null = nothing to drop)
    // Opaque, operator-assigned subject id (HIPAA 164.312(a)(2)(i) unique user id) — stamped
    // onto every audit event so a PHI-channel access ties to an authenticated identity. NEVER
    // the patient's name/PHI (document "opaque id only").
    this._subjectId = cfg.subjectId != null ? String(cfg.subjectId) : null;
    // Crash-safe, redaction-clean structured audit emitter (no-op if no hook). NIST AU-2/AU-3.
    this._audit = makeAuditEmitter(cfg.onAuditEvent, this._partnerId, 'experience', this._subjectId);

    // ── Guardrail / agentic hooks (OWASP LLM01/LLM05/LLM06; Agentic ASI 01/02) ──
    // onBeforeSend(text,ctx): inspect/transform/BLOCK outbound user text before it reaches the
    // brain. Return string→send that, undefined→send unchanged, false/throw→block the turn.
    this._onBeforeSend = typeof cfg.onBeforeSend === 'function' ? cfg.onBeforeSend : null;
    // onAgentAction(action): gate AGENT-initiated actions (navigate, render-genui, structured-data-form, tool-call)
    // before they take effect. Return false/throw→veto. May be sync or async — a returned
    // Promise is awaited before deciding, so `async (action) => false` works correctly.
    this._onAgentAction = typeof cfg.onAgentAction === 'function' ? cfg.onAgentAction : null;
    // Declarative least-privilege policy for what the agent may do (Excessive Agency, LLM06).
    this._agentActions = cfg.agentActions || null;
    // Unbounded-consumption valve (LLM10): cap outbound turns/min. 0/undefined = no cap.
    this._maxTurnsPerMin = cfg.maxTurnsPerMinute ?? 0;
    this._turnTimes = [];
    this._now = cfg.now || (() => Date.now());   // injectable clock (deterministic tests)
    this._debug = cfg.debug || false;            // enable debug-only socket emissions
    // HIPAA 164.312(a)(2)(iii) automatic logoff: tear down after idle. Default ON, generous.
    this._idleTimeoutMs = cfg.idleTimeoutMs ?? 900000;   // 15 min; 0 disables (documented escape hatch)
    this._idleTimer = null; this._idleWarnTimer = null;

    // stickyId pins the session to one server instance; persisting it across a
    // reconnect lets Socket.IO connection-state-recovery resume the SAME session (same-instance,
    // ≤20s window). Embedders may pass
    // their own (e.g. from sessionStorage) to survive a tab reload.
    this._stickyId = cfg.stickyId || randId(16);
    this._maxReconnect = cfg.maxReconnectAttempts ?? 5;
    // Clock for `timings`: `performance.now()` in a browser, `cfg.now` when injected.
    this._clock = cfg.now || (typeof globalThis.performance?.now === 'function' ? () => globalThis.performance.now() : () => Date.now());
    this._diagnostics = new DiagnosticsLog(this._clock);
    /** @type {{socket:any, roomId:string, onConn:any, cc:any, ready:boolean, idleTimer:any, done:Promise<void>}|null} */ this._prep = null;   // a prepare() that connect() has not consumed yet
    /** @type {Record<string, number>|null} */ this._timings = null;   // open only while connect() runs
    /** @type {Record<string, number>|null} */ this._lastTimings = null;
    this._timingsT0 = 0;
    this._reconnectionDelay = cfg.reconnectionDelay ?? RECONNECTION_DELAY_MS;
    this._reconnectionDelayMax = cfg.reconnectionDelayMax ?? RECONNECTION_DELAY_MAX_MS;
    this._timeouts = { ...TIMEOUTS, ...(cfg.timeouts || {}) };
    this._reconnectWindowMs = cfg.reconnectWindowMs ?? RECONNECT_WINDOW_MS;
    // Brain-liveness watchdog: after the user's turn, if no brain/avatar activity within
    // this window, surface a 'brainStalled' warning. 0 disables. Default 12s.
    this._brainStallMs = cfg.brainStallMs ?? 12000;
    // Tool-call spiral circuit breaker: a tool-eager brain can re-emit the SAME (or
    // key-order-shuffled) client-command call every ~1-2s with zero spoken output,
    // eventually destabilizing the STV media channel into a session-ending
    // JoinRoomTimeout (docs/CLIENT-COMMANDS.md "Tool spirals starve the voice").
    // `brainStalled` alone only warns once per turn and never stops the spiral. After
    // this many RAW `type:"tool"` segments in one turn (counted before dedup — a
    // spiral's repeats are exactly what this counts), emit `toolSpiralDetected`
    // (signal only: it does not call interrupt(), see `_checkToolSpiral`). 0 disables. Default 10: a legitimate turn can double to 2x its
    // real tool count when speak()'s barge-in branch (still-playing TTS audio from a
    // prior turn) spawns a parallel tap-to-talk stream for the same question (a
    // 3-tool turn can arrive as 6 raw segments this way), so the limit must clear a
    // doubled ordinary turn while still catching a genuine spiral, which can run into
    // the hundreds of segments.
    this._toolSpiralLimit = cfg.toolSpiralLimit ?? 10;
    // Hard recovery threshold (session-scoped, NOT per-turn): a new request
    // mid-spiral resets the per-turn counter above, so the soft signal can fire again
    // while the spiral keeps running (interrupt() is a client-side barge-in signal; it
    // does not stop generation, see interrupt() doc comment). This counter tracks RAW
    // tool segments since the last genuinely PERCEIVABLE output (same clear condition
    // as the brain-liveness watchdog) and is immune to turn-boundary resets. Once it
    // crosses this ceiling, soft interrupt() has demonstrably failed and we force a
    // real recovery (_coldReconnect, the same socket-rebuild mechanism that ends a
    // runaway spiral by forcing a `transport close` → `JoinRoomTimeout`). Default 3x
    // the soft limit. 0 disables.
    this._hardToolSpiralLimit = cfg.hardToolSpiralLimit ?? (this._toolSpiralLimit ? this._toolSpiralLimit * 3 : 0);
    // A hard-spiral cold reconnect restores connectivity + replays threadId (brain memory)
    // but otherwise abandons the turn that triggered it — the user's original question is
    // simply dropped, which IS the "hang" symptom the whole circuit breaker exists to fix.
    // The headless path (`Conversations#send({recoverFromSpiral:true})`) sends a single
    // same-thread follow-up, prefixed with SPIRAL_RECOVERY_PREFIX, to break the loop and
    // get a real spoken answer. `recoverFromSpiral` (default true) ports that same
    // fix here: once `_coldReconnect('tool_spiral_hard_limit')` succeeds, resend the last
    // user turn (tracked below) wrapped in the same prefix, via onTextEntered — bypassing
    // enforceTurnRate (this is the runtime recovering its own dropped turn, not a new user
    // turn) but still passed through onBeforeSend (LLM01 guardrail still applies to what
    // reaches the brain). Set false to only get the toolSpiralRecovering signal
    // (it carries the tracked text as `lastTurnText`) and handle the resend yourself.
    this._recoverSpiralTurn = cfg.recoverFromSpiral ?? true;
    // Last user turn's text, for the resend above. Tracked from BOTH entry points a turn can
    // start from: speak()'s argument (typed/app-driven text) and agentTurnToTalk's
    // userTranscription (ASR, since a spiral can start from voice, not just speak()).
    // Cleared after a successful resend so a later spiral doesn't replay stale text.
    this._lastTurnText = null;
    // The server delivers a spoken turn's user text (agentTurnToTalk) AFTER the reply's first
    // sentence (generatingSpeech), so `transcript {type:'user'}` arrives behind the reply it
    // prompted. These two ids let the SDK say which reply a user line belongs to: the newest
    // reply speechId seen, and the last one a user line already claimed.
    this._replySpeechId = null;
    this._claimedSpeechId = null;
    // Optional network/visibility awareness (browser only). On by default in a browser.
    this._networkAware = cfg.networkAware ?? (typeof globalThis.addEventListener === 'function');
    // Off by default: on conversationEnded the server has already ended the thread.
    this._completeOnServerEnd = !!cfg.completeOnServerEnd;
    // Signal genie the moment the conversation truly ends (tab close, backgrounding, an
    // explicit disconnect). See session-complete.js.
    this._pageLifecycleAware = cfg.pageLifecycleAware ?? (typeof document !== 'undefined' && typeof document.addEventListener === 'function');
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
      pageLifecycleAware: this._pageLifecycleAware,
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
    // A resumed thread (cfg.threadId) counts as known from the start, so a page unload completes it.
    if (this._threadId) this._completer.noteThreadId(this._threadId);

    /** @type {'idle'|'preparing'|'connecting'|'connected'|'reconnecting'|'resuming'|'disconnecting'|'disconnected'|'error'} */
    this.state = 'idle';
    this.mode = 'video';          // 'video' | 'audio' (set from stvNewSession)
    this.speaking = false;
    // True while the server runs a turn that typed text cannot interrupt, and during which
    // it drops any text it receives: the opening line right after connect(), the replayed
    // line after resume(), and its own "are you still there?" / goodbye turns. `speaking`
    // alone can't see this window — the opening turn is committed the moment _approve()
    // fires, well before its own stvStartedTalking lands. speak() holds text while this is
    // true and sends it (all held texts as one turn) the moment the turn ends. See speak().
    this._uninterruptibleTurn = false;
    /** @type {{text:string, raw:string, byUser?:boolean, resolve:(sent:boolean)=>void}[]} */
    this._heldTurns = [];
    // Tap-to-talk mode: a typed or tapped turn whose reply has not talked yet (`id` is its speech id,
    // null until the server starts it). speak() holds text while this is set.
    /** @type {{id:string|null, stopped?:boolean}|null} */ this._tapReply = null;
    this._replyWaitsForApp = false;   // the segment being handled holds a client tool that waits
    /** @type {any} */ this._tapReplyTimer = null;
    /** @type {string|null} */ this._failedSpeechId = null;   // one turnFailed per reply
    this._lastSpeechLine = '';   // the last generatingSpeech, to drop an exact repeat
    this._openingLine = '';      // the spoken opening's text, for its avatarStopTalking
    // True while the scripted opening turn carrying SILENT_OPENING is playing. Its
    // stvFinishedTalking has no speechId and an empty agentContent, so the stop event
    // is labelled from what the turn's own generatingSpeech/stvSpeechChunk carried.
    this._silentOpening = false;
    this.responsePending = false; // true from prompting the brain until its first meaningful output (dead-air gap)
    this.paused = false;
    this._sessionReleased = false;   // true after a pause expires server-side (resume needs a fresh STV)
    this._reconnectAttempt = 0;
    this._reconnectTimer = null;     // bounds the 'reconnecting' state (RECONNECT_WINDOW_MS)
    this._brainStallTimer = null;    // brain-liveness watchdog
    this._stallHold = new Set();     // ids of client tool calls the watchdog is waiting on the app for
    this._brainStallFireCount = 0;   // how many times it has fired since the last clear (repeats, doesn't go stale)
    this._iceGraceTimers = { asr: null, stv: null };   // cancellable ICE-disconnected grace window, one per channel
    /** @type {{asr: IceTrace|null, stv: IceTrace|null}} */ this._ice = { asr: null, stv: null };   // per-channel ICE diagnostics, replaced with each peer
    this._iceNewTimers = { asr: null, stv: null };  // stuck-in-'new'/'checking' watchdogs (never reach 'failed')
    this._healthTimer = null;                       // peer health tick, runs while connected
    this._videoFlow = { pc: null, bytes: -1, since: 0, busy: false };   // inbound video byte count the tick last saw
    this._stallRecoveries = 0;       // back-to-back stall recoveries that brought no video; reset when bytes grow
    this._mediaRecovering = { asr: false, stv: false };  // in-flight per-channel media recovery
    this._resuming = false;          // resume() is rebuilding the peers: the health tick must not "recover" them
    this._netHandlers = null;        // online/offline/visibilitychange unsubscribers
    this._unloadHandler = null;      // pagehide unsubscriber, installed for the whole connect() so a tab closed mid-connect is cleaned up
    this._coldReconnecting = false;  // a full session rebuild is in flight
    this._sessionGen = 0;            // bumped on every cold reconnect — lets an in-flight respondToTool detect it's now stale
    this._socket = null;
    this._pcAsr = null;
    this._pcStv = null;
    this._inOntrack = false;   // true only while the STV peer's ontrack handler runs (see _closePeer)
    this._cancelStvPlayable = null;  // cancels _connectStv()'s pending mediaReady timers if teardown lands mid-connect
    this._micStream = null;
    this._roomId = null;
    this._sessionId = null;
    this._webrtcUrl = null;
    this._whepLocation = null;
    this._micEnabled = true;
    this._tapToTalkActive = false;
    /** @type {boolean|null} Mode set by setTapToTalkMode(), or null. Sent again after a cold reconnect. */
    this._tapToTalkMode = null;
    this._hwMuteTimers = [];   // pending 5s debounce timers for OS/hardware mic mute (see _initHardwareMuteWatch)
    this._tracker = new TranscriptTracker();
    this._capacityTimer = null;
    this._optimistic = null;
    this._capacityPolls = 0;
    this._clientConfig = null;
    // Client-side-command dispatch: name → handler registered via onToolCall().
    // `_firedToolCalls` dedups within a turn (the same tool segment can re-arrive on
    // the live socket) and is CLEARED on turnStart so the same command can fire again
    // next turn. Keyed by name + sorted-key JSON of args (semantic, not the verbatim
    // wire string) — see `_dispatchToolCall`.
    /** @type {Map<string, Array<(args:object, call:object)=>unknown>>} */
    this._toolCallHandlers = new Map();
    this._firedToolCalls = new Set();
    this._toolCallSchemas = new Map();   // name -> argsSchema, set by onToolCall's optional 3rd param
    // OAuth consent-redirect dispatch (see onOAuthRequired below) — a single handler list
    // (no name-keying: unlike a client tool, there's exactly one OAuth event shape). Dedup
    // by authUrl mirrors `_firedToolCalls`'s reasoning (the same interruption segment can
    // re-arrive on the live socket) and clears on the same isNewTurn boundary.
    /** @type {Array<(result:{authUrl:string,toolName:string|null,toolDisplayName:string|null})=>unknown>} */
    this._oauthRequiredHandlers = [];
    this._firedOAuthRequired = new Set();
    // Fused-tool-segment handling: a `type:"tool"` segment can carry several concatenated
    // JSON arg objects under one printed name (see core/stream.js parseToolCall's
    // `fusedArgs`). The named tool gets the last object. `_pendingFusedBlobs` holds the
    // earlier, un-attributed objects in arrival order; `_turnDispatchedToolNames` tracks which tool names already fired this SUB-TURN
    // (the printed name, or a prior recovery) so `_recoverFusedToolResponse` can pair the
    // next un-attributed blob with the next tool_response name that isn't already spoken
    // for. Both are ASR-sub-turn-scoped — cleared on EVERY agent_start_speech, unlike
    // `_firedToolCalls` which only clears on a real isNewTurn boundary: a
    // name dispatched directly in sub-turn 1 must not block that same name's fused
    // recovery in sub-turn 2 of the same turnId — a distinct call with distinct args.
    /** @type {object[]} */
    this._pendingFusedBlobs = [];
    /** @type {Set<string>} */
    this._turnDispatchedToolNames = new Set();
    // Pending `wait_for_response:true` ACKs: id -> {name}. Unlike
    // `_firedToolCalls`, this is NOT cleared on agent_start_speech/turnStart — an ACK's blocking
    // window can legitimately span past a single turn boundary. Entries are removed only on a
    // successful respondToTool(), or wholesale on disconnect()/cold-reconnect (below) so this
    // never grows unbounded across a long-lived session.
    /** @type {Map<string, {name:string, at:number, numberKeys?:string[]}>} */
    this._pendingToolAcks = new Map();
    // Cancel hooks for every in-flight `_await` (one per pending socket wait). Teardown runs
    // them so a handshake torn down mid-flight settles at once instead of on its own timeout.
    /** @type {Set<(err?: KalturaError) => void>} */
    this._pendingAwaits = new Set();
    // Tool-call spiral circuit breaker state (see `_toolSpiralLimit` above). Counts RAW
    // `type:"tool"` segments per turn (before dedup — a spiral's repeats are exactly
    // what this counts); `_toolSpiralSignaled` guards `toolSpiralDetected` to fire at
    // most once per turn. Both reset when a new request starts (see `_turnBoundary`).
    this._turnToolSegCount = 0;
    this._toolSpiralSignaled = false;
    // Session-scoped hard-spiral counter (see `_hardToolSpiralLimit` above). Cleared
    // only by perceivable output, NOT by agent_start_speech/turnStart, so a new
    // agent turn mid-spiral can't hide a spiral that survives across it.
    this._sessionToolSegCount = 0;
    this._hardSpiralRecovering = false;
    // Silent-empty-turn diagnostic (a real failure mode): with the
    // intellect's `allow_client_variables` gate OFF, a converse call that sends
    // request variables can complete with NO output and NO error, so nothing else
    // surfaces it at runtime. Tracks whether the current turn produced any
    // perceivable output; starts true so a stray turn-end before the first
    // turnStart never misfires. See `_checkEmptyTurn`.
    this._turnSawOutput = true;
    // Turn timing warnings and the `turnTimings` event. Observes only. See turn-monitor.js.
    this._turnMonitor = new TurnMonitor({
      emit: (name, payload) => this.emit(name, payload), isAudioOnly: () => this.mode === 'audio', isPaused: () => this.paused,
      speechStartGraceMs: cfg.speechStartGraceMs, slowTurnMs: cfg.slowTurnMs, toolHeavyLimit: cfg.toolHeavyLimit, now: this._now,
    });
    // Says whether an `agent_start_speech` begins a new request or continues the one before. The `isNewTurn` the
    // server sends cannot (a repeated command arrives as `false`), so the per-turn resets below follow this instead.
    this._turnBoundary = new TurnBoundary({ now: this._now, quietMs: cfg.turnQuietMs });
    // Stops an identical tool call that keeps running with no user in the loop (see repeat-guard.js). 0, a negative number or NaN turns it off.
    this._toolRepeatLimit = Math.max(0, cfg.toolRepeatLimit ?? 30) || 0;
    this._repeatGuard = new RepeatGuard(this._now);
  }

  // ─────────────────────────── connect ───────────────────────────

  /**
   * Run the full connect machine (steps 0–11) and resolve when the session is
   * live (greeting will play). Rejects with a {@link KalturaError} on any step
   * failure/timeout. Emits `disclosure` before any user turn. A `disconnect()`
   * while connect() is still in flight settles it at once with `connect_failed`:
   * every pending wait is canceled, including the media handshake request and a
   * cold reconnect's capacity wait, and any answer that lands late is released.
   * @returns {Promise<void>}
   * @throws {KalturaError} `invalid_state` unless the state is `idle` or `disconnected`, or when the
   *   session has no token (`disconnect()` clears it: call `setToken()` before connecting again).
   */
  async connect() {
    if (this.state !== 'idle' && this.state !== 'disconnected') {
      throw new KalturaError({ type: 'about:blank', title: 'connect() not allowed in this state', code: 'invalid_state', detail: `connect() called in state "${this.state}". It runs from "idle" or "disconnected". From "error", call disconnect() first.` });
    }
    if (!this._token) throw noTokenErr();
    this._setState('preparing');
    this._tapToTalkMode = null;   // a new connect() starts from the agent's configured mode
    this._recoverCount = { asr: 0, stv: 0 };
    this._wireUnload();
    this._timings = {}; this._timingsT0 = this._clock();
    // Step 0 — mic (no camera), started here and NOT awaited: the permission prompt and the
    // device open run alongside the socket handshake. If the stream lands before _connectAsr
    // it is added as a real track; otherwise _connectAsr negotiates the same trackless
    // sendonly slot deferred mode uses and _attachMic() replaceTrack()s into it. A failed
    // acquire is one `warning` (with a mic error code), never a connect() failure: typed turns work with
    // no mic and startMic() retries. Skipped whole in deferred mode (startMic() acquires).
    if (this._micStartMode !== 'deferred') { this._startMicInBackground(); this._mark('micRequested'); }

    // A prepare() already did steps 1 to 3 (or is still doing them). Use it when it worked;
    // when it failed or expired, fall through to a fresh handshake.
    let prep = this._prep;
    if (prep) {
      await prep.done.catch(() => { /* a failed prepare cleared itself: connect fresh */ });
      if (/** @type {string} */ (this.state) !== 'preparing') {
        const aborted = connectAbortedErr();
        /** @type {any} */ (aborted).timings = this._finishTimings(false);
        throw aborted;
      }
      if (this._prep !== prep || !prep.ready) prep = null;
      // TURN credentials from the prepared socket that are about to expire: get new ones on a fresh socket.
      if (prep && this._takeTurnRefresh()) { this._dropPrepared(); prep = null; }
    }
    const overall = deadline(this._timeouts.overall);

    this._setState('connecting');
    try {
      let socket;
      if (prep) {
        this._prep = null;
        clearTimeout(prep.idleTimer);
        socket = prep.socket;
        this._roomId = prep.roomId;
      } else {
        this._roomId = randId(12);
        socket = this._socketFactory(this._cmUrl, this._socketOptions());
        this._socket = socket;
        this._wireSocket(socket);
      }
      if (prep) {
        // Steps 1 to 3 are done: report them as of now (the app listens from connect()).
        this._clientConfig = prep.cc;
        this._turnMonitor.configReady(prep.cc);
        this._mark('socketOpen'); this._mark('serverConnected'); this._mark('joinComplete');
        this.emit('streamReady', { finalUrl: prep.onConn?.finalUrl, agentName: prep.onConn?.agentName, hostName: prep.onConn?.hostName });
      } else {
        await this._handshake(socket, this._roomId, overall);
      }

      // Step 4/5 — capacity-aware session create.
      await this._createSessionWithCapacity(socket, overall);
      // Steps 6/7/9/10 — agent + permissions + ASR + STV (mode-aware).
      await this._runConnectSequence(socket, overall);
      // EU AI Act Art. 50: inform the user they're talking to an AI BEFORE any avatar
      // speech. Disclosure fires here, ahead of approve() (which starts the greeting).
      // Synthetic-media provenance (EU AI Act Art. 50(2)/50(4), CA SB 1001 bot disclosure,
      // FTC impersonation): the disclosure is queryable any time via getDisclosure(), not just
      // at this one-shot event, and marks the output as AI-generated + the voice as synthetic.
      this._disclosure = {
        type: 'disclosure', disclosureText: this._disclosureText, firedAt: new Date().toISOString(),
        synthetic: true, provenance: { generatedBy: 'ai-avatar', voice: 'synthetic', sessionId: this._sessionId || null },
        scope: 'conversation (entitlement ON)',
      };
      this.emit('disclosure', this._disclosure);
      // Step 11 — approve (starts the greeting). If an ack is required (regulated
      // deployments / biometric-consent jurisdictions), `_approve()` holds it until
      // acknowledgeDisclosure() instead of emitting.
      this._approve(socket);
      this._mark('approved');
      if (this._isEnding()) throw connectAbortedErr();
      this._setState('connected');
      this._recheckMedia();
      this._mark('connected');
      this._finishTimings();
      this._wireNetwork();
      this._wireLifecycle();
      this._touchActivity();   // HIPAA auto-logoff: start the idle clock
      this._startStatsBeacon();
      this._audit('session.connect', 'success', { kind: 'conversation', entitlementEnforced: this._entitlementEnforced, action: this.mode });
      this._maybeSendKickoff();   // held by speak() until the opening turn ends; no-op when disclosure is pending
    } catch (err) {
      // A disconnect() that cancelled this connect has already torn down and settled on 'disconnected'.
      const st = /** @type {string} */ (this.state);
      if (st !== 'disconnected' && st !== 'disconnecting') {
        this._setState('error');
        this._teardownTransports();
      }
      const out = err instanceof KalturaError ? err : new KalturaError({ type: 'about:blank', title: 'connect failed', code: 'connect_failed', detail: String(err && err.message || err), phase: 'connect' });
      /** @type {any} */ (out).timings = this._finishTimings(false);
      // A handshake that never answered is the one failure a filtered network causes. Say which it is.
      if (st !== 'disconnected' && st !== 'disconnecting' && out.code === 'timeout' && out.phase === 'serverConnect') out.network = await this._diagnoseNetwork();
      throw out;
    }
  }

  /** Why the handshake got no answer. `checkNetwork` never rejects. */
  _diagnoseNetwork() {
    return checkNetwork({ urls: [this._cmUrl], fetch: this._fetch, region: this._region });
  }

  /**
   * Steps 1 to 3: server handshake, join, wait for the join ack. Shared by `connect()` and `prepare()`.
   * @param {any} socket @param {string} room @param {{expired:()=>boolean}} overall
   */
  async _handshake(socket, room, overall) {
    // Step 1 — server handshake. Signaling only, no video track yet — see the
    // class doc above for why this isn't the event to gate a loading UI on.
    const onConn = await this._await(socket, 'onServerConnected', this._timeouts.serverConnect, 'ConnectionTimeout', overall);
    this._mark('serverConnected');
    // `prepare()` has no listener-ready connect() yet: it keeps `onConn` and connect() emits `streamReady`.
    // Only the streamReady fields are kept: the reply also carries TURN credentials.
    const ready = { finalUrl: onConn?.finalUrl, agentName: onConn?.agentName, hostName: onConn?.hostName };
    if (!this._prep) this.emit('streamReady', ready);

    // Step 2 — join.
    socket.emit('join', buildJoin({ room, ks: this._token, threadId: this._threadId, entryId: this._entryId, contextId: this._contextId, contextType: this._contextType, userAgent: ua(), isMobile: false, requestVars: this._requestVars, capabilities: this._capabilities }));

    // Step 3 — clientConfiguration AND joinComplete (both required).
    const [cc] = await Promise.all([
      this._await(socket, 'clientConfiguration', this._timeouts.joinRoom, 'JoinRoomTimeout', overall),
      this._await(socket, 'joinComplete', this._timeouts.joinComplete, 'JoinRoomTimeout', overall),
    ]);
    const c = cc?.clientConfiguration || cc;
    this._clientConfig = withoutTurn(c);
    this._turnMonitor.configReady(this._clientConfig);
    this._mark('joinComplete');
    return ready;
  }

  /**
   * Do the socket handshake ahead of `connect()`: open the socket, join, wait for the join ack.
   * Call it when the user is likely to start soon (page load, hover over the start button), then
   * call `connect()` on the click, which skips those steps. It never asks for the microphone and
   * never creates an avatar session. Idempotent. Does nothing while a connect is running or after
   * one finished. A prepared socket that `connect()` has not used within `timeouts.prepareIdle`
   * (60 s) is closed with warning `prepare_expired`, and a later `connect()` starts fresh.
   * Set `threadId`, `requestVars`, `contextId` and the other join inputs before calling it: the
   * join is sent now. Rejects with the same errors as `connect()` for steps 1 to 3.
   * @returns {Promise<void>}
   */
  prepare() {
    if (this._prep) return this._prep.done;
    if (this.state !== 'idle' && this.state !== 'disconnected') return Promise.resolve();
    if (!this._token) return Promise.reject(noTokenErr());
    const roomId = randId(12);
    const socket = this._socketFactory(this._cmUrl, this._socketOptions());
    this._socket = socket;
    this._wireSocket(socket);
    const overall = deadline(this._timeouts.overall);
    /** @type {NonNullable<typeof this._prep>} */
    const prep = { socket, roomId, onConn: null, cc: null, ready: false, idleTimer: null, done: Promise.resolve() };
    this._prep = prep;
    prep.done = (async () => {
      try {
        prep.onConn = await this._handshake(socket, roomId, overall);
        prep.cc = this._clientConfig;
        if (this._prep !== prep) throw connectAbortedErr();   // dropped while waiting
        prep.ready = true;
        const t = setTimeout(() => this._dropPrepared('prepare_expired'), this._timeouts.prepareIdle);
        t.unref?.();
        prep.idleTimer = t;
      } catch (err) {
        if (this._prep === prep) this._dropPrepared();
        throw err;
      }
    })();
    prep.done.catch(() => { /* the caller of prepare() or connect() observes it */ });
    return prep.done;
  }

  /**
   * Close a prepared socket nobody used. Safe to call twice. @param {string} [warnCode] emitted as a `warning` when set
   */
  _dropPrepared(warnCode) {
    const prep = this._prep;
    if (!prep) return;
    this._prep = null;
    clearTimeout(prep.idleTimer);
    try { this._unwireSocket(prep.socket); prep.socket.disconnect?.(); } catch { /* already closed */ }
    for (const cancel of [...this._pendingAwaits]) cancel();
    this._pendingAwaits.clear();
    if (this._socket === prep.socket) this._socket = null;
    this._clientConfig = null;
    this._serverTurn = null;   // the credentials came with this socket; the next connect() gets its own
    if (warnCode) this.emit('warning', { code: warnCode, message: 'The prepared connection was not used in time and was closed. connect() starts a new one.' });
  }

  /**
   * Phase times of the current or last `connect()`, in ms from the start of that call. A phase
   * the connect has not reached yet is absent. Empty before the first `connect()`.
   * @returns {import('../core/errors.js').ConnectTimings}
   */
  get timings() { return { ...(this._timings || this._lastTimings || {}) }; }

  /**
   * Why the media peers are or are not connected, for a log or a support ticket. Per channel
   * (`asr` is the microphone uplink, `stv` the avatar downlink): the peer states, candidates
   * gathered by type, STUN/TURN error codes, the selected path type (`relay`, `srflx`, `host`),
   * and a `cause` with a plain-words `hint`. Holds no IP address, port or credential, so it is
   * safe to attach to a bug report. A channel with no peer yet is `null`. Read-only. Never rejects.
   * @returns {Promise<{asr: import('./ice-diagnostics.js').IceReport|null, stv: import('./ice-diagnostics.js').IceReport|null}>}
   */
  async getIceReport() {
    const [asr, stv] = await Promise.all([this._ice.asr?.report() ?? null, this._ice.stv?.report() ?? null]);
    return { asr, stv };
  }

  /**
   * A content-free record of this session for a bug report: state, language settings, connect
   * timings, warning counts, the last 200 events and the ICE report. It holds no speech, names,
   * URLs, tokens or tool arguments. Read-only. Never rejects. Format it with `formatDiagnostics`.
   * @returns {Promise<import('./diagnostics.js').SessionDiagnostics>}
   */
  async diagnostics() {
    const cc = this._clientConfig;
    return {
      schemaVersion: 1,
      session: { state: String(this.state), mode: this.mode ?? null, paused: !!this.paused },
      config: cc ? {
        ...(typeof cc.languageCode === 'string' ? { languageCode: cc.languageCode } : {}),
        ...(cc.asr && typeof cc.asr === 'object' ? { asr: { language: typeof cc.asr.language === 'string' ? cc.asr.language : undefined, provider: typeof cc.asr.provider === 'string' ? cc.asr.provider : undefined } } : {}),
        ...(typeof cc.isTapToTalk === 'boolean' ? { isTapToTalk: cc.isTapToTalk } : {}),
      } : null,
      connectTimings: this.timings,
      warnings: this._diagnostics.warningCounts(),
      events: this._diagnostics.events(),
      ice: await this.getIceReport(),
    };
  }

  /** The typed error for a peer that never connected. @param {'asr'|'stv'} channel */
  _iceFailedError(channel) {
    const ice = this._ice[channel]?.snapshot();
    const what = channel === 'stv' ? 'avatar video and voice' : 'microphone';
    return new KalturaError({
      type: 'https://docs.kaltura.com/agentic/errors/ice_failed', title: 'ICE failed', code: 'ice_failed', phase: 'ice', retryable: true,
      detail: `The ${what} connection could not be established${ice ? ` (${ice.cause}). ${ice.hint}` : '.'}`,
      ...(ice && { ice }),
    });
  }

  /** The server's TURN entry while it is usable (not expired, not refused), else `null`. */
  _usableServerTurn() {
    const st = this._serverTurn;
    return st && !st.bad && !(st.expiresAt != null && st.expiresAt <= this._now()) ? st.entry : null;
  }

  /**
   * The ICE servers for a new peer: the server's TURN entry while it is usable, then the configured
   * entry unless the relay refused it. Warns once when there is none at all.
   * @returns {RTCIceServer[]}
   */
  _iceServers() {
    const list = iceServersFor({ server: this._usableServerTurn(), turnServerUrl: this._turnServerUrl, turnCredentials: this._turnCredentials, fallbackRefused: this._fallbackBad });
    if (!list.length) {
      this._warnOnce('no-turn', 'No TURN server: no turnServerUrl was given and the server sent no usable TURN entry. Avatar video needs a relay on most networks.', '[turn] ');
    }
    return list;
  }

  /**
   * A new peer for `channel`. Server data can't break it: if the browser refuses the list, the
   * entry it refuses is set aside (the server's or the configured one) and the peer is built with
   * the other. A TURN URL only one entry uses that answers 401 sets that entry aside for later peers.
   * @param {'asr'|'stv'} channel
   */
  _newPeer(channel) {
    let servers = this._iceServers();
    const fallback = iceServersFor({ turnServerUrl: this._turnServerUrl, turnCredentials: this._turnCredentials });
    const st = this._serverTurn;
    const server = this._usableServerTurn();
    let pc;
    try {
      pc = createPeerConnection(this._RTC, iceConfig(channel, servers, this._isFirefox));
    } catch (err) {
      const s0 = servers[0];
      // No server entry in the list: nothing to set aside.
      if (!st || !server || !s0 || s0.username !== server.username || s0.credential !== server.credential) throw err;
      const tryBuild = (/** @type {RTCIceServer[]} */ list) => { try { return createPeerConnection(this._RTC, iceConfig(channel, list, this._isFirefox)); } catch { return null; } };
      const serverOnly = iceServersFor({ server, turnServerUrl: this._turnServerUrl, turnCredentials: this._turnCredentials, fallbackRefused: true });
      if (fallback.length && (pc = tryBuild(fallback))) {
        st.bad = true;
        servers = fallback;
        this._warnOnce('turn-server-entry', 'This browser refused the TURN entry the server sent. Using the configured TURN entry only.', '[turn] ');
      } else if (fallback.length && (pc = tryBuild(serverOnly))) {
        this._fallbackBad = true;
        servers = serverOnly;
        this._warnOnce('turn-configured-entry', 'This browser refused the configured TURN entry (turnServerUrl). Using the TURN entry the server sent only.', '[turn] ');
      } else if (fallback.length) {
        throw err;
      } else {
        st.bad = true;
        servers = [];
        this._warnOnce('turn-server-entry', 'This browser refused the TURN entry the server sent, and no turnServerUrl is set: no TURN server is left.', '[turn] ');
        pc = createPeerConnection(this._RTC, iceConfig(channel, servers, this._isFirefox));
      }
    }
    this._peerServers.set(pc, servers);
    pc.addEventListener?.('icecandidateerror', (/** @type {any} */ e) => {
      const cur = this._serverTurn;
      if (Number(e?.errorCode) !== 401 || !cur || cur.bad) return;
      const configured = iceServersFor({ turnServerUrl: this._turnServerUrl, turnCredentials: this._turnCredentials })[0] || null;
      const owner = turnErrorOwner(this._peerServers.get(pc) || [], cur.entry, /** @type {any} */ (configured), e?.url);
      if (owner === 'server') {
        cur.bad = true;
        this._warnOnce('turn-server-401', configured
          ? 'The relay refused the TURN credentials the server sent. New connections use the configured TURN entry only.'
          : 'The relay refused the TURN credentials the server sent, and no turnServerUrl is set: new connections have no TURN server.', '[turn] ');
      } else if (owner === 'configured' && !this._fallbackBad) {
        this._fallbackBad = true;
        this._warnOnce('turn-configured-401', 'The relay refused the configured TURN credentials. New connections use the TURN entry the server sent only.', '[turn] ');
      }
    });
    return pc;
  }

  /**
   * Look for TURN credentials in one inbound message. Session setup events: at `payload.turn` or one
   * level deeper (`payload.<key>.turn`). TURN events (`turnCredentials`, `iceServers`, ...): at
   * `payload.turn` or the whole payload. Other events carry conversation content, so they are never
   * read. Never throws, never logs: a bad message must not block the regular listeners.
   * @param {any} socket @param {string} event @param {any} payload
   */
  _harvestTurn(socket, event, payload) {
    try {
      if (socket !== this._socket) return;
      const setup = TURN_SETUP_EVENTS.has(event);
      const turnEvent = !setup && TURN_EVENT_RE.test(String(event));
      if (!setup && !turnEvent) return;
      let raw = payload && typeof payload === 'object' && payload.turn != null ? payload.turn : null;
      if (raw == null && setup && payload && typeof payload === 'object') {
        for (const k of Object.keys(payload)) {
          const v = payload[k];
          if (v && typeof v === 'object' && !Array.isArray(v) && v.turn != null) { raw = v.turn; break; }
        }
      }
      if (raw == null && turnEvent) raw = payload;
      if (raw == null) return;
      const { entry: got, expiresAt, ttlSec } = normalizeServerTurn(raw, this._now());
      if (!got) return;
      const cur = this._serverTurn?.entry;
      // New credentials with no host keep the host of the earlier set.
      const entry = !got.urls.length && cur?.urls.length ? { ...got, urls: cur.urls } : got;
      if (cur && cur.username === entry.username && cur.credential === entry.credential && cur.urls.join() === entry.urls.join()) return;
      this._serverTurn = { entry, expiresAt, ttlSec, bad: false, refreshUsed: false };
      this._applyTurnToPeers();
    } catch { /* ignore: the configured TURN entry still applies */ }
  }

  /**
   * New server TURN credentials while peers exist: give them to each peer, then recover any peer
   * that is down. A peer gathers with the new servers from its next ICE restart only, so a 401
   * until then counts against the servers it had.
   */
  _applyTurnToPeers() {
    if (!this._pcAsr && !this._pcStv) return;
    const iceServers = this._iceServers();
    for (const pc of [this._pcAsr, this._pcStv]) {
      if (!pc || typeof pc.setConfiguration !== 'function') continue;
      try {
        const cfg = pc.getConfiguration?.() || {};
        if (sameIceServers(cfg.iceServers, iceServers)) continue;
        try { pc.setConfiguration({ ...cfg, iceServers }); } catch { pc.setConfiguration({ ...cfg, iceServers: withoutTurnQuery(iceServers) }); }
        this._peerNextServers.set(pc, iceServers);
      } catch { /* the peer keeps its servers: the recovery path still covers it */ }
    }
    if (this.state === 'connected') this._recheckMedia();
  }

  /**
   * True once per credential set when the server's TURN credentials expire within the margin, so
   * the caller rebuilds on a fresh socket first. False when the expiry is unknown or the TTL is
   * too short for the check to help.
   */
  _takeTurnRefresh() {
    const st = this._serverTurn;
    if (!st || st.bad || st.refreshUsed || st.expiresAt == null || st.ttlSec == null || st.ttlSec <= TURN_REFRESH_MIN_TTL_S) return false;
    if (st.expiresAt - this._now() >= TURN_REFRESH_MARGIN_MS) return false;
    // Caller credentials for another host leave the server entry out of new peers: a fresh socket would change nothing.
    const e = st.entry;
    if (!iceServersFor({ server: e, turnServerUrl: this._turnServerUrl, turnCredentials: this._turnCredentials, fallbackRefused: this._fallbackBad })
      .some((s) => s.username === e.username && s.credential === e.credential)) return false;
    st.refreshUsed = true;
    return true;
  }

  /** Record a connect phase once, as ms since `connect()` began. No-op outside the first connect. @param {string} phase */
  _mark(phase) {
    if (this._timings && !(phase in this._timings)) this._timings[phase] = Math.max(0, Math.round(this._clock() - this._timingsT0));
  }

  /** Close the timing window. Emits `connectTimings` on success. @param {boolean} [ok] @returns {Record<string, number>} */
  _finishTimings(ok = true) {
    const t = { ...(this._timings || {}) };
    this._timings = null;
    this._lastTimings = t;
    if (ok) this.emit('connectTimings', t);
    return t;
  }

  // ─────────────────────────── capacity (step 4/5) ───────────────────────────

  /**
   * Steps 4–5 with capacity awareness: emits `stvNewSession` right away (many
   * agents never send `availabilityResult`, so waiting on it first just adds dead
   * time), while polling `checkAvailability` in parallel so a capacity-aware
   * server can still emit `capacityChanged` and gate retries. Never reconnects
   * (stickiness). On `throwToNoAgent`/`throwToExceededTier` the socket closes,
   * surfaced as a retryable/fatal error.
   * @param {any} socket @param {{expired:()=>boolean}} overall
   */
  async _createSessionWithCapacity(socket, overall) {
    return new Promise((resolve, reject) => {
      let requested = false, settled = false;
      const cleanup = () => {
        clearInterval(guard);
        this._pendingAwaits.delete(cancel);
        if (this._optimistic) { clearTimeout(this._optimistic); this._optimistic = null; }
        socket.off?.('stvNewSession', onSession); socket.off?.('availabilityResult', onAvail);
        socket.off?.('throwToNoAgent', onNoAgent); socket.off?.('throwToExceededTier', onTier);
        if (this._capacityTimer) { clearTimeout(this._capacityTimer); this._capacityTimer = null; }
      };
      const finish = (fn, arg) => { if (!settled) { settled = true; cleanup(); fn(arg); } };
      // Teardown (disconnect(), the other lane failing) rejects this wait at once, like `_await`
      // does for a plain socket wait: the listeners below go with it, so no `stvNewSession`
      // could ever answer, and nothing keeps polling `checkAvailability` on a dead session.
      const cancel = (err = connectAbortedErr()) => finish(reject, err);
      this._pendingAwaits.add(cancel);
      const create = () => { if (requested) return; requested = true; socket.emit('stvNewSession', buildStvNewSession(this._roomId)); };
      const poll = () => { if (!settled) socket.emit('checkAvailability', {}); };   // capacity query, independent of create()
      const onSession = (p) => {
        this._mark('stvNewSessionReply');
        if (isAudioMode(p)) {
          this.mode = 'audio'; this._sessionId = null; this._webrtcUrl = null;
          // No STV session is coming — 'videoMetadata' will never fire, so tell
          // a loading UI right now instead of leaving it to guess a timeout.
          this.emit('mediaReady', { mode: 'audio' });
          return finish(resolve);
        }
        this._sessionId = p.session_id;
        this._webrtcUrl = whepUrl(p.webrtc_url, this._srsBaseUrl, p.session_id);
        finish(resolve);
      };
      const onAvail = (p) => {
        this.emit('capacityChanged', { available: !!p?.available, details: p?.details });
        if (p && p.available) create();
        else {
          // ±15% jitter at consumption (schedule itself stays exact — see wire.test.js) so
          // concurrently-waiting clients don't all re-poll in lockstep.
          const base = CAPACITY_BACKOFF[Math.min(this._capacityPolls++, CAPACITY_BACKOFF.length - 1)];
          const wait = base * (0.85 + Math.random() * 0.3);
          this._capacityTimer = setTimeout(poll, wait * 1000);
        }
      };
      const onNoAgent = () => finish(reject, fatal('throwToNoAgent'));
      const onTier = () => finish(reject, fatal('throwToExceededTier'));
      socket.on('stvNewSession', onSession);
      socket.on('availabilityResult', onAvail);
      socket.on('throwToNoAgent', onNoAgent);
      socket.on('throwToExceededTier', onTier);
      // Emit stvNewSession right away (the server answers it directly; many agents
      // never send availabilityResult, so capacity-poll-FIRST just adds dead time
      // and risks the overall deadline). `throwToNoAgent` still handles real
      // capacity exhaustion below. Also poll checkAvailability in parallel so a
      // capacity-aware server can still gate via availabilityResult if it chooses.
      create();
      poll();
      /** @type {ReturnType<typeof setInterval>} */
      const guard = setInterval(() => { if (overall.expired()) finish(reject, timeoutErr('ConnectTimeout', 'connect')); }, 250);
      guard.unref?.();
    });
  }

  /** Steps 6 & 7. @param {any} socket @param {{expired:()=>boolean}} overall */
  async _waitAgentAndPermissions(socket, overall) {
    await this._await(socket, 'showAgent', this._timeouts.agent, 'AgentResponseTimeout', overall);
    await this._await(socket, 'askPermissions', this._timeouts.agent, 'AgentResponseTimeout', overall);
  }

  /**
   * Steps 6/7/9/10, two lanes in parallel (mode-aware):
   *   lane A: agent + permissions → ASR uplink
   *   lane B: STV WHEP subscribe → video playable   (video modes only)
   * Lane B needs only the `stvNewSession` reply, which the caller already has, so it
   * starts at once instead of waiting behind the agent and the ASR handshake. The
   * caller approves only after BOTH lanes settle, which keeps the greeting-clip fix.
   * The first lane to fail rejects this method at once; the other lane's eventual
   * rejection is observed (never an unhandled rejection) and its peer is closed by the
   * caller's teardown. Shared by connect(), _coldReconnect(), and resume().
   * @param {any} socket @param {{expired:()=>boolean}} overall @param {{skipAgentWait?:boolean}} [opts]
   */
  async _runConnectSequence(socket, overall, opts = {}) {
    const stv = this.mode !== 'audio' ? this._subscribeStv(overall) : Promise.resolve();
    const asr = (async () => {
      if (!opts.skipAgentWait) await this._waitAgentAndPermissions(socket, overall);
      await this._connectAsr(socket, overall);
    })();
    stv.catch(() => { /* loser of a failed connect: observed, surfaced via Promise.all */ });
    asr.catch(() => { /* same */ });
    await Promise.all([stv, asr]);
  }

  // ─────────────────────────── ASR uplink (step 9) ───────────────────────────

  /** @param {any} socket @param {{expired:()=>boolean}} [overall] */
  async _connectAsr(socket, overall) {
    socket.emit('asr-webrtc-init', { sessionId: socket.id });
    await this._await(socket, 'asr-webrtc-ready', this._timeouts.asr, 'ASRConnectionFailed', overall, 'asr-webrtc-error');
    const pc = this._newPeer('asr');
    this._pcAsr = pc;
    this._ice.asr = new IceTrace('asr', pc, this._now);
    pc.oniceconnectionstatechange = () => { this.emit('connectivityChanged', { channel: 'asr', state: pc.iceConnectionState }); this._onIceStateChange('asr', pc); };
    pc.onicecandidate = (e) => { if (e.candidate) socket.emit('asr-webrtc-ice-candidate', { candidate: e.candidate }); };
    pc.onconnectionstatechange = () => this._onPeerState('asr', pc);
    this._armIceNewWatchdog('asr', pc);
    // One listener per live peer: a resume() that reuses the socket re-runs this step, and a
    // listener left bound to the previous (closed) peer would reject every later candidate.
    if (this._onAsrIceCandidate) socket.off?.('asr-ice-candidate', this._onAsrIceCandidate);
    this._onAsrIceCandidate = (c) => { try { pc.addIceCandidate(c)?.catch?.(() => { /* non-fatal */ }); } catch { /* non-fatal */ } };
    socket.on('asr-ice-candidate', this._onAsrIceCandidate);
    if (this._micStream) {
      for (const track of this._micStream.getAudioTracks()) this._asrAudioSender = pc.addTrack(track, this._micStream);
    } else {
      // Deferred mic (micStartMode:'deferred'): negotiate a sendonly audio slot with no
      // track — the offer/answer handshake stays byte-identical to the tracked path, and
      // startMic() attaches the real track later via replaceTrack() with no renegotiation.
      this._asrAudioSender = pc.addTransceiver('audio', { direction: 'sendonly' })?.sender || null;
    }
    if (this._maxAsrBitrateKbps != null) await this._applyAsrBitrate(this._maxAsrBitrateKbps);
    const offer = await this._cancelable(pc.createOffer());
    await this._cancelable(pc.setLocalDescription(offer));
    socket.emit('asr-webrtc-offer', { offer, is_reconnect: false });
    const ans = await this._await(socket, 'asr-webrtc-answer', this._timeouts.asr, 'ASRConnectionFailed', overall, 'asr-webrtc-error');
    await this._cancelable(pc.setRemoteDescription(ans.answer));
    this._mark('asrReady');
  }

  // ─────────────────────────── STV downlink (step 10) ───────────────────────────

  /**
   * WHEP subscribe, then resolve when the first video frame is painted (greeting-clip fix).
   * `overall` is the connect() deadline: a WHEP answer that lands after it has passed
   * is rejected as `ConnectTimeout`, same rule as every socket wait in `_await`.
   * The `timeouts.firstFrame` cap starts when the answer is applied, so a slow WHEP POST
   * never eats it. With no frame at the cap the stream is re-subscribed once (`attempt` 0);
   * a second miss resolves with warning `media_no_video` and `mediaReady {degraded:true}`, unless the peer's ICE never connected: that rejects with `ice_failed`.
   * @param {{expired:()=>boolean}} [overall] @param {number} [attempt] 0 for the first subscribe, 1 for the re-subscribe
   */
  async _connectStv(overall, attempt = 0) {
    const pc = this._newPeer('stv');
    if (this._pcStv) {   // never orphan a peer that is still installed, nor its subscription, nor its first-frame wait
      this._cancelStvPlayable?.();
      this._closePeer(this._pcStv);
      this._releaseCurrentWhep();
    }
    this._pcStv = pc;
    this._ice.stv = new IceTrace('stv', pc, this._now);
    const videoTransceiver = pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });
    this._applyVideoCodecPreference(videoTransceiver);
    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') { this._mark('iceConnectedStv'); iceUpNow(); }
      this.emit('connectivityChanged', { channel: 'stv', state: pc.iceConnectionState });
      if (pc.iceConnectionState === 'failed' && pc === this._pcStv) iceFailNow();   // no point waiting out the first-frame cap
      this._onIceStateChange('stv', pc);
    };
    pc.onconnectionstatechange = () => this._onPeerState('stv', pc);
    this._armIceNewWatchdog('stv', pc);

    let cancelPlayable = () => {};
    let startCap = () => {};
    let iceFailNow = () => {};
    let iceUpNow = () => {};
    // Exposed on `this` so _teardownTransports() can reach it — disconnect()/_endWith() called
    // mid-connect (after this point, before `await playable` below resolves) closes _pcStv but
    // otherwise has no handle into this closure's pending timers.
    const myCancel = () => cancelPlayable();
    this._cancelStvPlayable = myCancel;
    const releaseHandle = () => { if (this._cancelStvPlayable === myCancel) this._cancelStvPlayable = null; };   // a newer subscribe owns the handle now
    /** Resolves `true` when the video is ready, `false` when the cap passed with no frame (first attempt only), `'ice'` when the peer never connected on the re-subscribe, `undefined` when cancelled. @type {Promise<boolean|'ice'|undefined>} */
    const playable = new Promise((resolve) => {
      let done = false;
      let videoMetadataSent = false;
      let mediaReadySent = false;
      let trackSeen = false;
      let frameGated = false;     // the first-frame callback decides readiness, not canplay + settle
      let frameId = null;
      /** @type {any} */ let frameEl = null;
      /** @type {Set<any>} */ const timers = new Set();
      const arm = (fn, ms) => { const id = setTimeout(fn, ms); timers.add(id); id.unref?.(); return id; };
      // Guaranteed exactly once per connect, unlike 'videoMetadata': falls back to
      // whatever dimensions are known (possibly 0) if the decoder never fires
      // 'loadedmetadata' before canplay/hard-cap settle, or if there's no videoEl at all.
      const emitMediaReady = (v, degraded = false) => {
        if (mediaReadySent) return;
        mediaReadySent = true;
        this._mark('mediaReady');
        this.emit('mediaReady', { mode: 'video', videoWidth: v?.videoWidth || 0, videoHeight: v?.videoHeight || 0, ...(degraded ? { degraded: true } : {}) });
      };
      const cancelFrame = () => { if (frameId != null) { try { frameEl?.cancelVideoFrameCallback?.(frameId); } catch { /* element gone */ } frameId = null; } };
      const emitVideoMetadata = (v) => {
        if (videoMetadataSent) return;
        videoMetadataSent = true;
        this.emit('videoMetadata', { videoWidth: v.videoWidth, videoHeight: v.videoHeight });
        if (!frameGated) emitMediaReady(v);   // a gated session reports mediaReady at the first frame
      };
      // Readiness listeners on the video element, removed on finish/cancel so a swapped or
      // torn-down element never keeps a stale closure alive (one listener per event max).
      /** @type {Array<{ el: any, ev: string, fn: () => void }>} */ const listeners = [];
      const listen = (el, ev, fn) => { if (listeners.some((l) => l.el === el && l.ev === ev)) return; listeners.push({ el, ev, fn }); el.addEventListener(ev, fn, { once: true }); };
      const unlisten = () => { for (const l of listeners) l.el.removeEventListener?.(l.ev, l.fn); listeners.length = 0; };
      const finish = () => { for (const id of timers) clearTimeout(id); timers.clear(); unlisten(); cancelFrame(); emitMediaReady(this._avatarMedia.videoEl); resolve(true); };
      // Jitter settle for the paths with no frame callback. It waits for ICE: a track exists as soon
      // as the answer is applied, long before any media can flow. The cap fails a peer that never connects.
      let settleMs = null;
      const settle = (ms = 300) => {
        if (done) return;
        if (!ICE_UP.has(pc.iceConnectionState)) { settleMs = ms; return; }
        done = true; arm(finish, ms);
      };
      iceUpNow = () => { if (settleMs != null) { const ms = settleMs; settleMs = null; settle(ms); } };
      // First painted frame with a real size: the earliest moment a user sees the avatar.
      const watchFrame = (v) => {
        if (frameId != null) return;
        frameEl = v;
        const onFrame = (_now, meta) => {
          frameId = null;
          if (done) return;
          if ((meta?.width ?? v.videoWidth) > 0) {
            this._mark('firstFrame');
            emitVideoMetadata(v);
            done = true;
            finish();
          } else frameId = v.requestVideoFrameCallback(onFrame);
        };
        frameId = v.requestVideoFrameCallback(onFrame);
      };
      // The no-frame cap. The path without a frame callback keeps the old behaviour (settle).
      // A peer whose ICE never connected has no media at all (the avatar's voice rides the same peer),
      // so it is not a "slow first frame": the first try re-subscribes, the second fails with `ice_failed`.
      iceFailNow = () => {
        if (done) return;
        done = true;
        for (const id of timers) clearTimeout(id);
        timers.clear(); unlisten(); cancelFrame();
        resolve(attempt === 0 ? false : 'ice');
      };
      startCap = () => arm(() => {
        if (done) return;
        if (!ICE_UP.has(pc.iceConnectionState)) { iceFailNow(); return; }
        const v = this._avatarMedia.videoEl;
        if (!(frameGated && v && !(v.videoWidth > 0))) { settle(); return; }
        done = true;
        for (const id of timers) clearTimeout(id);
        timers.clear(); unlisten(); cancelFrame();
        if (attempt === 0) { resolve(false); return; }
        this.emit('warning', { code: 'media_no_video', message: 'No video frame arrived after a re-subscribe. The conversation continues with audio.' });
        emitMediaReady(v, true);
        resolve(true);
      }, this._timeouts.firstFrame);
      // If the WHEP handshake itself fails (thrown below, before `await playable`), or the
      // session tears down mid-connect (disconnect()/_endWith() via _teardownTransports(),
      // through `this._cancelStvPlayable` above), the hard-cap timer would otherwise survive
      // up to 6s and fire mediaReady on an already-failed/disconnected session — cancel it
      // instead. Also resolves `playable` itself (never emitting mediaReady, since
      // mediaReadySent is now true) so `await playable` below can't hang forever waiting on
      // a track/timer that will never come from a peer connection teardown already closed.
      cancelPlayable = () => { done = true; mediaReadySent = true; for (const id of timers) clearTimeout(id); timers.clear(); unlisten(); cancelFrame(); resolve(undefined); };
      const onTrack = (e) => {
        if (!trackSeen) { trackSeen = true; this._mark('firstTrack'); }
        try {
          this._avatarMedia.attach(e.track, e.streams);
        } catch (err) {
          const kind = e.track?.kind ?? null;
          this.emit('warning', { code: 'media_attach_failed', message: `The avatar's ${kind || 'media'} track could not be attached to the media element. Listen for 'track' or read session.avatarStream to render it yourself.`, kind, detail: String(err?.message || err) });
        }
        this.emit('track', { track: e.track, streams: e.streams });
        const v = this._avatarMedia.videoEl;
        if (v) {
          // ontrack fires once per track (video + audio) — gate so 'videoMetadata' fires at most once.
          // A hidden tab never paints, so its frame callback would never fire: use the fallback gate there.
          // Only a first connect waits for a painted frame. An audio-only stream has none to wait for, and a
          // recovery re-subscribe keeps the canplay + settle gate (its element may be paused until the resume below).
          const hasVideo = e.track?.kind === 'video' || (e.streams?.[0]?.getVideoTracks?.().length ?? 0) > 0;
          const canWatch = hasVideo && !this._mediaRecovering.stv && typeof v.requestVideoFrameCallback === 'function' && !(typeof document !== 'undefined' && document.hidden);
          if (canWatch && !frameGated) frameGated = true;
          if (!videoMetadataSent && typeof v.addEventListener === 'function') {
            if (v.videoWidth || v.videoHeight) emitVideoMetadata(v);
            else listen(v, 'loadedmetadata', () => emitVideoMetadata(v));
          }
          if (frameGated) watchFrame(v);
          else if (v.readyState >= 3) settle(100);
          else if (typeof v.addEventListener === 'function') { listen(v, 'canplay', () => settle(100)); arm(() => { if (!done) settle(100); }, 2000); }
          else settle();
        } else settle(); // audio-only / headless: nothing to gate on
      };
      pc.ontrack = (e) => {
        if (pc !== this._pcStv) return;   // a closed/replaced peer (recovery, teardown) must not touch the live media
        this._inOntrack = true;           // a 'track' listener may call disconnect(): see _closePeer()
        try { onTrack(e); } finally { this._inOntrack = false; }
      };
    });

    try {
      const url = this._webrtcUrl;
      if (whepUrlHasPrivateIp(url)) {
        throw new KalturaError({ type: 'https://docs.kaltura.com/agentic/errors/whep_private_ip', title: 'WHEP private IP', code: 'whep_private_ip', detail: 'STV egress returned a private IP — unreachable from a browser.' });
      }
      const offer = await this._cancelable(pc.createOffer());
      await this._cancelable(pc.setLocalDescription(offer));
      // Cancelable like the negotiation steps above: a disconnect() (or the other lane failing)
      // while the subscribe is in flight has to settle connect() now, not when the network
      // does. The request is aborted too, so the server stops allocating an STV session nobody
      // will watch. If the answer still lands after the cancel (it raced the abort), the late
      // `.then` releases the session it names — that Location is never stored on `this`.
      const ac = typeof AbortController === 'function' ? new AbortController() : null;
      let canceled = false;
      this._mark('whepSent');
      const req = whepPost({ fetch: this._fetch, url, sdp: offer.sdp, signal: ac?.signal, timeoutMs: this._timeouts.whepTry, tries: this._timeouts.whepTries, backoffMs: this._timeouts.whepBackoff, overall });
      req.then(({ res: r, body: readBody }) => {
        if (!canceled) return;
        readBody().catch(() => {});   // clears the try's timer
        if (!r?.ok) return;
        const lateLoc = r.headers?.get?.('Location');
        const late = lateLoc ? whepResourceUrl(lateLoc, url) : null;
        if (late && !whepUrlHasPrivateIp(late)) this._releaseWhep(late);
      }, () => { /* aborted or failed after the cancel — nothing was allocated that we can name */ });
      const { res, body: readBody } = await this._cancelable(req, () => { canceled = true; ac?.abort(); });
      this._mark('whepAnswer');
      // The WHEP server's Location is RELATIVE: path-absolute from the media server's own
      // root ("/whep/session/{sid}/viewer/{vid}"), or "/rtc/v1/whip/?action=delete&…" in
      // the srsBaseUrl fallback form. Build the release URL from the request URL NOW (see
      // wire.js whepResourceUrl): plain URL resolution would drop the path prefix the
      // request URL carries, and the DELETE would name no viewer the server has.
      const loc = res.headers?.get?.('Location');
      const resolvedLoc = loc ? whepResourceUrl(loc, url) : null;
      // A Location on a private address is unreachable from a browser, and no DELETE may go
      // to it either, so stop before any release path below can name it.
      if (resolvedLoc && whepUrlHasPrivateIp(resolvedLoc)) {
        readBody().catch(() => {});
        throw new KalturaError({ type: 'https://docs.kaltura.com/agentic/errors/whep_private_ip', title: 'WHEP private IP', code: 'whep_private_ip', phase: 'whep', detail: 'STV WHEP Location resolved to a private IP — unreachable from a browser.' });
      }
      // Reading the body is a network wait too, bounded by the same try deadline. A cancel
      // here already has the answer's Location in hand, so release the session it names
      // before rejecting.
      const releaseNamed = () => { if (res.ok && resolvedLoc) this._releaseWhep(resolvedLoc); };
      const answerSdp = await this._cancelable(readBody().catch((err) => { releaseNamed(); throw err; }), () => { ac?.abort(); releaseNamed(); });
      // Both aborts below have to release before they throw: the server allocated an STV
      // session for the answer it just sent, and neither path ever reaches the
      // `this._whepLocation = resolvedLoc` assignment that teardown releases from.
      if (overall?.expired()) {
        // The overall deadline ran out while this POST was in flight.
        if (res.ok && resolvedLoc) this._releaseWhep(resolvedLoc);
        throw timeoutErr('ConnectTimeout', 'whep');
      }
      if (pc !== this._pcStv) {
        // The other connect lane failed (or the app disconnected) while this POST was in
        // flight: teardown already closed `pc`. The server still allocated an STV session for
        // the answer it just sent, so release it, then abort without touching session state.
        if (res.ok && resolvedLoc) this._releaseWhep(resolvedLoc);
        throw connectAbortedErr();
      }
      if (!res.ok) throw new KalturaError({ type: 'about:blank', title: 'WHEP failed', status: res.status, code: 'whep_failed', phase: 'whep', detail: whepStatusHint(res.status), body: redact(answerSdp).slice?.(0, 200) });
      this._whepLocation = resolvedLoc;
      // Cancelable: this is the call that fires `ontrack`, so a `track` listener that calls
      // disconnect() closes `pc` while this very promise is pending.
      await this._cancelable(pc.setRemoteDescription({ type: 'answer', sdp: answerSdp }));
      startCap();
    } catch (err) {
      cancelPlayable();
      releaseHandle();
      throw err;
    }
    // Cancelable like the negotiation above: a refusal (or a teardown) while the first frame is
    // awaited rejects at once, with the refusal's own error.
    let ready;
    try { ready = await this._cancelable(playable, cancelPlayable); } finally { releaseHandle(); }
    // Cancelled while waiting for the first frame: teardown or a cold rebuild closed this peer.
    // Succeeding here would report a connected session that has no media.
    if (ready === undefined || pc !== this._pcStv) throw connectAbortedErr();
    if (ready === 'ice') throw this._iceFailedError('stv');
    if (ready === false && attempt === 0) await this._resubscribeStv(overall);
  }

  /**
   * `_connectStv` plus one repair. A WHEP 404 means the server dropped the STV session, and a
   * 409 means a viewer is still attached (often the answer to a try whose reply was lost).
   * Both are fixed the same way: ask the live socket for a new STV session and subscribe
   * again, once. A second 404 or 409 is `stv_session_gone`.
   * @param {{expired:()=>boolean}} [overall] @param {number} [attempt]
   */
  async _subscribeStv(overall, attempt = 0) {
    try {
      return await this._connectStv(overall, attempt);
    } catch (err) {
      const e = /** @type {any} */ (err);
      const status = e?.code === 'whep_failed' ? e.status : undefined;
      if ((status !== 404 && status !== 409) || this._isEnding() || overall?.expired()) throw err;
      await this._recreateStvSession(overall);
      try {
        return await this._connectStv(overall, attempt);
      } catch (err2) {
        const e2 = /** @type {any} */ (err2);
        if (e2?.code === 'whep_failed' && (e2.status === 404 || e2.status === 409)) {
          throw new KalturaError({ type: 'https://docs.kaltura.com/agentic/errors/stv_session_gone', title: 'STV session gone', code: 'stv_session_gone', status: e2.status, phase: 'whep', detail: 'The avatar stream session was gone or taken, and a new one was refused as well.', retryable: true });
        }
        throw err2;
      }
    }
  }

  /**
   * Drop the current STV subscription and ask the server for a fresh STV session on the
   * live socket (no new join, no new ASR).
   * @param {{expired:()=>boolean}} [overall]
   */
  async _recreateStvSession(overall) {
    const gen = this._sessionGen;
    this._closePeer(this._pcStv); this._pcStv = null;
    await this._releaseCurrentWhep();
    if (!this._socket || this._isEnding() || gen !== this._sessionGen) throw connectAbortedErr();
    await this._createSessionWithCapacity(this._socket, overall || deadline(this._timeouts.recover));
    if (gen !== this._sessionGen || this._isEnding()) throw connectAbortedErr();   // a cold reconnect or a disconnect took over while we waited
    if (this.mode === 'audio') {
      throw new KalturaError({ type: 'https://docs.kaltura.com/agentic/errors/stv_session_gone', title: 'STV session gone', code: 'stv_session_gone', phase: 'whep', detail: 'The server did not return a video stream session.', retryable: true });
    }
  }

  /** True once the session is ending or ended: no repair should start. */
  _isEnding() { return this.state === 'disconnected' || this.state === 'disconnecting' || this.state === 'error'; }

  /**
   * The first subscribe produced no video frame within the cap. Drop it and subscribe once more.
   * If that attempt fails for any reason other than a teardown or the connect deadline, the
   * connect still succeeds: `mediaReady {degraded:true}` and warning `media_no_video` tell the
   * app the avatar has no picture.
   * @param {{expired:()=>boolean}} [overall]
   */
  async _resubscribeStv(overall) {
    const gen = this._sessionGen;
    this._closePeer(this._pcStv); this._pcStv = null;
    await this._releaseCurrentWhep();
    if (this._isEnding() || gen !== this._sessionGen) throw connectAbortedErr();   // a disconnect() or a cold rebuild landed during the DELETE
    try {
      await this._subscribeStv(overall, 1);
    } catch (err) {
      const e = /** @type {any} */ (err);
      if (e?.title === 'connect aborted' || e?.code === 'timeout' || e?.code === 'ice_failed' || e?.code === 'unsupported_client' || overall?.expired()) throw err;
      this.emit('warning', { code: 'media_no_video', message: 'No video frame arrived and the re-subscribe failed. The conversation continues with audio.', detail: String(e?.message || e) });
      this.emit('mediaReady', { mode: 'video', videoWidth: 0, videoHeight: 0, degraded: true });
    }
  }

  /**
   * DELETE a WHEP resource (release the server-side STV session). Best-effort and
   * observable: a non-2xx means a leaked egress resource, so it is audited. Called by
   * `_releaseCurrentWhep()` for the session's live subscription, and directly by
   * `_connectStv` for an answer that landed after the session was already torn down
   * (that Location was never stored, so there is nothing to clear).
   * @param {string} loc @param {{keepalive?:boolean}} [opts]
   * @returns {Promise<void>} Never rejects.
   */
  _releaseWhep(loc, { keepalive = true } = {}) {
    if (!this._fetch) return Promise.resolve();
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = setTimeout(() => ac?.abort(), this._timeouts.whepRelease);
    timer.unref?.();
    let req;
    try { req = Promise.resolve(this._fetch(loc, { method: 'DELETE', keepalive, signal: ac?.signal })); } catch (e) { req = Promise.reject(e); }
    return req
      .then((r) => { if (r && r.ok === false) this._audit('whep.release', 'fail', { action: 'DELETE', reason: `HTTP ${r.status}` }); })
      .catch((e) => this._audit('whep.release', 'fail', { action: 'DELETE', reason: String(e && e.message || e) }))
      .finally(() => clearTimeout(timer));
  }

  /**
   * Release the STV subscription this session currently holds, if any. Every place that
   * closes or replaces `_pcStv` goes through here: teardown, media recovery, cold
   * reconnect, resume. Clearing the field first makes it idempotent, so a second call (or
   * a teardown right after a re-subscribe) never sends a second DELETE for the same
   * Location. The returned promise never rejects. Recovery awaits it, so the next POST
   * never races the DELETE of the viewer it replaces.
   * @param {{keepalive?:boolean}} [opts]
   * @returns {Promise<void>}
   */
  _releaseCurrentWhep(opts) {
    const loc = this._whepLocation;
    this._whepLocation = null;
    return loc ? this._releaseWhep(loc, opts) : Promise.resolve();
  }

  /**
   * Tell the server the user consented and the conversation may start. Gated on the
   * disclosure ack so every caller (connect, resume, cold reconnect) honors it: when the
   * ack is still outstanding the socket is parked on `_pendingApprove` and
   * `acknowledgeDisclosure()` approves it instead.
   * @param {any} socket
   * @returns {boolean} true when the approval was sent
   */
  _approve(socket) {
    if (this._requireDisclosureAck && !this._disclosureAcked) {
      this._pendingApprove = socket;
      this._disclosurePending = true;
      return false;
    }
    this._uninterruptibleTurn = true;
    socket.emit('approvedPermissions', { room: this._roomId });
    return true;
  }

  // ─────────────────────────── runtime methods ───────────────────────────

  /**
   * Send `text` to the agent as the user's next turn. Typed text takes the same path as the
   * viewer's own voice transcript, so the brain reasons over it and replies in its own words
   * (never HTTP converse, which never reaches the avatar).
   *
   * When it goes out, in caller terms:
   * - Agent idle, or still thinking about the last turn (open mic): sent now. Text sent while
   *   the agent is thinking replaces the pending turn: put both messages in one speak() to
   *   send both.
   * - Tap-to-talk mode, the last typed or tapped turn has no spoken reply yet: HELD until that
   *   reply starts to talk (or ends without talking), then sent as below.
   * - Agent talking a normal reply: sent now, and the avatar stops mid-sentence (barge-in),
   *   like a real conversation. The `isSpeechStart` marker sent first is what stops it.
   * - Agent in a turn typed text cannot interrupt — its opening line right after
   *   `connect()`, its replayed line after `resume()`, or its own "are you still there?"
   *   check-in: HELD, then sent the instant that turn ends. Every text held during the same
   *   turn goes out together as ONE turn, one text per line, in call order, so the agent
   *   reads everything the user said while it was busy and answers once. (Sent into that
   *   window unheld, the text would be lost without any error.)
   *
   * Guardrails run at call time, never later: the `onBeforeSend` hook (transform / block —
   * a blocked turn rejects, emits a `guardrailBlocked` audit event, and never reaches the
   * brain), the `maxTurnsPerMinute` valve (`rate_limited`), the tap-to-talk gate
   * (`invalid_state`) and the disclosure gate (`disclosure_required`).
   *
   * In tap-to-talk mode the SDK sends typed text between `tapToTalkStart` and `tapToTalkEnd`
   * itself. Do not add your own.
   * @param {string} text
   * @param {{fromUser?: boolean}} [opts] `fromUser: true` says the user gave this input in a way the browser cannot
   *   see: a button on a host page, a key on a remote control, a message your server passes on. It starts the repeat
   *   count over (`toolRepeatLimit`), as text sent from a key press or a click does. Never set it for text your code
   *   sends on its own.
   * @returns {Promise<boolean>} `true` once the text reached the server. `false` if the
   *   session ended while the text was still held (it was never sent). Rejects if a
   *   guardrail or gate blocked it.
   */
  async speak(text, opts = {}) {
    this._requireConnected('speak');
    if (this._tapToTalkActive) {
      throw new KalturaError({ type: 'about:blank', title: 'tap-to-talk active', code: 'invalid_state', detail: 'speak() cannot run while a tap-to-talk capture is open — call endTapToTalk() first.' });
    }
    if (this._disclosurePending) {
      throw new KalturaError({
        type: 'https://docs.kaltura.com/agentic/errors/disclosure_required', title: 'disclosure not acknowledged', code: 'disclosure_required',
        detail: 'speak() is blocked until acknowledgeDisclosure() is called (this session was constructed with requireDisclosureAck:true — EU AI Act Art. 50).',
      });
    }
    this._enforceTurnRate('speak');
    const byUser = opts?.fromUser === true || inUserGesture();   // read now: a gesture lapses within seconds, and the text may be held
    const finalText = await this._applyBeforeSend(text, { kind: 'speak', threadId: this._threadId });
    if (!this._socket) return false;   // disconnect() ran while the guardrail was still deciding
    if (this._mustHold()) {
      return new Promise((resolve) => { this._heldTurns.push({ text: finalText, raw: text, byUser, resolve }); });
    }
    this._sendTurn(finalText, text, byUser);
    return true;
  }

  /**
   * Put one typed turn on the wire: barge-in marker first, then the text.
   * @param {string} finalText what the server receives (after `onBeforeSend`)
   * @param {string} rawText what the caller passed (kept for a spiral-recovery resend)
   * @param {boolean} [byUser] the text is the user's input (a key press, a click, `fromUser`), not the app's own
   */
  _sendTurn(finalText, rawText, byUser = false) {
    this._touchActivity();
    // In tap-to-talk mode the server takes typed text only inside a tap. Sent bare during a reply, the
    // text is lost and the session stops answering typed input.
    const tap = !!this._clientConfig?.isTapToTalk;
    if (tap) this._socket.emit('tapToTalkStart', {});
    this._socket.emit('onTextEntered', buildTextEntered('', false, true));
    this._socket.emit('onTextEntered', buildTextEntered(finalText, true));
    if (this._debug) this._socket.emit('debug_text_entered', buildTextEntered(finalText, true)); // debug only
    if (tap) { this._socket.emit('tapToTalkEnd', {}); this._awaitTapReply(); }
    this._armBrainWatchdog();      // expect a brain response; warn if it stalls
    this._armResponsePending();    // positive "awaiting the brain" signal so the app can mask the gap
    this._repeatGuard.textSent(byUser, this._turnBoundary.quietFor(), finalText);
    this._turnMonitor.sent(); this._turnBoundary.sent();
    this._lastTurnText = rawText;  // for a possible spiral-recovery resend — see `recoverFromSpiral`
  }

  /**
   * The server's uninterruptible turn just ended (stvFinishedTalking / agentInterrupted):
   * the agent is listening again.
   */
  _endUninterruptibleTurn() {
    this._uninterruptibleTurn = false;
    this._releaseHeld();
  }

  /** Whether typed text must wait: the server cannot take it now, or it would be lost. */
  _mustHold() { return this._coldReconnecting || this._uninterruptibleTurn || this._tapToTalkActive || this._tapReply !== null; }

  /**
   * Send everything speak() held as ONE turn, one text per line, and resolve every held call
   * with `true`. Does nothing while text must still wait.
   */
  _releaseHeld() {
    if (!this._heldTurns.length || !this._socket || this._mustHold()) return;
    const held = this._heldTurns;
    this._heldTurns = [];
    this._sendTurn(held.map((h) => h.text).join('\n'), held.map((h) => h.raw).join('\n'), held.some((h) => h.byUser));
    for (const h of held) h.resolve(true);
  }

  /**
   * Tap-to-talk mode: a turn was sent. Two turns sent before the first reply talks are stored and never
   * spoken, so speak() holds until then. The timers keep a reply that never talks from holding text for good.
   * @param {number} [ms]
   */
  _awaitTapReply(ms = TAP_REPLY_WAIT_MS) {
    if (this._tapReplyTimer) clearTimeout(this._tapReplyTimer);
    this._tapReply = { id: null };
    this._armTapReplyTimer(ms);
  }

  /** @param {number} ms */
  _armTapReplyTimer(ms) {
    if (this._tapReplyTimer) clearTimeout(this._tapReplyTimer);
    this._tapReplyTimer = setTimeout(() => this._tapReplied(), ms);
    this._tapReplyTimer.unref?.();
  }

  /** The pending tap-mode reply is talking, or never will. */
  _tapReplied() {
    this._dropTapReply();
    this._releaseHeld();
  }

  _dropTapReply() {
    if (this._tapReplyTimer) { clearTimeout(this._tapReplyTimer); this._tapReplyTimer = null; }
    this._tapReply = null;
  }

  /**
   * A reply failed. Stop waiting for it, release held text and tell the app, once per reply.
   * @param {string|undefined} speechId @param {{type:string, content?:unknown}} segment
   */
  _failTurn(speechId, segment) {
    if (speechId && speechId === this._failedSpeechId) return;
    this._failedSpeechId = speechId || null;
    this._clearBrainWatchdog();
    this._settleResponsePending();
    this._turnSawOutput = true;   // a failed turn is not an empty one
    this._turnMonitor.quiet();
    this._turnBoundary.failed(speechId);
    if (this._tapReply && this._tapReply.id !== null) this._tapReplied();
    const error = /** @type {KalturaError} */ (errorFromErrorSegments([segment], { threadId: this._threadId }));
    this._audit('turn.failed', 'fail', { reason: error.code });
    this.emit('turnFailed', { speechId, error });
  }

  /** The session is ending: nothing held can be sent any more. Resolve every held speak() with `false`. */
  _dropHeldTurns() {
    const held = this._heldTurns;
    this._heldTurns = [];
    for (const h of held) h.resolve(false);
  }

  /**
   * Barge in on the avatar (yield the turn). In tap-to-talk mode this sends an empty tap while the
   * avatar talks or a reply is pending: a pending reply is then not spoken, and typed text is
   * held until it ends, at most 3 s.
   * @throws {KalturaError} `invalid_state` when not connected or while a tap is open.
   */
  interrupt() {
    this._requireConnected('interrupt');
    if (this._tapToTalkActive) {
      throw new KalturaError({ type: 'about:blank', title: 'tap-to-talk active', code: 'invalid_state', detail: 'interrupt() cannot run while a tap-to-talk capture is open — call endTapToTalk() first.' });
    }
    // Tap mode ignores the bare barge-in marker. An empty tap stops the reply. The opening and the
    // check-ins cannot be interrupted.
    if (this._clientConfig?.isTapToTalk && !this._uninterruptibleTurn && (this.speaking || this.responsePending || this._tapReply)) {
      this._socket.emit('tapToTalkStart', {});
      this._socket.emit('tapToTalkEnd', {});
      this._clearBrainWatchdog();
      this._settleResponsePending();
      this._turnMonitor.quiet();
      if (this.speaking) { this._tapReplied(); return; }
      // A stopped reply that has not talked is still being written. Text sent now is mixed into
      // it and never spoken, so hold until it ends.
      this._awaitTapReply(TAP_REPLY_END_GRACE_MS);
      if (this._tapReply) this._tapReply.stopped = true;
      return;
    }
    this._socket.emit('onTextEntered', buildTextEntered('', false, true));
  }

  /**
   * Start a tap-to-talk voice capture — the server's push-to-talk mode, DISTINCT from
   * typed-text `speak()`/`interrupt()`. The always-on ASR uplink
   * keeps streaming audio the whole session; this tells the server (`tapToTalkStart`)
   * to start a fresh capture window.
   * Call `endTapToTalk()` to close the window and let the server mint the turn from
   * whatever it captured.
   *
   * Gated on `capabilities.tapToTalk` (the agent's `isTapToTalk`, or the last
   * `setTapToTalkMode()`): it throws `capability_disabled` in open-mic mode. Check
   * `capabilities.tapToTalk` before offering tap-to-talk UI.
   * @throws {KalturaError} `invalid_state` (not connected, or a capture is already open),
   *   `mic_not_started` (no live mic yet), `capability_disabled`, or `disclosure_required`
   *   (`requireDisclosureAck:true` and not yet acknowledged).
   */
  startTapToTalk() {
    this._requireConnected('startTapToTalk');
    if (!this._micStream) {
      throw new KalturaError({ type: 'about:blank', title: 'mic not started', code: 'mic_not_started', detail: 'startTapToTalk() requires a live mic — this session connected with micStartMode:"deferred"; call startMic() from a user gesture first.' });
    }
    if (!this._clientConfig?.isTapToTalk) {
      throw new KalturaError({ type: 'about:blank', title: 'tap-to-talk disabled', code: 'capability_disabled', detail: 'startTapToTalk() needs tap-to-talk mode. Use an agent with isTapToTalk=true, or call setTapToTalkMode(true) first.' });
    }
    if (this._tapToTalkActive) {
      throw new KalturaError({ type: 'about:blank', title: 'already tapped', code: 'invalid_state', detail: 'startTapToTalk() called while already active — call endTapToTalk() first.' });
    }
    if (this._disclosurePending) {
      throw new KalturaError({
        type: 'https://docs.kaltura.com/agentic/errors/disclosure_required', title: 'disclosure not acknowledged', code: 'disclosure_required',
        detail: 'startTapToTalk() is blocked until acknowledgeDisclosure() is called (this session was constructed with requireDisclosureAck:true — EU AI Act Art. 50).',
      });
    }
    this._tapToTalkActive = true;
    this._touchActivity();
    this._socket.emit('tapToTalkStart', {});
    this.emit('tapToTalkStarted', {});
  }

  /**
   * End a tap-to-talk capture started with `startTapToTalk()`. Sends `tapToTalkEnd` and
   * emits `tapToTalkEnded`; after a short settle (usually under 1 s, up to 6 s) the server mints the turn
   * from the captured audio, the resulting user turn arrives via the existing `agentTurnToTalk` handler exactly
   * like an open-mic turn (transcript, `_lastTurnText`, spiral-recovery all just work).
   * Arms the brain watchdog immediately (rather than waiting for that turn to land) so
   * a "thinking…" affordance can show right on release, matching `speak()`'s pattern.
   * @throws {KalturaError} `invalid_state` when not connected or no capture is open.
   */
  endTapToTalk() {
    this._requireConnected('endTapToTalk');
    if (!this._tapToTalkActive) {
      throw new KalturaError({ type: 'about:blank', title: 'not tapped', code: 'invalid_state', detail: 'endTapToTalk() called without a preceding startTapToTalk().' });
    }
    this._tapToTalkActive = false;
    this._touchActivity();
    this._socket.emit('tapToTalkEnd', {});
    this._awaitTapReply();
    this._armBrainWatchdog();
    this._armResponsePending();
    this._repeatGuard.startOver();
    this._turnMonitor.sent(); this._turnBoundary.sent();
    this.emit('tapToTalkEnded', {});
  }

  /**
   * Whether a `startTapToTalk()` capture is currently open (read-only).
   * @returns {boolean}
   */
  get tapToTalkActive() { return this._tapToTalkActive; }

  /**
   * Switch this live session between tap-to-talk (`true`) and open mic (`false`).
   * Updates `capabilities.tapToTalk` and `clientConfig.isTapToTalk` at once, so
   * `startTapToTalk()` follows the new mode. The server answers with
   * `showTapToTalkButton` or `hideTapToTalkButton`; the SDK does not wait for it.
   * A cold reconnect sends the mode again. A new `connect()` starts from the agent's
   * configured mode.
   * @param {boolean} enabled  `true` for tap-to-talk, `false` for open mic.
   * @throws {KalturaError} `invalid_state` when not connected, or `false` while a tap is
   *   open (call `endTapToTalk()` first); `bad_request` when `enabled` is not a boolean.
   */
  setTapToTalkMode(enabled) {
    this._requireConnected('setTapToTalkMode');
    if (typeof enabled !== 'boolean') {
      throw new KalturaError({ type: 'about:blank', title: 'bad tap-to-talk mode', code: 'bad_request', detail: 'setTapToTalkMode(enabled) needs true (tap-to-talk) or false (open mic).' });
    }
    if (!enabled && this._tapToTalkActive) {
      throw new KalturaError({ type: 'about:blank', title: 'tap open', code: 'invalid_state', detail: 'setTapToTalkMode(false) called while a tap is open. Call endTapToTalk() first.' });
    }
    this._clientConfig = { ...this._clientConfig, isTapToTalk: enabled };
    this._tapToTalkMode = enabled;
    this._socket.emit('setTapToTalkMode', { enabled });
    if (!enabled) this._tapReplied();
  }

  /**
   * Acknowledge the AI disclosure (EU AI Act Art. 50). Only needed when the session
   * was constructed with `requireDisclosureAck:true` — it releases the held greeting.
   * No-op otherwise.
   */
  acknowledgeDisclosure() {
    this._disclosureAcked = true;
    this._disclosurePending = false;
    if (this._pendingApprove) { const s = this._pendingApprove; this._pendingApprove = null; this._approve(s); }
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
   * Send `cfg.kickoff` exactly once, the first time the session is `connected` with no
   * disclosure gate in the way. Rides `speak()`, so it is held until the opening turn ends
   * and released by the same named events (stvFinishedTalking / agentInterrupted). A failed
   * send surfaces as a `warning` (`code: 'kickoff_failed'`), never as a rejected connect().
   */
  _maybeSendKickoff() {
    if (!this._kickoff || this._kickoffSent || this._disclosurePending || this.state !== 'connected') return;
    this._kickoffSent = true;
    this._kickoffEcho = this._kickoff.echo ? null : this._kickoff.text;
    this.speak(this._kickoff.text).catch((e) => {
      this._kickoffEcho = null;
      this.emit('warning', { code: 'kickoff_failed', message: 'The kickoff text could not be sent.', detail: String(e?.detail || e?.message || e) });
    });
  }

  /**
   * Decide what a `userTranscription` echo should surface as, given a pending kickoff echo.
   * Returns the text to emit, or `null` to emit nothing. Clears `_kickoffEcho` the first time
   * the kickoff text appears, so it fires at most once.
   *
   * The kickoff text is matched as a substring, not as the whole payload: the server sends one
   * `userTranscription` per turn, and that turn can carry more than the kickoff. A `speak()`
   * held during the opening is joined on as another line, and anything the mic picked up while
   * the kickoff went out is appended to it too. Whatever the user really said stays; only the
   * app's own kickoff line is dropped.
   * @param {string} text
   * @returns {string|null}
   */
  _stripKickoffEcho(text) {
    const echo = this._kickoffEcho;
    if (echo === null) return text;
    // Disarm on the FIRST captured turn either way. The kickoff's echo can only ride that one
    // payload, so leaving the filter armed for the rest of the session would mangle a later
    // user utterance that happens to contain the same words.
    this._kickoffEcho = null;
    if (!text.includes(echo)) return text;
    const rest = text.split(echo).map((part) => part.trim()).filter(Boolean).join('\n');
    return rest === '' ? null : rest;
  }

  /**
   * The AI-disclosure / synthetic-media provenance descriptor for this session,
   * queryable any time (EU AI Act Art. 50, Utah on-request disclosure, CA SB 1001).
   * `{ type:'disclosure', disclosureText, firedAt, synthetic:true, provenance:{generatedBy,voice,sessionId}, scope }`
   * or null before connect. Render it persistently + accessibly (ARIA live region).
   * @returns {object|null}
   */
  getDisclosure() { return this._disclosure; }

  /**
   * Poll for a free agent slot WITHOUT joining/consuming one (the platform
   * has no server-side wait queue, so this is client-side polling only, per
   * the documented `checkAvailability`/`availabilityResult` loop —
   * WIRE-PROTOCOL §`checkAvailability`). Opens its own lightweight socket
   * (independent of any live session) and resolves as soon as
   * `availabilityResult.available===true`, or rejects with a `capacity_timeout`
   * {@link KalturaError} after `maxWaitMs` (default 300000). Polls every
   * `pollIntervalMs` (default 5000). Call this BEFORE `connect()` to
   * avoid running the mic-prompt + full connect machine while agents are
   * known to be busy; also emits `capacityChanged` on every poll reply.
   * @param {{maxWaitMs?:number, pollIntervalMs?:number}} [opts]
   * @returns {Promise<{available:true, details?:object}>}
   */
  async waitForCapacity(opts = {}) {
    const maxWaitMs = opts.maxWaitMs ?? 300000;
    const pollIntervalMs = opts.pollIntervalMs ?? 5000;
    const socket = this._socketFactory(this._cmUrl, this._socketOptions());
    return new Promise((resolve, reject) => {
      let settled = false;
      /** @type {ReturnType<typeof setTimeout>} */ let pollTimer;
      const timedOut = () => new KalturaError({ type: 'https://docs.kaltura.com/agentic/errors/capacity_timeout', title: 'capacity wait timeout', code: 'capacity_timeout', detail: `waitForCapacity: no agent slot became available within ${maxWaitMs}ms.` });
      const overallTimer = setTimeout(() => finish(reject, timedOut()), maxWaitMs);
      const cleanup = () => { clearTimeout(pollTimer); clearTimeout(overallTimer); socket.off?.('availabilityResult', onAvail); socket.disconnect?.(); };
      const finish = (fn, arg) => { if (!settled) { settled = true; cleanup(); fn(arg); } };
      const poll = () => { if (!settled) socket.emit('checkAvailability', {}); };
      const onAvail = (p) => {
        this.emit('capacityChanged', { available: !!p?.available, details: p?.details });
        if (p && p.available) finish(resolve, { available: true, details: p.details });
        else pollTimer = setTimeout(poll, pollIntervalMs);
      };
      socket.on('availabilityResult', onAvail);
      socket.on('connect', poll);   // real socket.io: also poll once the handshake completes
      poll();                        // fake/test sockets (and already-open real ones) get an immediate poll
    });
  }

  /** Human-in-the-loop kill switch (HITRUST AI.NI.a "humans can intervene"): alias of disconnect(). */
  stop() { this.disconnect({ reason: 'stop' }); }

  /**
   * Rotate the conversation token mid-session WITHOUT a full reconnect (OWASP
   * WebSocket session-management; RFC 9700 short-TTL refresh). Pass a fresh KS your
   * server re-minted (same configId). The new token is used for the next reconnect
   * handshake, `respondToTool` and the session-complete signal, and replaces
   * `socket.auth.token` on the live socket. It also refreshes the `entitlementEnforced` flag in audit events.
   * @param {string|{ks:string}} token
   * @throws {KalturaError} `bad_request` when `token` is not a non-empty string or `{ks}`.
   */
  setToken(token) {
    const ks = token && typeof token === 'object' ? token.ks : token;
    if (!ks || typeof ks !== 'string') throw new KalturaError({ type: 'about:blank', title: 'token required', code: 'bad_request', detail: 'setToken needs a fresh conversation KS (string or Token).' });
    const info = inspectKs(ks);
    this._entitlementEnforced = !(info.ok && info.disableEntitlement === true);
    this._token = ks;
    if (this._socket?.auth) this._socket.auth.token = ks;
    this._audit('token.refresh', 'success', { kind: 'conversation', entitlementEnforced: this._entitlementEnforced });
  }

  /** Mute the user's mic (stop sending audio) + tell the server. */
  mute() { this._setMic(false); }
  /** Unmute the user's mic (resume sending audio) + tell the server. */
  unmute() { this._setMic(true); }

  /** Records the event for `diagnostics()`, then calls the listeners. @param {string} event @param {...any} args */
  emit(event, ...args) {
    this._diagnostics?.record(event, args[0]);
    super.emit(event, ...args);
  }

  /**
   * Overridden so a local VAD (client-side `localSpeakingChanged`/`localMicLevel`,
   * AnalyserNode-based) is lazily started the moment a first listener is registered for
   * either event, and stopped once the last one across both unsubscribes — a session that
   * never listens for either pays zero Web Audio cost.
   * `on()`'s returned unsubscribe closure calls `this.off(...)`, which dispatches to this
   * override, so overriding `off()` alone is sufficient to catch unsubscription too.
   * @param {string} event @param {Function} fn
   */
  on(event, fn) {
    const unsub = super.on(event, fn);
    if (event === 'localSpeakingChanged' || event === 'localMicLevel') this._syncVad();
    return unsub;
  }

  /** @param {string} event @param {Function} fn */
  off(event, fn) {
    super.off(event, fn);
    if (event === 'localSpeakingChanged' || event === 'localMicLevel') this._syncVad();
  }

  _syncVad() {
    const wanted = ((this._listeners.get('localSpeakingChanged')?.size ?? 0)
      + (this._listeners.get('localMicLevel')?.size ?? 0)) > 0;
    if (wanted && this._micStream && !this._vadTimer) this._startVad();
    else if (!wanted && this._vadTimer) this._stopVad();
  }

  _startVad() {
    this._vadCtx = this._getAudioContext();
    // Clone the mic track: the VAD tap must never touch the send track (mute/replaceTrack
    // on the original must not affect it, and vice versa).
    const track = this._micStream.getAudioTracks()[0].clone
      ? this._micStream.getAudioTracks()[0].clone() : this._micStream.getAudioTracks()[0];
    this._vadTrack = track;
    this._vadSource = this._vadCtx.createMediaStreamSource(new this._MediaStreamCtor([track]));
    this._vadAnalyser = this._vadCtx.createAnalyser();
    this._vadAnalyser.fftSize = 32;
    this._vadSource.connect(this._vadAnalyser);
    this._vadData = new Uint8Array(this._vadAnalyser.frequencyBinCount);
    this._vadSpeaking = false;
    // Max possible sum: 255 per bin (byte frequency data) × frequencyBinCount bins.
    const vadMax = 255 * this._vadAnalyser.frequencyBinCount;
    this._vadTimer = setInterval(() => {
      this._vadAnalyser.getByteFrequencyData(this._vadData);
      let vol = 0; for (const v of this._vadData) vol += v;
      const now = vol >= this._vadThreshold;
      if (now !== this._vadSpeaking) { this._vadSpeaking = now; this.emit('localSpeakingChanged', { speaking: now }); }
      // Continuous 0-1 level on every tick (not just on threshold transitions) — drives
      // real-time UI meters (e.g. a mic button that fills with live input volume).
      this.emit('localMicLevel', { level: Math.min(1, vol / vadMax) });
    }, 50);
    this._vadTimer.unref?.();
  }

  _stopVad() {
    if (this._vadTimer) { clearInterval(this._vadTimer); this._vadTimer = null; }
    try { this._vadSource?.disconnect(); } catch { /* */ }
    try { this._vadTrack?.stop?.(); } catch { /* */ }
    this._vadSource = this._vadAnalyser = this._vadData = this._vadTrack = null;
  }

  /**
   * Shared by connect() and switchMic(): apply the Tier-1 constraints baseline, then pipe
   * the resulting stream through the Tier-2 BYO-DSP hook (if any). @param {object} [extraAudio]
   * @returns {Promise<any>}
   */
  async _acquireMic(extraAudio) {
    const audio = this._micConstraints === false ? (extraAudio || true) : { ...this._micConstraints, ...extraAudio };
    const raw = await this._getUserMedia({ audio, video: false });
    if (!this._noiseProcessor) return raw;
    try {
      const result = await this._noiseProcessor(raw);
      if (!result) { this._noiseProcessorStop = null; return raw; }
      // A processor MAY return {stream, stop} to own a resource the SDK must release on
      // teardown/switchMic (e.g. an AudioWorkletNode graph feeding a MediaStreamDestination
      // — the graph must be torn down even though the SDK never sees its internals).
      // Returning a bare MediaStream (no lifecycle to manage) is equally valid.
      if (result.stream && typeof result.stop === 'function') { this._noiseProcessorStop = result.stop; return result.stream; }
      this._noiseProcessorStop = null;
      return result;
    } catch (err) {
      try { raw.getTracks().forEach((t) => t.stop()); } catch { /* */ }
      throw new KalturaError({
        type: 'https://docs.kaltura.com/agentic/errors/noise_processor_failed', title: 'noise processor failed', code: 'noise_processor_failed',
        detail: 'cfg.noiseProcessor threw while processing the mic stream — mic acquisition failed closed (same as a getUserMedia rejection).',
        body: redact(String(err && err.message || err)),
      });
    }
  }

  /** Release the current noiseProcessor's owned resources (if it returned a `stop`), then clear it. */
  _releaseNoiseProcessor() {
    try { this._noiseProcessorStop?.(); } catch { /* */ }
    this._noiseProcessorStop = null;
  }

  /**
   * List available mic/speaker devices. An avatar session has no local camera, so video
   * input devices are intentionally omitted.
   * @returns {Promise<{mics: MediaDeviceInfo[], speakers: MediaDeviceInfo[]}>}
   */
  async listDevices() {
    if (!globalThis.navigator?.mediaDevices?.enumerateDevices) return { mics: [], speakers: [] };
    const devs = await globalThis.navigator.mediaDevices.enumerateDevices();
    return { mics: devs.filter((d) => d.kind === 'audioinput'), speakers: devs.filter((d) => d.kind === 'audiooutput') };
  }

  /**
   * Switch the active mic mid-session via `replaceTrack` on the existing ASR sender — no
   * renegotiation, no reconnect.
   * @param {string} deviceId
   * @throws {KalturaError} `invalid_state` when not connected, `mic_not_started` when no mic is
   *   live yet, `noise_processor_failed` when the `noiseProcessor` hook throws. A
   *   `getUserMedia` rejection propagates as the browser's own error (not mapped to a mic code).
   */
  async switchMic(deviceId) {
    this._requireConnected('switchMic');
    if (!this._micStream) {
      throw new KalturaError({ type: 'about:blank', title: 'mic not started', code: 'mic_not_started', detail: 'switchMic() requires a live mic — this session connected with micStartMode:"deferred"; call startMic() first.' });
    }
    const oldStop = this._noiseProcessorStop;
    const stream = await this._acquireMic({ deviceId: { exact: deviceId } });
    try { oldStop?.(); } catch { /* */ }
    const oldStream = this._micStream;
    this._micStream = null;   // let _attachMic take the new stream (it refuses to overwrite a live one)
    // With `_micStream` nulled and no acquire in flight, a concurrent startMic() would see both
    // fields empty and prompt for the mic a second time. Park the attach on `_micPromise` so it
    // joins this switch instead. The joinable swallows the rejection: startMic() waits for the
    // switch to settle but must not inherit its error (it re-checks `_micStream` and acquires).
    const attach = this._attachMic(stream, { announce: false });   // false only if the session was torn down mid-switch (new stream already stopped)
    const joinable = attach.then(() => {}, () => {});
    this._micPromise = joinable;
    try { await attach; }
    catch (err) {
      // The old track is already detached, so a failed attach leaves the session mic-less: release
      // the stream nothing is holding (the mic light would stay on) and let startMic() retry.
      this._discardStream(stream);
      throw err;
    } finally {
      if (this._micPromise === joinable) this._micPromise = null;
      this._discardStream(oldStream);
    }
  }

  /**
   * Acquire the mic and attach it to the already-negotiated ASR uplink — the second half of
   * `micStartMode:'deferred'`, and the retry path after an immediate-mode `connect()` emitted
   * a mic `warning`. Call it from a real user gesture (click/tap) so the browser's permission
   * prompt is gesture-anchored. Runs the exact pipeline an immediate-mode `connect()` runs:
   * Tier-1 `micConstraints` baseline, Tier-2 `noiseProcessor` hook, hardware-mute watch,
   * VAD sync, and a re-apply of `maxAsrBitrateKbps` (the connect-time apply found no audio
   * track to cap). Honors a `mute()` issued before the mic existed. Attaches via
   * `RTCRtpSender.replaceTrack()` — no renegotiation, no reconnect. Emits `micStarted` on
   * success. Idempotent: resolves as a no-op when a mic is already live, and joins an
   * immediate-mode acquire still in flight instead of prompting a second time. Rejects with
   * the mapped mic errors (`mic_permission_denied`, `mic_not_found`, `mic_in_use`, or the
   * fallback `devices_permission_denied`), or `noise_processor_failed`, leaving the session
   * connected so the app can retry.
   * @returns {Promise<void>}
   * @throws {KalturaError} `invalid_state` when not connected, or one of the mic codes above.
   */
  async startMic() {
    this._requireConnected('startMic');
    if (this._micStream) return;
    if (this._micPromise) {
      await this._micPromise;      // connect()'s acquire is still running: one prompt, not two
      if (this._micStream) return;
    }
    let stream;
    try {
      stream = await this._acquireMic();
    } catch (err) {
      throw err instanceof KalturaError ? err : micError(err);   // NotAllowed/NotFound/NotReadable/Overconstrained → distinct codes + guidance
    }
    await this._attachMic(stream);
  }

  /**
   * Immediate-mode acquire, run alongside the connect handshake and never awaited by
   * `connect()`. Success → {@link _attachMic}. Failure → one `warning` carrying the mic error code
   * and the session stays up mic-less. Never rejects (nothing awaits it except a concurrent
   * `startMic()`, which re-checks `_micStream` afterwards). `_micPromise` is cleared when it
   * settles, so a later `startMic()` prompts fresh.
   * @returns {Promise<void>}
   */
  _startMicInBackground() {
    if (this._micPromise) return this._micPromise;
    const p = (async () => {
      let stream;
      try {
        stream = await this._acquireMic();
      } catch (err) {
        const e = err instanceof KalturaError ? err : micError(err);
        if (this._sessionLive()) this.emit('warning', { code: e.code, message: e.detail, detail: e.body ?? null });
        return;
      }
      try {
        await this._attachMic(stream);
      } catch (err) {
        this._discardStream(stream);
        if (this._sessionLive()) this.emit('warning', { code: 'mic_attach_failed', message: 'The microphone was acquired but could not be attached to the speech uplink. Call startMic() to retry.', detail: String(err?.message || err) });
      }
    })().finally(() => { if (this._micPromise === p) this._micPromise = null; });   // identity check: a teardown may already have cleared it and a later acquire replaced it
    this._micPromise = p;
    return p;
  }

  /**
   * Attach an acquired mic stream to this session — the one place a mic becomes live, shared
   * by `connect()`'s concurrent acquire, `startMic()` and `switchMic()`. Deterministic guard,
   * no timers: if the session is no longer live when the stream arrives (the user hit
   * `disconnect()` while the permission prompt was open, or `connect()` failed), or a mic is
   * already attached, the stream's tracks are stopped and nothing else happens. Otherwise:
   * honor `_micEnabled`, `replaceTrack()` into the ASR sender when one exists (else
   * `_connectAsr` will `addTrack` it), hardware-mute watch, bitrate cap, VAD sync, then
   * `micStarted`.
   * @param {any} stream
   * @param {{announce?: boolean}} [opts]  `announce:false` skips `micStarted` (a device switch, not a start).
   * @returns {Promise<boolean>} true when the stream is now the session's mic.
   */
  async _attachMic(stream, { announce = true } = {}) {
    if (!this._sessionLive() || this._micStream) { this._discardStream(stream); return false; }
    const [track] = stream.getAudioTracks();
    if (track) track.enabled = this._micEnabled;   // honor a mute() issued pre-mic
    if (this._asrAudioSender) await this._asrAudioSender.replaceTrack(track || null);
    if (!this._sessionLive() || this._micStream) { this._discardStream(stream); return false; }   // torn down during the await
    this._micStream = stream;
    this._initHardwareMuteWatch(stream);
    if (this._maxAsrBitrateKbps != null && this._asrAudioSender) await this._applyAsrBitrate(this._maxAsrBitrateKbps);
    this._syncVad();
    if (announce) this.emit('micStarted', {});
    return true;
  }

  /** True while a mic may attach: from `connect()`'s first step until teardown. */
  _sessionLive() {
    const s = this.state;
    return s !== 'idle' && s !== 'disconnected' && s !== 'disconnecting' && s !== 'error';
  }

  /** Stop every track of a stream this session decided not to keep. */
  _discardStream(stream) {
    try { stream?.getTracks?.().forEach((t) => { t.onmute = t.onunmute = null; t.stop?.(); }); } catch { /* */ }
  }

  /**
   * Route the avatar's audio to a speaker device via `HTMLMediaElement.setSinkId` on the
   * element that carries the audio track (`audioEl` if set, else `videoEl`). Works before
   * `connect()`; the device id is stored and re-applied when that element is swapped.
   * @param {string} deviceId  From `navigator.mediaDevices.enumerateDevices()`.
   * @returns {Promise<boolean>}  `false` when the browser has no `setSinkId`, no element is set, or the device call rejects.
   * @throws {KalturaError} Rejects with `bad_request` when `deviceId` is not a string.
   */
  async setAudioOutput(deviceId) { return this._avatarMedia.setSinkId(deviceId); }

  /**
   * Filter the STV video transceiver to a single codec — a hard filter, so the browser
   * excludes every other codec from the generated SDP. Silently skipped (browser default
   * codec negotiation applies) if `preferredVideoCodec` isn't set, `setCodecPreferences`
   * isn't supported, or the codec isn't in this browser's video capabilities.
   * @param {any} transceiver
   */
  _applyVideoCodecPreference(transceiver) {
    if (!this._preferredVideoCodec || typeof transceiver.setCodecPreferences !== 'function') return;
    const caps = this._RTCRtpReceiver?.getCapabilities?.('video');
    if (!caps) return;
    const targetMime = `video/${this._preferredVideoCodec.toUpperCase()}`;
    const codecs = caps.codecs.filter((c) => c.mimeType.toLowerCase() === targetMime.toLowerCase());
    if (!codecs.length) { this._log('warn', `preferredVideoCodec "${this._preferredVideoCodec}" not in this browser's video capabilities — skipping`); return; }
    try { transceiver.setCodecPreferences(codecs); } catch (err) { this._log('warn', 'setCodecPreferences failed', err); }
  }

  /**
   * Cap the ASR mic uplink's bitrate via `RTCRtpSender.setParameters()`. Callable
   * mid-session to adapt to bandwidth conditions; no renegotiation.
   * @param {number} kbps
   */
  async setAsrBandwidth(kbps) {
    this._requireConnected('setAsrBandwidth');
    this._maxAsrBitrateKbps = kbps;
    await this._applyAsrBitrate(kbps);
  }

  /** @param {number} kbps */
  async _applyAsrBitrate(kbps) {
    const sender = this._pcAsr?.getSenders?.().find((s) => s.track?.kind === 'audio');
    if (!sender) return;
    const params = sender.getParameters();
    if (!params.encodings) params.encodings = [{}];
    params.encodings[0].maxBitrate = kbps * 1000;
    try { await sender.setParameters(params); } catch (err) { this._log('warn', 'setAsrBandwidth setParameters failed', err); }
  }

  /**
   * Start the opt-in connectivity beacon, reporting the raw `getStats()` numbers only —
   * no scoring/telemetry-backend wiring. No-op unless `statsIntervalMs` was passed to the
   * constructor, so a session that never opts in pays zero `getStats()` cost. Reads
   * `this._pcAsr`/`this._pcStv` fresh on every tick, so it keeps working across a cold
   * reconnect or resume without needing to be restarted.
   */
  _startStatsBeacon() {
    if (!this._statsIntervalMs) return;
    this._statsTimer = setInterval(() => {
      this._pollStats('asr', this._pcAsr);
      this._pollStats('stv', this._pcStv);
    }, this._statsIntervalMs);
    this._statsTimer.unref?.();
  }

  _stopStatsBeacon() {
    if (this._statsTimer) { clearInterval(this._statsTimer); this._statsTimer = null; }
    this._prevStats = { asr: null, stv: null };
  }

  /**
   * Poll one channel's `RTCPeerConnection.getStats()` and emit `connectionQuality`
   * (RTT from the active candidate-pair, packet-loss/jitter from the RTP stream stats,
   * bitrate from a byte-count delta against the previous poll). ASR only sends
   * (reads `outbound-rtp`); STV only receives (reads `inbound-rtp`).
   * @param {'asr'|'stv'} channel @param {any} pc
   */
  async _pollStats(channel, pc) {
    if (!pc || typeof pc.getStats !== 'function') return;
    let report;
    try { report = await pc.getStats(); } catch (err) { this._log('warn', `getStats(${channel}) failed`, err); return; }
    let rttMs = null, packetLossPct = null, jitterMs = null, bytes = 0;
    const rtpKind = channel === 'asr' ? 'outbound-rtp' : 'inbound-rtp';
    for (const s of report.values()) {
      if (s.type === 'candidate-pair' && (s.state === 'succeeded' || s.nominated) && typeof s.currentRoundTripTime === 'number') {
        rttMs = s.currentRoundTripTime * 1000;
      }
      if (s.type === rtpKind) {
        bytes += (channel === 'asr' ? s.bytesSent : s.bytesReceived) || 0;
        if (jitterMs == null && typeof s.jitter === 'number') jitterMs = s.jitter * 1000;
        if (packetLossPct == null && typeof s.packetsLost === 'number' && typeof s.packetsReceived === 'number') {
          const total = s.packetsLost + s.packetsReceived;
          packetLossPct = total > 0 ? (s.packetsLost / total) * 100 : 0;
        }
      }
    }
    const now = this._now();
    const prev = this._prevStats[channel];
    const bitrateKbps = prev && now > prev.ts ? ((bytes - prev.bytes) * 8) / (now - prev.ts) : null;
    this._prevStats[channel] = { bytes, ts: now };
    this.emit('connectionQuality', { channel, rttMs, packetLossPct, jitterMs, bitrateKbps });
  }

  /** Pause the live turn loop. */
  pause() { this._requireConnected('pause'); this.paused = true; this._turnMonitor.quiet(); this._socket.emit('pauseConversation', {}); }
  /**
   * Ask the server to start the pause window again while paused. Sends `extendPause`.
   * Each accepted call starts the window from the beginning. The server sends no reply:
   * a later `pauseExpiryWarning`, `timeExpired` or `resumeReady` shows where the window stands.
   * Sends nothing and returns `false` when there is no pause to extend: not paused, the
   * window already ended, or the SDK rebuilt the session during the pause and waits for `resume()`.
   * @returns {boolean} `true` when the request was sent.
   * @throws {KalturaError} `invalid_state` when the session is not connected.
   */
  extendPause() {
    this._requireConnected('extendPause');
    if (!this.paused || this._sessionReleased || this._pausedPendingApprove) return false;
    this._socket.emit('extendPause', {});
    return true;
  }
  /**
   * Resume the live turn loop. If the pause expired (`sessionReadyForResume` /
   * `pauseSessionExpired`), the old STV/ASR transports are dead, so resume()
   * rebuilds them against the FRESH `stvNewSession` received on resume. Within
   * the pause window it is a plain resume (`conversationResumed`).
   * @returns {Promise<void>}
   * @throws {KalturaError} `invalid_state` when not connected. `resume_failed` when the
   *   transport rebuild fails; the session ends (`error` + `ended`) before it rejects. When the
   *   rebuild ran on a fresh socket for new relay credentials, the session ends with
   *   `reconnect_failed` and that error is the `cause` of `resume_failed`.
   */
  async resume() {
    this._requireConnected('resume');
    this.paused = false;
    // A cold reconnect during the pause rebuilt a fresh server-side session but held its
    // approve (approve is what starts the avatar speaking). Releasing it now
    // IS the resume: the rebuilt session was never approved or paused server-side, so
    // `resumeConversation` would have nothing to act on.
    if (this._pausedPendingApprove) {
      const s = this._pausedPendingApprove;
      this._pausedPendingApprove = null;
      this._approve(s);
      return;
    }
    if (!this._sessionReleased) { this._socket.emit('resumeConversation', {}); return; }
    // The rebuild needs new relay allocations. With TURN credentials about to expire, rebuild on
    // a fresh socket instead: the server sends new credentials with it.
    if (!this._coldReconnecting && this._takeTurnRefresh()) {
      this._sessionReleased = false;
      /** @type {any} */ let failure = null;
      const onError = (/** @type {any} */ e) => { failure = e; };
      this.on('error', onError);
      try { await this._coldReconnect('turn credentials expiring'); } finally { this.off('error', onError); }
      if (this.state !== 'connected') throw new KalturaError({ type: 'about:blank', title: 'resume failed', code: 'resume_failed', detail: 'The session could not be rebuilt with new relay credentials.', ...(failure && { cause: failure }) });
      return;
    }
    // released → expect a fresh stvNewSession; rebuild transports on it.
    this._sessionReleased = false;
    const overall = deadline(this._timeouts.overall);
    this._socket.emit('resumeConversation', {});
    this._resuming = true;
    try {
      await this._createSessionWithCapacity(this._socket, overall);
      // Releasing before the re-subscribe: `_runConnectSequence` overwrites `_whepLocation`.
      if (this.mode !== 'audio') { try { this._pcStv?.close?.(); } catch { /* */ } this._pcStv = null; this._releaseCurrentWhep(); }
      try { this._pcAsr?.close?.(); } catch { /* */ } this._pcAsr = null;
      await this._runConnectSequence(this._socket, overall, { skipAgentWait: true });
      this._approve(this._socket);
      this._setState('connected');
      this._recheckMedia();
    } catch (err) {
      // The old transports are already gone and the rebuild failed, so the session cannot
      // carry a conversation any more: end it (error + ended, transports torn down) instead
      // of leaving it 'connected' with no peers. Rethrown because the caller awaits resume().
      const e = err instanceof KalturaError ? err : new KalturaError({ type: 'about:blank', title: 'resume failed', code: 'resume_failed', detail: String(err && err.message || err) });
      this._endWith(e, 'resume_failed');
      throw e;
    } finally {
      this._resuming = false;
    }
  }

  /** The sticky id pinning this session to its server instance — persist it to resume the SAME session across a tab reload. */
  getStickyId() { return this._stickyId; }

  /** Keep the session/stickiness alive by re-polling capacity on the live socket. */
  keepAlive() { if (this._socket && this._socket.connected !== false) this._socket.emit('checkAvailability', {}); }

  /**
   * Push a screen-share still for vision analysis. Only valid when the agent has
   * screen-share analysis enabled (clientConfiguration.isScreenShareEnabled);
   * otherwise throws `capability_disabled` (`invalid_state` when not connected).
   * @param {ArrayBuffer|Uint8Array} data
   */
  sendScreenShot(data) { this._requireVision('isScreenShareEnabled', 'sendScreenShot'); this._socket.emit('userScreenShareShot', { data }); }

  /** True while a screen share started by `startScreenShare()` is running. */
  get screenSharing() { return !!this._screenShare; }

  /**
   * Share the user's screen with the agent. The browser shows its screen picker,
   * then the SDK sends a JPEG still every `intervalMs` until `stopScreenShare()`,
   * `disconnect()`, or the user ends the share from the browser. The agent sees
   * the stills as text, so an answer can lag a share by a few seconds.
   *
   * Needs the agent's `screenShare` setting on (`agents.create` / `agents.update`)
   * and a connected session. Otherwise it throws `capability_disabled` or
   * `invalid_state`. A cancelled picker throws `screen_share_denied`. A browser
   * without `getDisplayMedia` throws `screen_share_unsupported`. Does nothing when a share
   * is already running. Emits `screenShareChanged` with `{ active }` on start and stop.
   * Capture errors during a share arrive as a `warning` with code `screen_share_capture_failed`.
   *
   * @param {{stream?:MediaStream, intervalMs?:number, maxWidth?:number, quality?:number}} [opts]
   *   `stream`: a display stream you already hold, instead of showing the picker. The SDK
   *   does not stop its tracks. `intervalMs` (default 2000), `maxWidth` px (default 1500), `quality` JPEG 0 to 1 (default 0.5).
   * @returns {Promise<void>}
   */
  async startScreenShare(opts = {}) {
    this._requireVision('isScreenShareEnabled', 'startScreenShare');
    if (this._screenShare) return;
    const { intervalMs, maxWidth, quality } = { ...SCREEN_SHARE_DEFAULTS, ...opts };
    const ownsStream = !opts.stream;
    let stream = opts.stream;
    if (!stream) {
      try { stream = await this._getDisplayMedia({ video: { width: { max: maxWidth } }, audio: false }); }
      catch (err) { throw err instanceof KalturaError ? err : screenShareError(err); }
    }
    const release = () => { if (ownsStream) stream.getTracks().forEach((t) => t.stop()); };
    try {
      this._requireVision('isScreenShareEnabled', 'startScreenShare');   // the session may have ended behind the picker
      if (this._screenShare) { release(); return; }
      const capturer = await this._screenCapture(stream, { maxWidth, quality });
      const share = { stream, capturer, timer: null, ownsStream, intervalMs };
      if (this.state !== 'connected' || this._screenShare) { capturer.close(); throw new KalturaError({ type: 'about:blank', title: 'not connected', code: 'invalid_state', detail: 'startScreenShare() lost its session while starting.' }); }
      this._screenShare = share;
      stream.getVideoTracks().forEach((t) => t.addEventListener?.('ended', () => { if (this._screenShare === share) this.stopScreenShare(); }));
      this._socket.emit('screenShareStarted', {});
      this._socket.emit('userScreenSharePendingImage', {});
      this.emit('screenShareChanged', { active: true });
      this._screenShareTick(share);
    } catch (err) {
      release();
      throw err;
    }
  }

  /** Stop a screen share started by `startScreenShare()`. Does nothing when none is running. Emits `screenShareChanged` with `{ active: false }`. */
  stopScreenShare() {
    if (!this._screenShare) return;
    const socket = this._socket;
    this._endScreenShare();
    socket?.emit?.('screenShareStopped', {});
  }

  /** Grab and send one still, then schedule the next. One in flight at a time. @param {NonNullable<KalturaAvatarSession['_screenShare']>} share */
  async _screenShareTick(share) {
    share.timer = null;
    if (this._screenShare !== share) return;
    try {
      const data = await share.capturer.grab();
      if (this._screenShare === share) this._socket?.emit('userScreenShareShot', { data });
    } catch (err) {
      this.emit('warning', { code: 'screen_share_capture_failed', message: `A screen share frame could not be captured: ${err?.detail || err?.message || err}` });
    }
    if (this._screenShare === share) share.timer = setTimeout(() => this._screenShareTick(share), share.intervalMs);
  }

  /** Stop the capture loop and release the stream and frame grabber. No socket traffic. */
  _endScreenShare() {
    const share = this._screenShare;
    if (!share) return;
    this._screenShare = null;
    if (share.timer) clearTimeout(share.timer);
    try { share.capturer.close(); } catch { /* already closed */ }
    if (share.ownsStream) share.stream.getTracks().forEach((t) => t.stop());
    this.emit('screenShareChanged', { active: false });
  }

  /**
   * Emit the session's FULL genie context to the `updateGenieContext` socket
   * event (see docs/wire-protocol/events-catalog.md): the canonical
   * `request_vars` map, this session's own capabilities, and the join-time
   * `cfg.contextId`/`cfg.contextType` when set. Every emit carries all of them,
   * never only `{request_vars}`. Only
   * the session's OWN remembered capabilities are re-sent, never
   * caller-supplied ones, so this is not a second client-side path into the
   * capability gate.
   */
  _emitGenieContext() {
    /** @type {Record<string, any>} */
    const payload = {
      capabilities: { ...this._capabilities },
      request_vars: sanitizeJson(this._requestVars || {}),
    };
    if (this._contextId != null) payload.contextId = this._contextId;
    if (this._contextType != null) payload.contextType = this._contextType;
    this._socket.emit('updateGenieContext', payload);
  }

  /**
   * Inject a structured context payload the brain reads as live grounding for
   * the next turns — e.g. the data behind the slide currently on screen (a
   * presenter pattern). Convenience sugar over {@link updateRequestVars}: the
   * object is JSON-stringified and merged into the session's `request_vars`
   * map as the `page_context` variable, so the intellect's prompt must
   * reference `{{page_context}}` (see the management module's page-context
   * prompt preset) and the intellect must allow client variables. This is
   * CONTEXT, not speech: it does not make the avatar talk (use {@link speak}
   * for that). Because it rides `request_vars`, the SDK resends the payload
   * automatically on reconnect, so no re-push is needed. APP-initiated (correctly UNGATED, the `_gateAgentAction`
   * guardrail is for AGENT-pushed actions, not your own calls).
   * @param {object} data Arbitrary JSON context for the current page/slide.
   */
  setDynamicPrompt(data) {
    this._requireConnected('setDynamicPrompt');
    this._touchActivity();
    // Scrub prototype-pollution keys before serializing, so an app passing a
    // server-derived object can't inject __proto__/constructor (OWASP
    // deserialization). NOTE: object-injection defense, NOT prompt-injection
    // defense — don't put unsanitized end-user free text (or secrets/authz)
    // in the payload (LLM01/LLM07; see SECURITY.md).
    this._requestVars = { ...(this._requestVars || {}), page_context: JSON.stringify(sanitizeJson(data) ?? null) };
    this._emitGenieContext();
  }

  /**
   * Notify the brain that the user clicked a GenUI element (link/button/card) it
   * rendered — so it can react ("html-element-click" trigger). APP-initiated
   * (correctly UNGATED — `_gateAgentAction` gates AGENT-pushed actions, not this).
   * @param {object} info e.g. `{ htmlText }`
   */
  notifyHtmlElementClick(info) {
    this._requireConnected('notifyHtmlElementClick');
    this._touchActivity();
    this._socket.emit('onHtmlElementClick', sanitizeJson(info || {}));
    this._repeatGuard.startOver();
    this._turnMonitor.sent(); this._turnBoundary.sent();   // a click the agent answers is a request, like typed text
  }

  /**
   * Send the viewer's structured-data-form values to the server. Emits `setFormLeadInfo`
   * on the socket and returns nothing. The agent does NOT see the values:
   * send them in a message (`speak()`) or as request variables
   * (`updateRequestVars()`) to make the agent act on them. Logs one
   * `console.warn` per session the first time it is called. APP-initiated, so it
   * is UNGATED: the `_gateAgentAction` guardrail is for AGENT-pushed actions,
   * not your own calls.
   * @param {object} values e.g. `{ email, phone }` or any other configured fields
   */
  submitStructuredDataForm(values) {
    this._requireConnected('submitStructuredDataForm');
    this._touchActivity();
    if (!this._warned.has('form-not-seen')) {
      this._warned.add('form-not-seen');
      if (typeof console !== 'undefined') console.warn(FORM_NOT_SEEN_MSG);
    }
    this._socket.emit('setFormLeadInfo', sanitizeJson(values || {}));
  }

  /**
   * Update the `{{var}}` `request_vars` map for the rest of this live
   * session — the mid-session peer of the join-time `cfg.requestVars`
   * constructor option. MERGE semantics: the vars you pass are merged into the
   * session's canonical map (send a delta; existing keys you omit are kept,
   * keys you pass are overwritten), then the FULL map is emitted via
   * {@link _emitGenieContext}, which keeps reconnects consistent (the same
   * canonical map rides every `buildJoin`). To clear a var, overwrite it (e.g. with `''` or
   * `null`); new threads always start blank.
   *
   * Use for personalization (viewer name, account tier) and any `{{var}}` the
   * intellect's prompts, api-tools, or MCP headers reference. For a large
   * structured page/slide context blob, {@link setDynamicPrompt} is sugar over
   * this method's `page_context` variable.
   *
   * Reuses {@link import('../management/conversations.js').assertRequestVars}
   * It rejects a `sys__*`/`secrets` key or a non-scalar value BEFORE
   * the socket emit. Never accepts a caller-supplied `capabilities` key:
   * the emit re-sends only the session's own join-time capabilities (see
   * {@link _emitGenieContext}), so this cannot become a second client-side
   * path into the capability gate.
   *
   * Requires the intellect's `allow_client_variables` gate to be ON (it is on by default; see docs/DYNAMIC-DATA-INJECTION.md).
   * When it's OFF the turn fails as a SILENT EMPTY reply, no error surfaces (a `warning` with
   * `code: 'empty_turn_with_request_vars'` is emitted once per session).
   * @param {Record<string, string|number|boolean|null>} vars
   * @example
   * session.updateRequestVars({ user_name: 'Ada', account_tier: 'enterprise' });
   */
  updateRequestVars(vars) {
    this._requireConnected('updateRequestVars');
    const checked = assertRequestVars(vars, 'updateRequestVars');
    this._touchActivity();
    this._requestVars = { ...(this._requestVars || {}), ...(checked || {}) };
    this._emitGenieContext();
  }

  /**
   * Register a handler for an AGENT-initiated client-side command — a native
   * function-calling tool the brain invokes (an intellect `tools` entry, e.g. a
   * {@link import('../management/tools.js').client} tool). When the LLM calls
   * `name`, its parsed `{args}` arrive here; run whatever JS you like (navigate a
   * deck, call a page function, inject content). The tool call rides a SILENT
   * `type:"tool"` segment — it never reaches the voice track — so the audio stays
   * clean while the structured command drives your UI.
   *
   * Fires AFTER the `onAgentAction` guardrail (a vetoed/allow-listed-out command
   * never dispatches) and AT MOST ONCE PER TURN per identical call (the same
   * segment can re-arrive on the live socket; dedup resets each turn). Multiple
   * handlers for one name all run, in registration order; a throwing handler is
   * isolated (logged, others still run). Returns an unsubscribe function.
   *
   * A handler's return value (or thrown/rejected error) is captured and re-emitted
   * as `'toolCallResult'` — `{call, ok:true, value}` for a non-`undefined`
   * return/resolve, `{call, ok:false, error}` for a throw/reject. A handler
   * returning `undefined` (the common case — most handlers just act, nothing to
   * report) emits no result event; this is LOCAL only (app-observable) — it does
   * NOT change what the brain sees UNLESS the tool was built with
   * `waitForResponse:true`, in which case the handler must call
   * `session.respondToTool(call.toolMetadata.id, ...)` to give the brain a real
   * result (see {@link respondToTool}). Async (Promise-returning) handlers are
   * supported; their result arrives once settled, after this call already returned.
   *
   * For the headless / SSE path use `collectConverse(...).toolCalls` or
   * {@link import('../core/stream.js').parseToolCall} — this is the live-socket peer.
   *
   * An optional third `argsSchema` — the SAME `args` object already declared in
   * {@link import('../management/tools.js').client}'s `args` — enables a
   * dispatch-time check of `call.args` (type/required/enum on top-level keys, via
   * {@link import('../core/stream.js').validateToolArgs}) BEFORE any
   * handler for `name` runs. A mismatch never reaches a handler: it's dropped and
   * re-emitted as `'toolCallInvalid'` (`{call, errors}`) instead of `'toolCall'`,
   * so a malformed call surfaces as a typed error instead of a repeated-retry spiral.
   * Registering more than once for the same `name` with different schemas is
   * last-write-wins (one check runs per call, not per handler); omit it (or pass
   * nothing) for no behavior change.
   *
   * @param {string} name The tool name the brain calls (e.g. `navigate_to_slide`).
   * @param {(args:object, call:{name:string,args:object,raw:string})=>unknown} handler
   * @param {Record<string, import('../core/stream.js').ToolArgSchema>} [argsSchema]
   * @returns {() => void} unsubscribe
   * @example
   * session.onToolCall('navigate_to_slide', ({ slide_num }) => deck.goTo(slide_num));
   * session.onToolCall('create_slide', (slide) => deck.append(slide));
   * // with a dispatch-time arg check:
   * session.onToolCall('navigate_to_slide', ({ slide_num }) => deck.goTo(slide_num),
   *   { slide_num: { type: 'int', required: true } });
   * session.on('toolCallInvalid', ({ call, errors }) => console.warn(call.name, errors));
   * // or listen broadly:
   * session.on('toolCall', ({ name, args }) => console.log(name, args));
   * session.on('toolCallResult', ({ call, ok, value, error }) => console.log(call.name, ok, value ?? error));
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
   * Drop pending tool-ACK entries older than {@link PENDING_TOOL_ACK_MAX_AGE_MS}
   * Called on every new `waitForResponse:true` dispatch so
   * the Map self-bounds even in a long-lived session whose app never calls
   * `respondToTool()` for some call. Cheap (one Map scan) and only ever runs when
   * a fresh entry is about to be added, so it costs nothing on sessions that never
   * use `waitForResponse:true`.
   */
  _sweepStalePendingToolAcks() {
    const now = this._now();
    for (const [id, pending] of this._pendingToolAcks) {
      if (now - pending.at > PENDING_TOOL_ACK_MAX_AGE_MS) this._pendingToolAcks.delete(id);
    }
  }

  /**
   * Dispatch a parsed tool call to the `'toolCall'` event + any onToolCall(name)
   * handlers, deduped within the turn. Dedup is SEMANTIC (name + sorted-key JSON of
   * args), not on the raw wire string — an LLM retry of the identical logical call can
   * arrive with non-deterministic JSON key order (e.g. `{"reason":..,"slide_num":..}`
   * vs `{"slide_num":..,"reason":..}`), which byte-string dedup would fail to catch.
   * Returns `true` for a new call (handlers ran, or an invalid-args call was
   * re-emitted as `'toolCallInvalid'`) and `false` for a duplicate retry (dropped).
   * The spiral counter (`_checkToolSpiral`) counts raw segments independent of this
   * return value; see its own doc comment.
   *
   * Each handler's return value/throw is captured and re-emitted as `'toolCallResult'`
   * (see `onToolCall`'s doc comment for the shape and its local-only scope).
   *
   * If a schema was registered for `call.name` (via `onToolCall`'s 3rd param), `call.args`
   * is checked BEFORE any handler runs — a mismatch is dropped (no handler
   * invoked, no 'toolCall' emitted) and re-emitted as `'toolCallInvalid'` instead. Still
   * counted into the per-turn dedup set first, so a repeated invalid call doesn't re-fire
   * the event every retry.
   *
   * A valid call that has already run `toolRepeatLimit` times with no user input in between is not run
   * either. It is re-emitted as `'toolCallStopped'` (`{call, count, limit}`).
   * @param {import('../core/stream.js').ToolCall} call
   * @returns {boolean}
   */
  _dispatchToolCall(call) {
    if (!call || typeof call.name !== 'string') return false;
    const key = `${call.name}:${canonicalJson(call.args || {})}`;
    if (this._firedToolCalls.has(key)) return false;   // already handled this turn
    this._firedToolCalls.add(key);
    this._turnDispatchedToolNames.add(call.name);
    // Fused segment (parseToolCall's `fusedArgs`): the earlier arg objects belong to other
    // tools. Queue them for `_recoverFusedToolResponse` to attribute and dispatch as the
    // `type:"tool_response"` names stream in right after this segment.
    if (Array.isArray(call.fusedArgs) && call.fusedArgs.length) this._pendingFusedBlobs.push(...call.fusedArgs);
    this._touchActivity();
    // A wait_for_response:true call blocks the brain until respondToTool(id, ...) POSTs an
    // ACK: track it so respondToTool can validate the id and so it's provably
    // bounded (cleared on ACK, wholesale on disconnect()/cold-reconnect, and swept
    // by age here + in respondToTool so a caller that never ACKs can't grow the Map unbounded).
    const waits = !!(call.toolMetadata?.waitForResponse && call.toolMetadata.id);
    if (waits) {
      this._sweepStalePendingToolAcks();
      this._pendingToolAcks.set(call.toolMetadata.id, { name: call.name, at: this._now(), numberKeys: formNumberKeys(call) });
      this._replyWaitsForApp = true;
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
      this._log('warn', `tool call "${call.name}" was not run: it already ran ${this._toolRepeatLimit} times since the last user input the SDK saw (toolRepeatLimit). A handler that answers the call with speak() causes this. For user input the SDK cannot see, send it with { fromUser: true }`);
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

  /**
   * Recover a fused-segment blob (see `_dispatchToolCall`'s `_pendingFusedBlobs`)
   * using a `type:"tool_response"` segment's tool name as the attribution signal.
   * The SDK pairs the first pending blob with the first `tool_response` name that
   * has not been dispatched this turn. A name already in `_turnDispatchedToolNames`
   * (the printed name from the `type:"tool"` segment itself, or a prior recovery)
   * is skipped rather than double-dispatched. No-op when nothing is pending.
   * @param {string|null} name
   */
  _recoverFusedToolResponse(name) {
    if (!name || !this._pendingFusedBlobs.length || this._turnDispatchedToolNames.has(name)) return;
    const args = this._pendingFusedBlobs.shift();
    this._dispatchToolCall({ name, args, raw: `${name} ${canonicalJson(args)}` });
  }

  /**
   * Register a handler for the OAuth2 consent-redirect event — the same
   * `type:"interruption"`/`metadata.subtype:"oauth_required"` segment
   * ({@link import('../core/stream.js').parseOAuthRequired}) raised for both
   * `api`-tool OAuth2 and MCP server OAuth2 (the one shared backend mechanism —
   * see [MCP-INTEGRATIONS.md](../../docs/MCP-INTEGRATIONS.md)). Works the same in
   * text/chat and avatar/voice sessions.
   *
   * Fires at most once per distinct `authUrl` per turn (the same interruption
   * segment can re-arrive on the live socket; dedup resets each turn, mirroring
   * `onToolCall`). Multiple handlers all run, in registration order; a throwing
   * handler is isolated (logged, others still run). Returns an unsubscribe
   * function.
   *
   * A handler's return value (or thrown/rejected error) is captured and
   * re-emitted as `'oauthRequiredResult'` — `{result, ok:true, value}` for a
   * non-`undefined` return/resolve, `{result, ok:false, error}` for a
   * throw/reject. A handler returning `undefined` (the common case — most
   * handlers just open `result.authUrl` in a new tab/window) emits no result
   * event.
   *
   * For the headless / SSE path use `collectConverse(...).oauthRequired` or
   * {@link import('../core/stream.js').parseOAuthRequired} — this is the
   * live-socket peer. Render the redirect the same way you'd render a link
   * card — see the `show-link` GenUI widget
   * (`@kaltura/intelligent-agents/experience/genui`) for that pattern.
   *
   * @param {(result:{authUrl:string,toolName:string|null,toolDisplayName:string|null})=>unknown} handler
   * @returns {() => void} unsubscribe
   * @example
   * session.onOAuthRequired(({ authUrl, toolDisplayName }) => {
   *   window.open(authUrl, '_blank');
   *   showBanner(`Sign in to ${toolDisplayName || 'continue'}`);
   * });
   * session.on('oauthRequired', ({ authUrl }) => console.log('consent needed:', authUrl));
   */
  onOAuthRequired(handler) {
    if (typeof handler !== 'function') throw new KalturaError({ type: 'about:blank', title: 'bad onOAuthRequired', code: 'bad_request', detail: 'onOAuthRequired(handler) needs a handler function.' });
    this._oauthRequiredHandlers.push(handler);
    return () => { const i = this._oauthRequiredHandlers.indexOf(handler); if (i >= 0) this._oauthRequiredHandlers.splice(i, 1); };
  }

  /**
   * Dispatch a parsed OAuth consent-redirect to the `'oauthRequired'` event +
   * any `onOAuthRequired` handlers, deduped within the turn by `authUrl` (see
   * `onOAuthRequired`'s doc comment). Mirrors `_dispatchToolCall`'s shape.
   * @param {{authUrl:string,toolName:string|null,toolDisplayName:string|null}} result
   */
  _dispatchOAuthRequired(result) {
    if (!result || typeof result.authUrl !== 'string') return;
    if (this._firedOAuthRequired.has(result.authUrl)) return;
    this._firedOAuthRequired.add(result.authUrl);
    this._touchActivity();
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

  /**
   * ACK a `wait_for_response:true` client tool call — POSTs
   * to `<genieUrl>/assistant/tool_response` so the agent can continue the turn
   * with your real result. **If you set `waitForResponse:true` on a
   * {@link import('../management/tools.js').client} tool, you MUST call this.**
   * An unacknowledged call is not reported as a failure, so skipping this
   * produces silently-wrong output.
   *
   * Takes the id from `call.toolMetadata.id` (the `onToolCall`/`toolCall`-event
   * call object), not a separate lookup — mirrors how the call arrived.
   *
   * Degrades gracefully for an id that is unknown, already ACK'd, arrived
   * after this session cold-reconnected (its pending-ACK Map is cleared on
   * disconnect/cold-reconnect), or is older than 10 minutes (the SDK drops
   * pending entries the app never acknowledges): returns a typed
   * `{ok:false, reason:'unknown_or_stale'}` rather than throwing or hanging.
   *
   * `{ok:true}` means the POST returned a 2xx status. An HTTP 4xx/5xx response returns
   * `{ok:false, reason:'http_error', status}`. Retry with the same id only after a 422, 413 or 5xx.
   * A 404 is final (another user's token, already answered, or timed out) and drops the pending call.
   * A POST with no answer in 15 s returns `{ok:false, reason:'timeout'}` and also keeps the call pending.
   * @param {string} id `call.toolMetadata.id` from the tool call being acknowledged.
   * @param {object|null} response JSON-serializable result the brain should see: a plain object, or `null` to skip
   *   (the agent is told the user did not submit; use it to close a form). For a form, the object is the field values by key.
   * @returns {Promise<{ok:boolean, reason?:string, status?:number}>} `reason` is `'unknown_or_stale'` (no pending
   *   ACK for `id`, or it is older than 10 minutes), `'session_rebuilt'`
   *   (a cold reconnect landed while the POST was in flight), `'http_error'` (with the HTTP `status`) or
   *   `'timeout'` (no answer in 15 s).
   * @throws {KalturaError} `invalid_state` when the session is not connected; `bad_request`
   *   for an empty `id` or a `response` that is not a plain object or `null`.
   * @example
   * session.onToolCall('save_progress_note', (args, call) => {
   *   const saved = db.save(args.note);
   *   if (call.toolMetadata?.waitForResponse) {
   *     session.respondToTool(call.toolMetadata.id, { status: saved ? 'ok' : 'failed' });
   *   }
   * });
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
    this._touchActivity();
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
    // A cold reconnect mid-flight replaced the session this POST targeted.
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
   * Circuit breaker for a runaway tool-call spiral (see `_toolSpiralLimit`). Counts
   * every RAW `type:"tool"` segment in the turn (dedup-INDEPENDENT — a spiral IS
   * repeats of the same call, which `_dispatchToolCall` already drops before
   * handlers run, so counting only new dispatches would never trip). Once the
   * per-turn limit is crossed, fires `toolSpiralDetected` exactly once for the
   * turn — SIGNAL ONLY, the app decides how to react. It does not call
   * `interrupt()`: interrupting a server-side spiral has no effect on the brain's
   * own generation and can truncate narration that would otherwise complete
   * correctly. The counter that actually forces recovery is the session-scoped
   * one in `_checkHardToolSpiral` — see there for the real fix.
   */
  _checkToolSpiral() {
    if (!this._toolSpiralLimit) return;
    this._turnToolSegCount++;
    this._sessionToolSegCount++;
    if (!this._toolSpiralSignaled && this._turnToolSegCount >= this._toolSpiralLimit) {
      this._toolSpiralSignaled = true;
      this._audit('tool.spiral_detected', 'fail', { count: this._turnToolSegCount });
      this.emit('toolSpiralDetected', { count: this._turnToolSegCount, limit: this._toolSpiralLimit });
    }
    this._checkHardToolSpiral();
  }

  /**
   * Hard-recovery escalation (see `_hardToolSpiralLimit`). Fires once per spiral —
   * `_hardSpiralRecovering` guards re-entry until perceivable output clears the
   * counter — and forces `_coldReconnect()` rather than relying on `interrupt()`
   * again, since the soft signal has no effect on a server-side spiral already
   * past the soft threshold. Also
   * force-settles the app-visible "waiting on the brain" state immediately, since
   * a rebuilt socket abandons the stuck turn rather than ever resolving it.
   * `toolSpiralRecovering` carries `lastTurnText` (the tracked stuck turn, if any) so an
   * app can react even with `recoverFromSpiral:false`; `_coldReconnect` reads the same
   * field off `this` to actually resend it when the option is on (default).
   */
  _checkHardToolSpiral() {
    if (!this._hardToolSpiralLimit || this._hardSpiralRecovering) return;
    if (this._sessionToolSegCount < this._hardToolSpiralLimit) return;
    this._hardSpiralRecovering = true;
    this._audit('tool.spiral_hard_recovery', 'fail', { count: this._sessionToolSegCount, limit: this._hardToolSpiralLimit });
    this.emit('toolSpiralRecovering', { count: this._sessionToolSegCount, limit: this._hardToolSpiralLimit, lastTurnText: this._lastTurnText });
    this._clearBrainWatchdog();
    this._settleResponsePending();
    if (this.state === 'connected') this._coldReconnect('tool_spiral_hard_limit').catch((e) => this._log('error', 'toolSpiralRecovering cold reconnect failed', e));
  }

  /**
   * Read-only capability surface derived from the agent's clientConfiguration
   * (least-privilege visibility — LLM06). e.g. `{ screenShare, cameraAnalysis,
   * webSearch, interruptions, tapToTalk }`. Available after connect. `tapToTalk`
   * reflects the session's input mode (push-to-talk vs open mic): the agent's configured
   * mode, or the last `setTapToTalkMode()`. Apps can use it to decide whether
   * `startTapToTalk()`/`endTapToTalk()` should be the primary voice control or an
   * optional secondary one.
   */
  get capabilities() {
    const c = this._clientConfig || {};
    return {
      screenShare: !!c.isScreenShareEnabled,
      cameraAnalysis: !!c.isCameraAnalysisEnabled,
      webSearch: !!c.isWebSearchEnabled,
      interruptions: c.interruptionsEnabled !== false,
      tapToTalk: !!c.isTapToTalk,
    };
  }

  /**
   * Tear down the WHEP resource, peer connections, mic, socket, and drop the token. Always
   * call when done. Idempotent — repeat calls no-op. Safe mid-connect and mid-reconnect: an
   * in-flight `connect()` rejects with `connect_failed` and no `error` event follows.
   * @param {{final?:boolean, reason?:string}} [opts]  `final` (default true) signals genie
   *   that the conversation is truly over (`POST {genieUrl}/thread/session_completed`); pass
   *   `{final:false}` for an internal teardown that isn't a real end (e.g. a mode switch
   *   elsewhere preserving thread continuity). `reason` rides the `session.complete` audit event.
   */
  disconnect(opts = {}) {
    if (this.state === 'disconnected') {
      // A prepare() after the last session: close its socket and drop what it received.
      if (this._prep) { this._dropPrepared(); this._fallbackBad = false; this._token = null; }
      return;
    }
    this._setState('disconnecting');
    // The WHEP resource is released by `_teardownTransports()` below, alongside the peer it
    // belongs to. Fire the completion signal before the token is dropped: `finalize()` reads
    // the token synchronously before its first await.
    if (opts.final !== false) this._completer.finalize(opts.reason || 'disconnect').catch(() => {});
    this._teardownTransports();
    this._token = null;   // don't hold the secret past the session (NIST AC-6/SC-4; bounded blast radius)
    this._audit('session.disconnect', 'success', {});
    this._setState('disconnected');
  }

  /**
   * Send the "conversation is truly over" signal to genie without tearing anything down —
   * for apps with their own teardown flow (server-side, logout hooks, cross-device end-session
   * buttons a same-device `BroadcastChannel` can't see). Idempotent while connected: a call
   * after the signal was already sent (by an earlier call or a page-lifecycle send) resolves
   * `{ok:true, reason:'already_sent'}`. After `disconnect()` it throws `invalid_state`.
   * Failures resolve, they do not throw: `{ok:false, reason}` with `reason` one of `disabled`,
   * `no_thread`, `no_token`, `http_error` (plus `status`), `network_error`. When another open
   * tab of the same thread remains, it resolves `{ok:true, reason:'suppressed', peers}` and
   * sends nothing.
   * @returns {Promise<{ok:boolean, reason?:string, peers?:number, status?:number}>}
   * @throws {KalturaError} `invalid_state` when the session has already disconnected.
   */
  async completeThread() {
    if (this.state === 'disconnected') throw new KalturaError({ type: 'about:blank', title: 'not connected', code: 'invalid_state', detail: 'completeThread() requires a session that has not already disconnected.' });
    return this._completer.finalize('manual');
  }

  /** Emit a one-time warning through the logger. @param {string} key @param {string} msg @param {string} [tag] */
  _warnOnce(key, msg, tag = '[security] ') { if (this._warned && !this._warned.has(key)) { this._warned.add(key); this._log('warn', tag + msg); } }

  /**
   * Diagnose the silent-empty-turn failure mode: with the
   * intellect's `allow_client_variables` gate OFF, a converse call that sends
   * request variables (join `requestVars`, `updateRequestVars`,
   * `setDynamicPrompt`) can complete with NO output and NO error. Called on turn end. When the turn produced no
   * perceivable output while request variables are in play, emits a typed
   * `warning` event (`code: 'empty_turn_with_request_vars'`, with the var
   * KEYS only — never values) at most once per session. A single empty turn
   * can be benign (barge-in races), so this is a diagnostic, never an error.
   */
  _checkEmptyTurn() {
    if (this._turnSawOutput) return;
    this._turnSawOutput = true;  // agent_end_turn + stvFinishedGenerating can both fire for one turn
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

  /** The per-session agent config received at step 3 (read-only). */
  get clientConfig() { return this._clientConfig; }

  /** The partner id this session connected with (read-only) — lets a consumer (e.g. `ExperienceRenderer`) fall back to it instead of re-passing it. @returns {string} */
  get partnerId() { return this._partnerId; }

  /**
   * Whether the user's mic is currently sending audio (read-only). Reflects
   * unmute() (true) vs mute() (false). Starts true.
   * @returns {boolean}
   */
  get micEnabled() { return this._micEnabled; }

  /**
   * Whether a mic stream is live on this session (read-only). Becomes true when the mic
   * attaches (the `micStarted` event): during or shortly after an immediate-mode `connect()`,
   * or when {@link KalturaAvatarSession#startMic} resolves. Stays false after a mic `warning`
   * until `startMic()` succeeds. Distinct from {@link micEnabled}, which tracks
   * mute()/unmute() intent.
   * @returns {boolean}
   */
  get micStarted() { return !!this._micStream; }

  /**
   * The conversation thread id (read-only). `undefined` until the server
   * assigns one on the first turn, unless the session was seeded with
   * `cfg.threadId`. Hand this to another transport (e.g. a
   * `KalturaChatSession`) to continue the same conversation there.
   * @returns {string|undefined}
   */
  get threadId() { return this._threadId; }

  /**
   * The element currently rendering the avatar (from `cfg.videoEl` or {@link KalturaAvatarSession#setVideoEl}),
   * or `null` on the headless/custom-render path. Single source of truth for the element the
   * WHEP downlink assigns `srcObject` to — lets a plugin (e.g. `./experience/chroma-key`)
   * verify it was handed the session's own video element.
   * @returns {HTMLVideoElement|null}
   */
  get videoEl() { return this._avatarMedia.videoEl; }

  /**
   * The dedicated audio element (from `cfg.audioEl` or {@link KalturaAvatarSession#setAudioEl}),
   * or `null` when the audio track plays through `videoEl` (the default).
   * @returns {HTMLAudioElement|null}
   */
  get audioEl() { return this._avatarMedia.audioEl; }

  /**
   * One MediaStream holding every live downlink track (video + audio), or `null` before the
   * first track lands and after disconnect. Stable across media recovery: tracks are swapped
   * inside it, so hand it to a `MediaRecorder`, Web Audio graph, or a second element once.
   * @returns {MediaStream|null}
   */
  get avatarStream() { return this._avatarMedia.stream; }

  /**
   * Render the avatar on a different element (or `null` to stop rendering). Safe in any
   * state: the old element's `srcObject` is cleared, the new one is bound with one
   * `srcObject` write and one `play()` when the downlink is live.
   * @param {HTMLVideoElement|null} el
   * @returns {void}
   * @throws {KalturaError} `bad_request` when `el` is not `null` or a media element.
   */
  setVideoEl(el) { this._avatarMedia.setVideoEl(el); }

  /**
   * Play the avatar's audio through a dedicated element (split mode), or pass `null` to
   * merge it back into `videoEl`. Safe in any state; stored mute/volume/output device follow
   * the audio.
   * @param {HTMLAudioElement|null} el
   * @returns {void}
   * @throws {KalturaError} `bad_request` when `el` is not `null` or a media element.
   */
  setAudioEl(el) { this._avatarMedia.setAudioEl(el); }

  /** Mute the avatar's audio output (the element carrying the audio track). Unrelated to the microphone (`mute()`). @returns {void} */
  muteAudioOutput() { this._avatarMedia.setMuted(true); }
  /** Unmute the avatar's audio output. @returns {void} */
  unmuteAudioOutput() { this._avatarMedia.setMuted(false); }
  /**
   * Set the avatar's playback volume, `0`..`1` (clamped). Applied to the element carrying
   * the audio track and re-applied when that element changes.
   * @param {number} volume
   * @returns {void}
   * @throws {KalturaError} `bad_request` when `volume` is not a finite number.
   */
  setAudioOutputVolume(volume) { this._avatarMedia.setVolume(volume); }
  /** @returns {boolean} Whether the avatar's audio output is muted. */
  get audioOutputMuted() { return this._avatarMedia.muted; }
  /** @returns {number} The avatar's playback volume, `0`..`1`. */
  get audioOutputVolume() { return this._avatarMedia.volume; }

  /**
   * Retry playback after the browser blocked autoplay (a `warning` with code
   * `playback_blocked`). Call from a click or keypress handler.
   * @returns {Promise<boolean>}  `true` when every bound element is playing afterwards.
   */
  startPlayback() { return this._avatarMedia.resumePlayback(); }

  // ─────────────────────────── internals ───────────────────────────

  /** socket.io options for every socket this session opens (connect, cold reconnect, capacity wait). */
  _socketOptions() {
    return {
      path: '/socket.io', transports: ['websocket'],
      reconnection: true, reconnectionAttempts: this._maxReconnect,
      reconnectionDelay: this._reconnectionDelay, reconnectionDelayMax: this._reconnectionDelayMax,
      auth: { token: this._token },
      query: { partnerId: this._partnerId, billed_client: '', stickyId: this._stickyId, level: 'published', debugMode: true, sdk: SDK_VERSION },
    };
  }

  /** Remove every listener this session put on `socket`, the catch-all one too. @param {any} socket */
  _unwireSocket(socket) {
    const onAny = this._anyListeners.get(socket);
    if (onAny) { socket.offAny?.(onAny); this._anyListeners.delete(socket); }
    socket.removeAllListeners?.();
  }

  /** @param {any} socket */
  _wireSocket(socket) {
    // TURN credentials can arrive on any event: look at every one, before the regular listeners.
    if (typeof socket.onAny === 'function') {
      const onAny = (/** @type {string} */ event, /** @type {any[]} */ ...args) => this._harvestTurn(socket, event, args[0]);
      this._anyListeners.set(socket, onAny);
      socket.onAny(onAny);
    } else for (const ev of TURN_SETUP_EVENTS) socket.on(ev, (/** @type {any} */ p) => this._harvestTurn(socket, ev, p));
    socket.on('connect', () => {
      this._mark('socketOpen');
      this.emit('connectivityChanged', { channel: 'socket', state: 'connected' });
      // A `connect` while we were 'reconnecting' is a Socket.IO reconnection. Whether the
      // SESSION survived depends on `socket.recovered`:
      //   recovered === true  → connection-state recovery succeeded: the server replayed
      //     buffered packets. The live STV/ASR session + state are intact, so do NOT re-join,
      //     just return to 'connected'.
      //   recovered !== true  → a brand-new socket: the old session is gone. We must COLD-reconnect (re-join → new session → rebuild
      //     transports, replaying threadId). Silently treating this as recovered leaves a
      //     "connected" session that is actually dead (no media, no brain).
      if (this.state === 'reconnecting') {
        this._clearReconnectTimer();
        if (socket.recovered === true) {
          this._reconnectAttempt = 0;
          this._setState('connected');
          this.emit('reconnected', { recovered: true });
          // Connection-state recovery only proves the SOCKET survived — the separate STV/ASR
          // WebRTC peers can independently have gone 'failed'/'disconnected' during the same
          // outage (their own ICE, not multiplexed over the socket). Mirrors the online-event
          // nudge in _wireNetwork: without this, a channel silently stuck in ICE_DOWN never
          // recovers until some LATER unrelated trigger stumbles onto it — e.g. the avatar
          // video staying frozen with the session otherwise reporting 'connected'.
          for (const ch of /** @type {readonly ('asr'|'stv')[]} */ (['asr', 'stv'])) { const pc = ch === 'asr' ? this._pcAsr : this._pcStv; if (pc && ICE_DOWN.has(pc.iceConnectionState)) this._recoverMedia(ch, pc); }
        } else {
          this._coldReconnect('socket recovery not available').catch((err) => this._endWith(err));
        }
      }
    });
    // socket.io exhausted its reconnection attempts — terminal, never a silent hang.
    socket.on('reconnect_failed', () => { if (this.state === 'reconnecting') this._endWith(new KalturaError({ type: 'https://docs.kaltura.com/agentic/errors/reconnect_failed', title: 'reconnect failed', code: 'reconnect_failed', phase: 'reconnect', retryable: true, detail: 'The connection could not be restored after repeated attempts.' }), 'reconnect_failed'); });
    socket.on('disconnect', (r) => {
      const recoverable = RECOVERABLE_DISCONNECT.has(r);
      this.emit('connectivityChanged', { channel: 'socket', state: 'disconnected', reason: r, recoverable, attempt: this._reconnectAttempt, maxAttempts: this._maxReconnect });
      if (this._prep && this._prep.socket === socket && this._prep.ready) this._dropPrepared();   // a prepared socket that dropped is useless: connect() starts fresh
      if (this.state !== 'connected' && this.state !== 'reconnecting') return;
      if (recoverable) {
        // Let socket.io's reconnection and connection-state recovery do their thing
        // (same-instance, bounded by reconnectWindowMs). We stay alive in 'reconnecting' and wait for a `connect` (above)
        // or the bounded window to expire — then end cleanly. NEVER hang here.
        this._reconnectAttempt++;
        this._setState('reconnecting');
        this._turnMonitor.reset(); this._turnBoundary.reset();
        this.emit('reconnecting', { reason: r, attempt: this._reconnectAttempt, maxAttempts: this._maxReconnect });
        this._armReconnectTimer();
      } else {
        // Non-recoverable (io server/client disconnect, namespace) → a clean terminal end,
        // not an error. Surface `ended {reason}` only (no spurious `error`).
        this._endWith(null, r);
      }
    });
    socket.on('connect_error', (e) => this.emit('error', new KalturaError({ type: 'about:blank', title: 'socket connect error', code: 'socket_error', detail: String(e && e.message || e) })));

    // Pause/resume lifecycle: a pause that EXPIRES
    // server-side releases STV+ASR but persists the session. It is NOT an 'ended'. resume()
    // then needs a fresh stvNewSession (handled in resume()).
    socket.on('pauseSessionExpired', (p) => {
      this._sessionReleased = true;
      /** @type {{type:'pause_expiry', message?:string, transcription?:unknown[]}} */
      const ev = { type: 'pause_expiry' };
      if (typeof p?.message === 'string') ev.message = p.message;
      if (Array.isArray(p?.transcription)) ev.transcription = p.transcription;
      this.emit('timeExpired', ev);
    });
    socket.on('sessionReadyForResume', () => { this._sessionReleased = true; this.emit('resumeReady', { ready: true }); });
    socket.on('resumingSession', () => this._setState('resuming'));
    socket.on('pauseExpiryWarning', (p) => this.emit('pauseExpiryWarning', { secondsRemaining: Number.isFinite(p?.secondsRemaining) ? p.secondsRemaining : undefined }));

    // Brain stream. Genuine visible/audible output proves the pipeline is alive → clear the
    // watchdog. EXCEPTION: `type:"tool"`/`"tool_response"` (and `"think"`) segments are SILENT
    // to the viewer by themselves — a tool-only turn produces no speech or visible content, so
    // it must not count as progress that clears the watchdog. A tool-eager brain can spiral on
    // the identical call for minutes with zero narration
    // (docs/CLIENT-COMMANDS.md "Tool spirals starve the voice"), so treating a tool segment
    // as proof of progress — even the FIRST one, not just a retry — would suppress
    // `brainStalled` for the entire spiral, leaving the viewer staring at a silently frozen
    // avatar with no warning. Only spoken/avatar/GenUI content settles the watchdog.
    // Server-pushed strings are untrusted LLM output → clamp length + strip control chars (LLM05).
    socket.on('agent_raw_text', async (p) => {
      this._turnBoundary.activity(p.speechId);
      let d; try { d = JSON.parse(p.delta); } catch { d = { type: 'text', content: p.delta }; }
      this._turnBoundary.segment(p?.speechId, d?.type);
      if (d && typeof d.content === 'string') d.content = clampInbound(d.content);
      if (d && d.threadId && !this._threadId) { this._threadId = d.threadId; this._completer.noteThreadId(this._threadId); }
      // The parsed delta never carries speechId (WIRE-PROTOCOL §4e's extra keys are
      // threadId/messageId/segmentStart/segmentEnd/isFinal, not speechId) — it lives only
      // on the outer agent_raw_text envelope (`p`). Attach it here so every emitted
      // brainSegment carries the same speechId as the turnStart/turnEnd bracketing it;
      // otherwise a SegmentAssembler consumer can never match a buffered widget's speechId
      // against onTurnEnd's real one, and every widget gets silently dropped.
      if (d && d.speechId === undefined) d.speechId = p?.speechId ?? null;
      // OWASP LLM06 Excessive Agency: gate AGENT-pushed actions (GenUI/structured-data/nav) before
      // they reach the app. Only engages when this segment classifies AS an action AND a
      // policy/hook is configured — otherwise default-allow keeps spoken/nav/GenUI flowing
      // untouched (existing integrations never see a behavior change). A vetoed action is
      // dropped: no brainSegment, so the app can't act on it.
      const action = classifyAgentAction(d);
      if (action && (this._agentActions || this._onAgentAction)) {
        if (!await this._gateAgentAction(action)) return;
        // Allowed GenUI/tool surfacing → observability-by-proxy audit (NOT a server tool-exec
        // log; use the brain's report/report-summary for authoritative analytics).
        if (action.type === 'render-genui' || action.type === 'structured-data-form') {
          this._audit('tool.invoke', 'success', { action: action.runtime || action.type });
        }
      }
      // Client-side command dispatch: a `type:"tool"` segment is a native
      // function call the host app handles in JS (navigate a deck, call a page fn,
      // inject content). Fire AFTER the gate (a vetoed action already returned), once
      // per turn, to onToolCall(name) handlers + the 'toolCall' event. This is the
      // ergonomic peer of the headless collectConverse().toolCalls.
      if (action && action.type === 'tool-call') {
        this._dispatchToolCall(action.payload);
        this._turnMonitor.toolCall(p?.speechId);
        this._checkToolSpiral();
      }
      // Fused-segment recovery (see `_dispatchToolCall`/`_recoverFusedToolResponse`):
      // a `tool_response` name attributes a queued blob to its tool. No-op when
      // `_pendingFusedBlobs` is empty.
      if (d && d.type === 'tool_response') this._recoverFusedToolResponse(parseToolResponseName(d));
      // OAuth2 consent redirect (api-tool or MCP alike — the one shared backend mechanism,
      // see onOAuthRequired's doc comment) rides this same segment stream as a
      // type:"interruption" delta. Detected here so it reaches onOAuthRequired handlers
      // identically in avatar/voice and text sessions.
      const oauth = parseOAuthRequired(d);
      if (oauth) this._dispatchOAuthRequired(oauth);
      // Watchdog clears ONLY on segments a viewer can actually perceive — spoken/avatar
      // content or a rendered GenUI widget. `tool`/`tool_response`/`think` never clear it,
      // so a tool-only spiral (first call included) still surfaces `brainStalled`. The
      // session-scoped hard-spiral counter (`_sessionToolSegCount`) rides the SAME
      // condition. It must NOT reset on agent_start_speech/turnStart but SHOULD reset once the
      // brain genuinely recovers.
      if (d && (SPOKEN_TYPES.has(d.type) || (action && action.type === 'render-genui'))) { this._clearBrainWatchdog(); this._sessionToolSegCount = 0; this._hardSpiralRecovering = false; this._turnSawOutput = true; }
      if (d && SPOKEN_TYPES.has(d.type)) this._turnMonitor.segment(typeof d.content === 'string' ? d.content : undefined, p?.speechId, d.type);
      // A `think` segment is the server acknowledging the turn — it is working, but has
      // produced nothing perceivable yet, so it ARMS the dead-air signal (a UI can show
      // "thinking" from here). The first real OUTPUT segment (avatar/text/tool/genui) settles it.
      // Both helpers are idempotent, so repeated think deltas and repeated output are no-ops.
      if (d?.type === 'think') this._armResponsePending();
      else if (d?.type) this._settleResponsePending();
      // The server reports a failed turn as an `error` segment and sends no end-of-speech for it.
      if (d?.type === 'error') this._failTurn(p?.speechId, d);
      // The reply now waits for the app, so typed text can go. After the settle above, so the
      // released turn keeps its own pending signal.
      if (this._replyWaitsForApp) {
        this._replyWaitsForApp = false;
        if (this._tapReply && this._tapReply.id !== null) this._tapReplied();
      }
      this.emit('brainSegment', d);
    });
    // NOTE: agent_start_speech (with its "preparing…"/think control) marks the START of the
    // thinking phase, NOT output — so it does NOT settle responsePending (that would clear the
    // signal during the very dead air it's meant to cover). It RE-ARMS the brain watchdog
    // (fresh full window) rather than clearing it outright: it fires once at the top of EVERY
    // turn, well before any tool spiral, so an outright clear here would disarm the watchdog
    // for the rest of the turn and mask the exact spiral it exists to catch (see
    // docs/CLIENT-COMMANDS.md "Tool spirals starve the voice"). A
    // fresh window still gives the brain reasonable ack-to-first-token grace without granting
    // it a free pass for the remainder of a long, silent turn. We settle responsePending, and
    // finally clear the watchdog, only on real output below: an avatar/text/GenUI content
    // segment, the avatar talking, turn end, or an interruption.
    // Per-turn state starts over only for a new REQUEST, as decided by `_turnBoundary` (see turn-boundary.js).
    // The server's `isNewTurn` cannot decide it: it is `false` for a command the user repeats and for the first
    // reply after an opening (so the repeat was dropped as a duplicate and `Presenter`, `SiteNavigator` and the
    // GenUI clear never started over), and `true` for a long spoken request that arrives in parts. A reply that
    // replaces one still in flight (a second send a moment later, tap-to-talk racing a typed send) is the SAME
    // request: clearing then would wipe the dedupe set under the first reply's already-fired calls, and promoting
    // the new speechId would play its captions and audio interleaved with the first.
    // `_pendingFusedBlobs`/`_turnDispatchedToolNames` are the exception:
    // they reset on EVERY agent_start_speech, isNewTurn or not. A fused-segment recovery is
    // scoped to its own ASR sub-turn, not the whole turnId — a name dispatched directly in
    // sub-turn 1 is a distinct call from that same name arriving fused in sub-turn 2's
    // segment, and a stale entry would skip the sub-turn-2 recovery.
    socket.on('agent_start_speech', (p) => {
      if (p?.speechId) this._replySpeechId = p.speechId;
      if (this._tapReply && this._tapReply.id === null && !isServerLine(p?.speechId)) this._tapReply.id = p?.speechId ?? '';
      this._armBrainWatchdog();
      this._pendingFusedBlobs = []; this._turnDispatchedToolNames.clear();
      const isNewTurn = this._turnBoundary.start({ speechId: p?.speechId, isNewTurn: p?.isNewTurn });
      this._repeatGuard.replyStarted(p?.speechId);
      if (isNewTurn) {
        if (!this._turnBoundary.keepCalls) this._firedToolCalls.clear();
        this._firedOAuthRequired.clear();
        this._turnToolSegCount = 0; this._toolSpiralSignaled = false;
        this._turnSawOutput = false;
        if (p?.speechId) this._tracker.beginUtterance(p.speechId);
      }
      this._turnMonitor.turnStart({ turnId: p?.turnId, speechId: p?.speechId, isNewTurn: p?.isNewTurn });
      this.emit('turnStart', { speechId: p?.speechId, turnId: p?.turnId, isNewTurn, serverIsNewTurn: p?.isNewTurn });
    });
    socket.on('agent_end_turn', (p) => {
      const stopped = !!this._tapReply?.stopped;   // the reply interrupt() stopped has ended
      if (!stopped && this._tapReply && this._tapReply.id === p?.speechId) this._armTapReplyTimer(TAP_REPLY_END_GRACE_MS);
      this._turnBoundary.ended(p?.speechId); this._settleResponsePending(); this._checkEmptyTurn();
      if (stopped) this._tapReplied();   // after the settle, so the released turn keeps its pending signal
      this.emit('turnEnd', { speechId: p?.speechId, turnId: p?.turnId });
    });
    socket.on('stvFinishedGenerating', (p) => { this._turnBoundary.activity(p?.speechId); this._settleResponsePending(); this._checkEmptyTurn(); this._turnMonitor.finishedGenerating(p?.speechId); this.emit('turnEnd', { speechId: p?.speechId }); });
    socket.on('generatingSpeech', (p) => {
      // The same line can arrive twice. Report it once.
      const line = `${p?.speechId}\n${p?.text}`;
      const repeat = !!p?.speechId && line === this._lastSpeechLine;
      this._lastSpeechLine = line;
      this._turnBoundary.speech(p?.speechId);
      if (p?.speechId) { this._tracker.beginUtterance(p.speechId); this._replySpeechId = p.speechId; }
      // The server's own check-in ("are you still there?") and goodbye turns cannot be
      // interrupted and drop any text sent during them — hold speak() until they end.
      this._turnMonitor.speechId(p?.speechId);
      if (isUninterruptibleSpeechId(p?.speechId)) { this._uninterruptibleTurn = true; this._turnMonitor.quiet(); }
      const label = openingText(p?.speechId, p?.text);
      if (label) { this._silentOpening = true; this._turnMonitor.quiet(); }
      if (repeat) return;
      // The stop event of a spoken opening carries no text: keep what was generated for it.
      if (!label && isOpeningSpeechId(p?.speechId)) this._openingLine += p?.text || '';
      else if (!isOpeningSpeechId(p?.speechId)) this._openingLine = '';
      this.emit('transcript', { text: label ?? clampInbound(p?.text || ''), type: 'final', speechId: p?.speechId, words: [] });
    });

    // Captions (authoritative).
    socket.on('stvSpeechChunk', (p) => {
      this._turnBoundary.speech(p?.speechId);
      const label = openingText(p?.speechId, p?.text);
      if (label) { this._silentOpening = true; this._turnMonitor.quiet(); }
      else this._turnMonitor.speechChunk();
      const text = label ?? clampInbound(p?.text);
      this.emit('speechChunk', { text, durationMs: p?.durationMs, speechId: p?.speechId });
      const tr = this._tracker.ingestChunk({ ...p, text });
      if (tr) this.emit('transcript', tr);
    });

    // Talking state. Content-free turn audit events (HIPAA 164.312(b) — record that a
    // PHI-bearing exchange occurred, NEVER its content) + activity touch (auto-logoff reset).
    socket.on('stvStartedTalking', () => { this._turnBoundary.startedTalking(); this._clearBrainWatchdog(); this._settleResponsePending(); this._touchActivity(); this._completer.touch(); this.speaking = true; this._turnSawOutput = true; this._turnMonitor.startedTalking(); this._audit('turn.avatar_spoke', 'success', {}); if (this._tapReply && this._tapReply.id !== null) this._tapReplied(); this.emit('avatarStartTalking', {}); });
    // _endUninterruptibleTurn() runs before the app-facing event so text held by speak() is on
    // the wire first, and a speak() called from inside the listener is sent, not held again.
    socket.on('stvFinishedTalking', (p) => {
      this._turnBoundary.finishedTalking();
      // The reply before the pending one also finishes here (with its text), and so does the opening.
      if (this._tapReply && !this._uninterruptibleTurn && (this._tapReply.id !== null || !p?.agentContent)) this._dropTapReply();
      // An empty finish says nothing more is coming: an empty tap, or a reply with no audio.
      if (!p?.agentContent) { this._clearBrainWatchdog(); this._settleResponsePending(); }
      const said = p?.agentContent || (this.speaking ? this._openingLine : '');
      this._openingLine = '';
      this.speaking = false; this._endUninterruptibleTurn(); this._tracker.finishUtterance(); this._completer.touch();
      const silent = this._silentOpening; this._silentOpening = false;
      this.emit('avatarStopTalking', { text: silent ? SILENT_OPENING_LABEL : clampInbound(said) });
    });
    socket.on('agentInterrupted', () => { this._turnBoundary.interrupted(); this._turnMonitor.quiet(); this.speaking = false; this._silentOpening = false; this._endUninterruptibleTurn(); this._settleResponsePending(); this._turnSawOutput = true; this.emit('interrupted', {}); });
    socket.on('userStartedTalking', () => { this._clearBrainWatchdog(); this._touchActivity(); this._turnMonitor.userStartedTalking(); this.emit('userStartedTalking', {}); });
    // The user's turn produced a transcription → the brain should now respond; watch for a stall
    // and flip the response-pending signal so the app can mask the dead-air gap until output lands.
    socket.on('agentTurnToTalk', (p) => {
      this._armBrainWatchdog(); this._armResponsePending(); this._touchActivity(); this._completer.touch();
      if (!(p && p.userTranscription)) return;
      this._audit('turn.user_captured', 'success', {});
      this._lastTurnText = /** @type {string} */ (clampInbound(p.userTranscription));
      // Claim the newest reply speechId, once. A user line with no unclaimed reply stays null.
      const speechId = this._replySpeechId !== this._claimedSpeechId ? this._replySpeechId : null;
      this._claimedSpeechId = this._replySpeechId;
      // The kickoff is the app's own text, not the user's: drop its server echo from the user
      // transcript, exactly once, by text match, no timer. Anything else the same turn carries
      // (a held speak(), or what the mic heard meanwhile) is still surfaced.
      const shown = this._stripKickoffEcho(this._lastTurnText);
      if (shown !== null) this.emit('transcript', { text: shown, type: 'user', speechId, words: [] });
    });
    // Forwarded smart-turn VAD end-of-turn indicator (WIRE-PROTOCOL §4b) — passthrough, no SDK-side logic depends on it yet.
    socket.on('smartTurnStatus', (p) => this.emit('smartTurnStatus', { status: p?.status, timeoutMs: p?.timeout_ms, probability: p?.probability }));

    // Lifecycle.
    socket.on('conversationTimeWarning', (p) => this.emit('timeWarning', { remainingTime: p?.remainingTime }));
    socket.on('conversationTimeExpired', () => this.emit('timeExpired', {}));
    socket.on('conversationEnded', () => { this.emit('ended', {}); this.disconnect({ final: this._completeOnServerEnd, reason: 'conversation_ended' }); });
    socket.on('conversationResumed', () => { this.paused = false; this._replySpeechId = this._claimedSpeechId = null; this.emit('resumed', {}); });
    socket.on('stvTaskFail', () => this.emit('error', new KalturaError({ type: 'about:blank', title: 'STV task failed', code: 'stv_task_fail', detail: 'The server failed to render/send the avatar video.' })));

    // Fatal error events.
    // A configuration-error frame can arrive just before a refusal. It is NOT surfaced on purpose:
    // the session reports only the stable code below and never the frame's reason or message, and a
    // config-error frame alone changes nothing. Pinned by the "config error frame" tests in
    // test/e2e/connect-fatal.test.js. Do not add a listener for it.
    for (const ev of Object.keys(FATAL_CODE)) {
      socket.on(ev, (payload) => {
        this.emit('error', fatalError(ev, payload));
        // After this event the connection ends, so no setup wait can succeed.
        // A live session (outside a resume() rebuild) keeps its path: the disconnect ends it.
        if (ev === 'unsupportedClient' && (this.state !== 'connected' || this._resuming)) {
          const err = fatal(ev, payload);
          ANNOUNCED.add(err);   // already emitted above: _endWith() must not emit it again
          this._failPending(err);
        }
      });
    }
  }

  /**
   * Await a single inbound socket event with a timeout (and optional overall
   * deadline). Cleans up its listener.
   *
   * Cancelable: the wait registers itself in `_pendingAwaits`, and teardown rejects it with
   * `connect_failed` right away (`_failPending` can reject it with a different error instead).
   * Without that, a `disconnect()` landing mid-handshake removes
   * the socket's listeners while this wait is still armed, so the event it needs can never
   * arrive and `connect()` would hang for the full timeout (up to `TIMEOUTS.asr`, 30 s) before
   * failing. The two connect lanes run concurrently, so either lane can be the one left waiting.
   * @returns {Promise<any>}
   * @param {any} socket @param {string} event @param {number} ms @param {string} label @param {{expired:()=>boolean}} [overall]
   * @param {string} [failOn]  A server event that fails this wait at once (the ASR waits pass 'asr-webrtc-error').
   */
  _await(socket, event, ms, label, overall, failOn) {
    return new Promise((resolve, reject) => {
      const ok = (payload) => { done(); if (overall && overall.expired()) return reject(timeoutErr('ConnectTimeout', 'connect')); resolve(payload); };
      const cancel = (err = connectAbortedErr()) => { done(); reject(err); };
      const t = setTimeout(() => { done(); reject(timeoutErr(label, PHASE_BY_EVENT[event])); }, ms);
      // Declared last so it can close over all three above; every caller of it runs later.
      const fail = (p) => cancel(asrSignalErr(p));
      const done = () => { clearTimeout(t); socket.off?.(event, ok); if (failOn) socket.off?.(failOn, fail); this._pendingAwaits.delete(cancel); };
      t.unref?.();
      this._pendingAwaits.add(cancel);
      socket.once ? socket.once(event, ok) : socket.on(event, ok);
      if (failOn) socket.on(failOn, fail);   // done() removes it, so a plain `on` is enough
    });
  }

  /** Reject every in-flight handshake wait with `err`. Each wait removes itself, so loop over a copy. @param {KalturaError} err */
  _failPending(err) { for (const cancel of [...this._pendingAwaits]) cancel(err); }

  /**
   * Race a peer-connection negotiation promise against teardown, the same way `_await` races a
   * socket wait. `close()` is not guaranteed to settle the operations already queued on a peer
   * connection: Firefox leaves a pending `createOffer()`/`setLocalDescription()`/
   * `setRemoteDescription()` unsettled forever once the connection is closed. A `disconnect()`
   * landing mid-negotiation (a `track` listener that calls it, an `error` on the other lane)
   * would then hang `connect()` with no timeout to fall back on, because these are not socket
   * waits. Registered in `_pendingAwaits`, so teardown rejects it with `connect_failed` (or with the error passed to its cancel function) at once.
   * Also used for the WHEP subscribe request, which is not a socket wait either.
   * @template T @param {Promise<T>} p
   * @param {() => void} [onCancel]  Runs when teardown cancels the wait, before the rejection
   *   (e.g. abort the fetch behind `p`, or release a resource the wait was about to claim).
   * @returns {Promise<T>}
   */
  _cancelable(p, onCancel) {
    return new Promise((resolve, reject) => {
      const cancel = (err = connectAbortedErr()) => {
        this._pendingAwaits.delete(cancel);
        try { onCancel?.(); } catch { /* best effort — the rejection below is what matters */ }
        reject(err);
      };
      this._pendingAwaits.add(cancel);
      p.then(
        (v) => { this._pendingAwaits.delete(cancel); resolve(v); },
        (e) => { this._pendingAwaits.delete(cancel); reject(e); },
      );
    });
  }

  _setMic(enabled) {
    this._micEnabled = enabled;
    if (this._micStream) for (const t of this._micStream.getAudioTracks()) t.enabled = enabled;
    if (this._socket) this._socket.emit(enabled ? 'unmuteUser' : 'muteUser', {});
  }

  /**
   * Watch for the OS/hardware muting the mic OUTSIDE our own `mute()`/`unmute()` calls (e.g. a
   * laptop's hardware mic-mute key, or the OS privacy toggle) — `track.muted` flips on its own
   * and neither `_setMic` nor `track.enabled` observes it. Debounce the MUTED direction by
   * 5s (a track can flicker `onmute` briefly during device handoffs) but fire UNMUTED
   * immediately, since a false "still muted" reading is worse than a false-cleared one.
   * @param {any} stream
   */
  _initHardwareMuteWatch(stream) {
    for (const track of stream.getAudioTracks()) {
      let timer = null;
      track.onmute = () => {
        timer = setTimeout(() => { this.emit('hardwareMuteChanged', { muted: true, track }); }, 5000);
        timer.unref?.();
        this._hwMuteTimers.push(timer);
      };
      track.onunmute = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        this.emit('hardwareMuteChanged', { muted: false, track });
      };
    }
  }

  _requireConnected(where) {
    if (this.state !== 'connected' || !this._socket) {
      throw new KalturaError({ type: 'about:blank', title: 'not connected', code: 'invalid_state', detail: `${where}() requires a connected session (state="${this.state}").` });
    }
  }

  _requireVision(flag, where) {
    this._requireConnected(where);
    if (!this._clientConfig || !this._clientConfig[flag]) {
      throw new KalturaError({ type: 'about:blank', title: 'vision disabled', code: 'capability_disabled', detail: `${where}() requires clientConfiguration.${flag}=true on this agent.` });
    }
  }

  // ─────────────────────────── media (WebRTC) recovery and ICE restart ───────────────────────────

  /**
   * A `pc` stuck in 'new'/'checking' (gathering never starts, or every candidate fails to
   * connect) never reaches 'failed' — `oniceconnectionstatechange` simply never fires again,
   * so `_onIceStateChange` alone can't detect it. Watch for it directly: if still stuck after
   * 10s, treat it the same as a failed connection.
   *
   * Additionally fail fast if gathering completes with ZERO candidates ever produced —
   * that's a dead network path (e.g. TURN unreachable),
   * not a slow one, so there's no reason to wait out the full 10s. A 3s floor guards against
   * false positives on a genuinely slow TURN-only network that just hasn't gathered its first
   * relay candidate yet.
   * @param {'asr'|'stv'} channel @param {any} pc
   */
  _armIceNewWatchdog(channel, pc) {
    if (this._iceNewTimers[channel]) clearTimeout(this._iceNewTimers[channel]);
    const armedAt = this._now();
    let candCount = 0;
    const origOnCandidate = pc.onicecandidate;
    pc.onicecandidate = (e) => { if (e.candidate) candCount++; origOnCandidate?.(e); };
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'complete' && candCount === 0 && this._iceNewTimers[channel]
          && this.state === 'connected' && this._now() - armedAt >= 3000) {
        clearTimeout(this._iceNewTimers[channel]);
        this._iceNewTimers[channel] = null;
        this._recoverMedia(channel, pc);
      }
    };
    const arm = (ms) => {
      const timer = setTimeout(() => {
        this._iceNewTimers[channel] = null;
        const st = pc.iceConnectionState;
        if (st !== 'new' && st !== 'checking') return;
        if (this.state === 'connected') this._recoverMedia(channel, pc);
        // Still joining: look again shortly, so a peer that is stuck by the time connect() resolves is not forgotten.
        else if ((this.state === 'connecting' || this.state === 'reconnecting') && pc === (channel === 'asr' ? this._pcAsr : this._pcStv)) arm(Math.min(2000, this._timeouts.iceStuck));
      }, ms);
      timer.unref?.();
      this._iceNewTimers[channel] = timer;
    };
    arm(this._timeouts.iceStuck);
  }

  /**
   * React to an ASR/STV peer's ICE state. 'failed'/'disconnected' means the media path is
   * down while the control socket may still be healthy — without this the avatar silently
   * freezes. Escalate: 'disconnected' is often transient, so we give it a short grace to
   * self-heal; a 'failed' (or a grace that doesn't recover) triggers an ICE restart first
   * (fast for wifi↔cellular handoffs), and if that can't be applied or the session is gone,
   * a full cold rebuild.
   * @param {'asr'|'stv'} channel @param {any} pc
   */
  _onIceStateChange(channel, pc) {
    const st = pc.iceConnectionState;
    if (ICE_UP.has(st) && pc === (channel === 'asr' ? this._pcAsr : this._pcStv)) this._recoverCount[channel] = 0;
    if (st !== 'new' && st !== 'checking' && this._iceNewTimers[channel]) {
      clearTimeout(this._iceNewTimers[channel]); this._iceNewTimers[channel] = null;
    }
    if (this.state !== 'connected') return;          // only react on a live session
    if (st === 'connected' || st === 'completed') { this._mediaRecovering[channel] = false; return; }
    if (!ICE_DOWN.has(st) || this._mediaRecovering[channel]) return;
    if (st === 'disconnected') {
      // Grace: ICE frequently returns to 'connected' on its own. Recover only if it doesn't.
      if (this._iceGraceTimers[channel]) clearTimeout(this._iceGraceTimers[channel]);
      const t = setTimeout(() => { this._iceGraceTimers[channel] = null; if (this.state === 'connected' && ICE_DOWN.has(pc.iceConnectionState)) this._recoverMedia(channel, pc); }, 1500);
      t.unref?.();
      this._iceGraceTimers[channel] = t;
      return;
    }
    this._recoverMedia(channel, pc);                 // 'failed' → act now
  }

  /** `connectionState` `failed` or `closed` on a live session: recover that channel now. @param {'asr'|'stv'} channel @param {any} pc */
  _onPeerState(channel, pc) {
    if (this.state !== 'connected' || this.paused || this._sessionReleased || this._mediaRecovering[channel]) return;
    if (pc !== (channel === 'asr' ? this._pcAsr : this._pcStv) || !peerIsDead(pc)) return;
    this._recoverMedia(channel, pc);
  }

  /**
   * Once the session is live, look at each peer again. An ICE change that came while the state was
   * still `connecting` or `reconnecting` was ignored on purpose, and no later event repeats it, so a
   * peer that failed during connect() would stay dead.
   */
  _recheckMedia() {
    for (const ch of /** @type {readonly ('asr'|'stv')[]} */ (['asr', 'stv'])) {
      const pc = ch === 'asr' ? this._pcAsr : this._pcStv;
      if (!pc) continue;
      this._onIceStateChange(ch, pc);
      this._onPeerState(ch, pc);
    }
  }

  /** Rejects with a `timeout` (phase `whep`) when a recovery step outlives `timeouts.recover`. @param {Promise<any>} p */
  _withinRecoverBudget(p) {
    let t;
    const limit = new Promise((_, reject) => { t = setTimeout(() => reject(timeoutErr('RecoverTimeout', 'whep')), this._timeouts.recover); t.unref?.(); });
    p.catch(() => { /* observed here when the budget wins */ });
    return Promise.race([p, limit]).finally(() => clearTimeout(t));
  }

  /** Recover one media channel: ICE restart first, then escalate to a full cold rebuild. @param {'asr'|'stv'} channel @param {any} pc */
  async _recoverMedia(channel, pc) {
    if (this._mediaRecovering[channel] || this.state !== 'connected') return;
    // A stall on a live path does not count. Recoveries that never bring ICE back up are bounded:
    // the ASR uplink has no ICE wait of its own, so without this limit it could rebuild forever.
    if (ICE_UP.has(pc?.iceConnectionState)) this._recoverCount[channel] = 0;
    else if (++this._recoverCount[channel] >= MAX_ICE_RECOVERIES) {
      const ice = this._ice[channel]?.snapshot();
      this._endWith(new KalturaError({
        type: 'https://docs.kaltura.com/agentic/errors/reconnect_failed', title: 'reconnect failed', code: 'reconnect_failed', phase: 'reconnect', retryable: true,
        detail: `The ${channel === 'stv' ? 'avatar video and voice' : 'microphone'} connection failed again after ${MAX_ICE_RECOVERIES - 1} recoveries${ice ? ` (${ice.cause}). ${ice.hint}` : '.'}`,
        ...(ice && { ice }),
      }), 'reconnect_failed');
      return;
    }
    this._mediaRecovering[channel] = true;
    const gen = this._sessionGen;
    this.emit('mediaRecovering', { channel, state: pc?.iceConnectionState, cause: this._ice[channel]?.snapshot().cause });
    try {
      // New relay allocations with TURN credentials about to expire would be refused: rebuild
      // on a fresh socket instead (the catch below), which brings new credentials.
      if (this._takeTurnRefresh()) throw new KalturaError({ type: 'about:blank', title: 'relay credentials expiring', code: 'media_recover_failed', detail: 'The relay credentials are about to expire.' });
      // Try an ICE restart on the existing peer (fast path) when the platform supports it.
      if (channel === 'asr' && typeof pc?.restartIce === 'function' && this._socket?.connected !== false) {
        pc.restartIce();
        const next = this._peerNextServers.get(pc);
        if (next) { this._peerServers.set(pc, next); this._peerNextServers.delete(pc); }
        const offer = await pc.createOffer({ iceRestart: true });
        await pc.setLocalDescription(offer);
        this._socket.emit('asr-webrtc-offer', { offer, is_reconnect: true });
        const ans = await this._await(this._socket, 'asr-webrtc-answer', this._timeouts.asr, 'ASRConnectionFailed', undefined, 'asr-webrtc-error');
        await pc.setRemoteDescription(ans.answer);
        // A cold rebuild that began during the awaits above owns the media now: this peer is gone.
        if (gen !== this._sessionGen || this.state !== 'connected') return;
        this._mediaRecovering[channel] = false;
        this.emit('mediaRecovered', { channel, method: 'ice-restart' });
        return;
      }
      // STV is a WHEP subscription: re-subscribe to the same session (new offer → new answer).
      if (channel === 'stv' && this._webrtcUrl) {
        this._closePeer(this._pcStv); this._pcStv = null;
        // `_connectStv()` overwrites `_whepLocation` with the new subscription, so release the
        // old one here or the server keeps an egress session nothing will ever DELETE. The
        // DELETE finishes before the new POST goes out, so the POST never meets the old viewer (409).
        await this._releaseCurrentWhep();
        // A cold rebuild that began during the DELETE owns the media now: a new peer here would leak.
        if (gen !== this._sessionGen) return;
        if (this.state !== 'connected') { this._mediaRecovering[channel] = false; return; }
        await this._withinRecoverBudget(this._subscribeStv(deadline(this._timeouts.recover)));
        if (gen !== this._sessionGen || this.state !== 'connected') return;
        // The new tracks are swapped into the SAME streams (no srcObject write). Firefox pauses a
        // media element whose tracks all ended before the replacements arrived; Chromium/WebKit do
        // not. Resume only what is paused, a no-op everywhere else (a refusal here only logs at
        // debug level, it never raises the `playback_blocked` warning).
        await this._avatarMedia.resumePlayback();
        if (gen !== this._sessionGen || this.state !== 'connected') return;
        this._mediaRecovering[channel] = false;
        this.emit('mediaRecovered', { channel, method: 're-subscribe' });
        return;
      }
      throw new KalturaError({ type: 'about:blank', title: 'media restart unavailable', code: 'media_recover_failed', detail: `no in-place restart for ${channel}` });
    } catch (err) {
      // Fast path failed → the server session is likely gone; escalate to a full rebuild.
      // A WHEP 404 (session truly gone server-side) gets a distinct, greppable reason from
      // any other in-place-restart failure — both still cold-reconnect the same way today.
      if (gen !== this._sessionGen) return;   // a cold rebuild owns the media (and the flag) now
      this._mediaRecovering[channel] = false;
      if (this.state !== 'connected') return;   // the session ended or is already rebuilding: nothing to escalate
      const stvSessionGone = channel === 'stv' && (err?.status === 404 || err?.code === 'stv_session_gone');
      this.emit('connectivityChanged', { channel, state: 'recover_failed', detail: String(err && err.message || err) });
      this._coldReconnect(stvSessionGone ? 'stv session gone (404)' : `media ${channel} ${pc?.iceConnectionState || 'failed'}`).catch((e) => this._endWith(e));
    }
  }

  // ─────────────────────────── brain-liveness watchdog ───────────────────────────

  /**
   * Arm the watchdog after the user finishes a turn; fires `brainStalled` if the
   * brain goes quiet. REPEATS every `_brainStallMs` (not single-fire) as long as
   * nothing perceivable follows — a multi-minute tool-call spiral (the live
   * incident this guards against ran 9+ minutes) must not go stale after one
   * warning at the 12s mark and then fall silent for the rest of the turn.
   * `afterMs` stays constant across repeats (the per-fire window); `count`
   * increments each time so a listener can escalate its own UI (e.g. switch from
   * a soft "taking longer…" toast to a harder "still working, hang tight" one).
   */
  _armBrainWatchdog() {
    if (!this._brainStallMs) return;
    this._clearBrainWatchdog();
    this._brainStallFireCount = 0;
    this._stallHold.clear();   // a new window: an earlier unanswered call no longer explains silence
    const fire = () => {
      if (this.state !== 'connected') return;
      if (!waitsForApp(this._stallHold, this._pendingToolAcks, this._now(), PENDING_TOOL_ACK_MAX_AGE_MS)) {
        this._brainStallFireCount++;
        this.emit('brainStalled', { afterMs: this._brainStallMs, count: this._brainStallFireCount });
      }
      const t = setTimeout(fire, this._brainStallMs);
      t.unref?.();
      this._brainStallTimer = t;
    };
    const t = setTimeout(fire, this._brainStallMs);
    t.unref?.();
    this._brainStallTimer = t;
  }
  _clearBrainWatchdog() { if (this._brainStallTimer) { clearTimeout(this._brainStallTimer); this._brainStallTimer = null; } this._brainStallFireCount = 0; }

  // Response-pending signal: the positive peer of the brainStalled WARNING. Armed the moment
  // we prompt the brain (speak / a captured user turn), cleared on its FIRST meaningful output
  // (turn start, the avatar speaking, a tool call, turn end, or an interruption). Lets an app
  // mask the dead-air gap with a "thinking…" affordance instead of a frozen face. Idempotent.
  _armResponsePending() {
    if (this.responsePending) return;
    this.responsePending = true;
    this.emit('responsePending', {});
  }
  _settleResponsePending() {
    if (!this.responsePending) return;
    this.responsePending = false;
    this.emit('responseSettled', {});
  }

  // ─────────── guardrails: input filtering (LLM01), rate valve (LLM10), agent-action gate (LLM06/ASI) ───────────

  /** Run the optional onBeforeSend guardrail. Returns the (possibly transformed) text, or throws to block. @param {string} text @param {object} ctx */
  async _applyBeforeSend(text, ctx) {
    if (!this._onBeforeSend) return text;
    let out;
    try { out = await this._onBeforeSend(text, ctx); }
    catch (err) {
      this._audit('guardrail.block', 'fail', { action: ctx.kind, reason: err && err.message });
      throw new KalturaError({ type: 'https://docs.kaltura.com/agentic/errors/guardrail_blocked', title: 'blocked by guardrail', code: 'guardrail_blocked', detail: `onBeforeSend blocked this ${ctx.kind}.` });
    }
    if (out === false) {
      this._audit('guardrail.block', 'fail', { action: ctx.kind, reason: 'returned false' });
      throw new KalturaError({ type: 'https://docs.kaltura.com/agentic/errors/guardrail_blocked', title: 'blocked by guardrail', code: 'guardrail_blocked', detail: `onBeforeSend blocked this ${ctx.kind}.` });
    }
    return typeof out === 'string' ? out : text;
  }

  /** Unbounded-consumption valve (LLM10): throttle outbound turns. Throws rate_limited when exceeded. @param {string} where */
  _enforceTurnRate(where) {
    if (!this._maxTurnsPerMin) return;
    const now = this._now();
    this._turnTimes = this._turnTimes.filter((t) => now - t < 60000);
    if (this._turnTimes.length >= this._maxTurnsPerMin) {
      this._audit('rate.limit', 'fail', { action: where, reason: `> ${this._maxTurnsPerMin}/min` });
      throw new KalturaError({ type: 'https://docs.kaltura.com/agentic/errors/rate_limited', title: 'rate limited', code: 'rate_limited', detail: `${where}: client turn rate exceeded ${this._maxTurnsPerMin}/min. (Server-side quota is authoritative; this is a client safety valve — LLM10.)` });
    }
    this._turnTimes.push(now);
  }

  /**
   * Gate an AGENT-initiated action through the capability policy + onAgentAction hook
   * (OWASP LLM06 Excessive Agency; Agentic ASI 01/02). Returns true to proceed, false to
   * veto. Emits agent.action.allow/deny audit. The action is `{type, payload, source:'agent'}`.
   * The onAgentAction callback may be sync or async — a returned Promise is awaited before
   * deciding; `async (action) => false` correctly vetoes the action.
   * @param {{type:string, payload?:any}} action @returns {Promise<boolean>}
   */
  async _gateAgentAction(action) {
    const a = { ...action, source: 'agent' };
    // 1) declarative capability policy (sync, fast).
    const policy = this._agentActions;
    if (policy) {
      if (a.type === 'navigate' && policy.navigate === 'off') return this._denyAction(a, 'navigate disabled by policy');
      if (a.type === 'render-genui' && policy.genui === false) return this._denyAction(a, 'genui disabled by policy');
      if (a.type === 'structured-data-form' && policy.structuredDataForm === false) return this._denyAction(a, 'structuredDataForm disabled by policy');
      // toolCall policy: `false` blocks ALL client commands; an array allow-lists names.
      if (a.type === 'tool-call' && policy.toolCall !== undefined) {
        const name = a.payload?.name;
        if (policy.toolCall === false) return this._denyAction(a, 'toolCall disabled by policy');
        if (Array.isArray(policy.toolCall) && !policy.toolCall.includes(name)) return this._denyAction(a, `tool "${name}" not in toolCall allow-list`);
      }
    }
    // 2) integrator hook (may veto). Sync or async: a returned Promise is awaited so that
    //    `async (action) => false` correctly vetoes. A throw also vetoes.
    if (this._onAgentAction) {
      let res;
      try { res = this._onAgentAction(a); } catch { return this._denyAction(a, 'onAgentAction threw'); }
      if (res && typeof (/** @type {any} */ (res)).then === 'function') {
        try { res = await /** @type {Promise<boolean>} */ (res); } catch { return this._denyAction(a, 'onAgentAction threw'); }
      }
      if (res === false) return this._denyAction(a, 'onAgentAction returned false');
    }
    this._audit('agent.action.allow', 'success', { action: a.type });
    return true;
  }
  _denyAction(a, reason) { this._audit('agent.action.deny', 'fail', { action: a.type, reason }); this.emit('agentActionDenied', { type: a.type, reason }); return false; }

  // ─────────────────────────── idle auto-logoff — HIPAA 164.312(a)(2)(iii) ───────────────────────────

  /** Record activity + (re)arm the idle auto-logoff timer. Called on connect, every user/agent action, and each turn. */
  _touchActivity() {
    if (!this._idleTimeoutMs || this.state === 'disconnected' || this.state === 'disconnecting') return;
    if (this._idleTimer) clearTimeout(this._idleTimer);
    if (this._idleWarnTimer) clearTimeout(this._idleWarnTimer);
    const warnAt = Math.max(0, this._idleTimeoutMs - 60000);
    this._idleWarnTimer = setTimeout(() => { if (this.state === 'connected') this.emit('idleWarning', { inMs: Math.min(60000, this._idleTimeoutMs) }); }, warnAt);
    this._idleWarnTimer.unref?.();
    this._idleTimer = setTimeout(() => {
      if (this.state === 'disconnected' || this.state === 'disconnecting') return;
      this._audit('session.timeout', 'success', { action: 'idle auto-logoff', reason: `idle > ${this._idleTimeoutMs}ms` });
      this.emit('timeExpired', { type: 'idle_timeout' });
      this.disconnect({ reason: 'idle_timeout' });
    }, this._idleTimeoutMs);
    this._idleTimer.unref?.();
  }
  _clearIdleTimers() { if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = null; } if (this._idleWarnTimer) { clearTimeout(this._idleWarnTimer); this._idleWarnTimer = null; } }

  // ─────────────────────────── network/visibility awareness ───────────────────────────

  /** Wire browser online/offline/visibility so we react proactively instead of waiting for timeouts. */
  _wireNetwork() {
    if (!this._networkAware || typeof globalThis.addEventListener !== 'function' || this._netHandlers) return;
    const onOffline = () => { this.emit('connectivityChanged', { channel: 'network', state: 'offline' }); };
    const onOnline = () => {
      this.emit('connectivityChanged', { channel: 'network', state: 'online' });
      // Returning from offline: nudge a stalled media channel to recover promptly.
      if (this.state === 'connected') { for (const ch of /** @type {readonly ('asr'|'stv')[]} */ (['asr', 'stv'])) { const pc = ch === 'asr' ? this._pcAsr : this._pcStv; if (pc && ICE_DOWN.has(pc.iceConnectionState)) this._recoverMedia(ch, pc); } }
      // A dropped socket waits out its reconnection backoff, and a bare connect() does not cut that
      // wait short. The network is back now, so drop the pending retry and open the socket again.
      // The socket is already down, so disconnect() emits no `disconnect` event.
      if (this.state === 'reconnecting' && this._socket && this._socket.connected === false) { this._socket.disconnect?.(); this._socket.connect?.(); }
    };
    globalThis.addEventListener('online', onOnline);
    globalThis.addEventListener('offline', onOffline);
    this._netHandlers = () => { try { globalThis.removeEventListener('online', onOnline); globalThis.removeEventListener('offline', onOffline); } catch { /* */ } };
  }
  _unwireNetwork() { if (this._netHandlers) { this._netHandlers(); this._netHandlers = null; } }

  /** Wire the session-completion page-lifecycle listeners (see session-complete.js). No-op if already wired, disabled, or non-browser. */
  _wireLifecycle() { this._completer.wire(); }
  /** Remove the session-completion page-lifecycle listeners. Idempotent. */
  _unwireLifecycle() { this._completer.unwire(); }

  /**
   * Release server-side resources when the page goes away. A non-persisted `pagehide` runs
   * `disconnect()`: the completion signal first, then the WHEP DELETE (keepalive), the peers and
   * the socket. A persisted one (bfcache) is left alone, as the completer already decides.
   * Installed at the start of `connect()`, so a tab closed mid-connect is cleaned up too.
   * Shares `cfg.pageLifecycleAware` with the completer.
   */
  _wireUnload() {
    if (this._unloadHandler || !this._pageLifecycleAware || typeof globalThis.addEventListener !== 'function') return;
    const onHide = (/** @type {any} */ ev) => {
      if (ev?.persisted) return;
      this.disconnect({ reason: 'pagehide' });
    };
    globalThis.addEventListener('pagehide', onHide);
    this._unloadHandler = () => { try { globalThis.removeEventListener('pagehide', onHide); } catch { /* */ } };
  }
  _unwireUnload() { if (this._unloadHandler) { this._unloadHandler(); this._unloadHandler = null; } }

  /** Bound the 'reconnecting' state — if recovery doesn't land in the window, end cleanly (no hang). */
  _armReconnectTimer() {
    this._clearReconnectTimer();
    const t = setTimeout(() => {
      if (this.state === 'reconnecting') this._endWith(new KalturaError({ type: 'about:blank', title: 'reconnect timed out', code: 'reconnect_timeout', detail: `No recovery within ${this._reconnectWindowMs}ms; the session could not be restored.` }), 'reconnect_timeout');
    }, this._reconnectWindowMs);
    t.unref?.();
    this._reconnectTimer = t;
  }
  _clearReconnectTimer() { if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; } }

  /** Terminal end: surface an error (once), emit `ended`, tear down. The single end path. */
  _endWith(err, reason) {
    if (this.state === 'disconnected' || this.state === 'disconnecting') return;
    this._clearReconnectTimer();
    if (err && !ANNOUNCED.has(err)) this.emit('error', err instanceof KalturaError ? err : new KalturaError({ type: 'about:blank', title: 'ended', code: 'ended', detail: String(err && err.message || err) }));
    this._setState('disconnected');
    this.emit('ended', { reason: reason || (err && err.code) || 'ended' });
    this._teardownTransports();
  }

  /**
   * Cold reconnect: the server session is gone (recovery unavailable, a
   * media peer failed beyond ICE restart, or a tool-spiral hard limit forced a rebuild).
   * Discards whatever control socket exists and opens a genuinely NEW one (mirroring
   * connect()'s own bootstrap), then re-joins (replaying threadId so the brain thread
   * continues), re-creates the STV session, and rebuilds both WebRTC peers. Emits
   * `reconnecting`→`reconnected{recovered:false}`.
   *
   * MUST open a brand-new socket when the control socket never actually dropped:
   * re-emitting `join` on a still-live socket gets no `clientConfiguration`/`joinComplete`
   * back and times out (`JoinRoomTimeout`). `this.state === 'reconnecting'`
   * at entry is the exact discriminator: it means we got here via `_wireSocket`'s own
   * `connect` handler AFTER a genuine transport disconnect + `recovered:false`, so the
   * existing socket is already a new connection and is safe to reuse as-is. The media-recovery-escalation and
   * tool-spiral-hard-limit call sites invoke this directly from `state === 'connected'`
   * — the control socket never dropped, so it must be replaced.
   * A failed attempt is tried once more on a brand-new socket after `timeouts.coldBackoff`
   * (`timeouts.coldAttempts` tries in all). Only then does the session end with `reconnect_failed`.
   * @param {string} why @param {number} [attempt] 0 for the first try
   */
  async _coldReconnect(why, attempt = 0) {
    if (this._coldReconnecting && attempt === 0) return;   // a retry is the same reconnect: the flag stays set across the backoff
    this._coldReconnecting = true;
    this._clearReconnectTimer();
    this._turnMonitor.reset(); this._turnBoundary.reset();   // the old session's turn can never finish
    // A cold reconnect gets a brand-new server-side session — any ACK the old session was
    // waiting on can never arrive now. Drop them rather than let respondToTool()
    // later resolve against a dead session. Bump the generation too, so a respondToTool()
    // already mid-fetch when this fires (its POST is sent) sees the change after the fetch
    // and returns `session_rebuilt` instead of reporting the ACK as delivered.
    this._pendingToolAcks.clear();
    this._sessionGen++;
    // A media recovery that was in flight belongs to the old generation and stops itself at its
    // next await. Clear its flag so recovery works again on the rebuilt peers.
    this._mediaRecovering = { asr: false, stv: false };
    // Same for the kickoff echo filter: the echo rides the server session the kickoff was typed
    // into, so it can never arrive on the rebuilt one. Left armed, it would strip the next user
    // utterance that happens to repeat the kickoff text. The kickoff itself is not re-sent
    // (`_kickoffSent` stays true — one kickoff per session object).
    this._kickoffEcho = null;
    // So do the pending tap-mode reply and the lines kept from the old opening. Held text stays
    // and goes out when the rebuilt session's opening ends.
    this._dropTapReply();
    this._openingLine = '';
    this._lastSpeechLine = '';
    const reuseSocket = attempt === 0 && this.state === 'reconnecting';   // see doc comment above; a retry always opens a fresh socket
    if (attempt === 0 && !reuseSocket) { this._setState('reconnecting'); this.emit('reconnecting', { reason: why, attempt: ++this._reconnectAttempt, maxAttempts: this._maxReconnect, cold: true }); }
    if (this._isEnding()) { this._coldReconnecting = false; return; }   // disconnect() landed between the trigger and here
    const overall = deadline(this._timeouts.overall);
    try {
      // Drop the dead media peers before rebuilding, and release the STV subscription they
      // held: the rebuild below allocates a new one over the same field.
      this._cancelStvPlayable?.();
      try { this._pcAsr?.close?.(); } catch { /* */ } this._pcAsr = null;
      try { this._pcStv?.close?.(); } catch { /* */ } this._pcStv = null;
      await this._releaseCurrentWhep();
      if (this._isEnding()) return;   // disconnect() during the DELETE: teardown already ran, do not rebuild
      let socket = this._socket;
      if (!reuseSocket) {
        // The control socket never dropped — discard it and open a genuinely fresh
        // connection (see doc comment above; reusing a still-joined socket is the
        // exact bug this guards against).
        const old = this._socket;
        try { if (old) this._unwireSocket(old); } catch { /* */ }
        socket = this._socketFactory(this._cmUrl, this._socketOptions());
        if (socket !== old) { try { old?.disconnect?.(); } catch { /* */ } }
        this._socket = socket;
        this._wireSocket(socket);
        // A genuinely new connection starts unconnected — wait for its own handshake
        // (mirrors connect()'s step 1) before joining. Skip only if the factory handed
        // back an already-live socket (e.g. test doubles that reuse one instance).
        if (socket.connected === false) await this._await(socket, 'onServerConnected', this._timeouts.serverConnect, 'ConnectionTimeout', overall);
      } else if (!socket || socket.connected === false) {
        throw new KalturaError({ type: 'about:blank', title: 'no socket', code: 'reconnect_failed', phase: 'reconnect', retryable: true, detail: 'cold reconnect needs a live socket.' });
      }
      // Re-join the room (threadId carries brain memory forward), then re-run the session create.
      this._roomId = randId(12);
      socket.emit('join', buildJoin({ room: this._roomId, ks: this._token, threadId: this._threadId, entryId: this._entryId, contextId: this._contextId, contextType: this._contextType, userAgent: ua(), isMobile: false, requestVars: this._requestVars, capabilities: this._capabilities }));
      await Promise.all([
        this._await(socket, 'clientConfiguration', this._timeouts.joinRoom, 'JoinRoomTimeout', overall),
        this._await(socket, 'joinComplete', this._timeouts.joinComplete, 'JoinRoomTimeout', overall),
      ]);
      // The join reply is discarded here, so the server needs the switched mode again.
      if (this._tapToTalkMode !== null) socket.emit('setTapToTalkMode', { enabled: this._tapToTalkMode });
      await this._createSessionWithCapacity(socket, overall);
      await this._runConnectSequence(socket, overall);
      // `approvedPermissions` is what makes the avatar speak —
      // a rebuilt (brand-new) session says its opening line the moment approve lands (speechId
      // `*-approved-permissions`); a released-then-resumed session instead replays the agent's
      // last line. If the app deliberately paused, approving here would
      // audibly break the pause, so hold the approve and let resume() release it. The
      // fresh server-side session was never approved, so nothing arms until then.
      if (this.paused) this._pausedPendingApprove = socket;
      else this._approve(socket);
      this._reconnectAttempt = 0;
      // A cold reconnect that fires while paused (e.g. a stale-STV WHEP 404 during a long
      // pause) has already rebuilt the socket/transports/session from scratch,
      // which is exactly what resume()'s "released" branch exists to do. Clear the released
      // flag so resume() doesn't await a fresh stvNewSession that is never coming (this
      // cold reconnect already got its own). `paused` intentionally survives: resume()
      // releases the held approve above instead of emitting `resumeConversation` — the
      // rebuilt session was never approved, so there is nothing to resume yet.
      this._sessionReleased = false;
      this._setState('connected');
      this._recheckMedia();
      // Re-arm the hard-spiral breaker: a spiral never emits a spoken/genui segment, so
      // _wireSocket's own reset (line ~967) structurally can't fire while one is active,
      // and this success path is the only other place the session recovers cleanly. Without
      // this, `_hardSpiralRecovering` stays a one-shot latch for the rest of the session —
      // a second spiral later in the same conversation would be completely unguarded and
      // hang indefinitely (this reproduces the original bug's symptom, just
      // delayed to the 2nd occurrence).
      this._hardSpiralRecovering = false;
      this._sessionToolSegCount = 0;
      this.emit('reconnected', { recovered: false });
      // Spiral recovery (see `recoverFromSpiral` doc comment in the constructor): the cold
      // reconnect above restored connectivity but abandoned the turn that triggered it — the
      // user's question would otherwise just be dropped. Resend it once, nudged to answer in
      // words only (the exact instruction the headless `Conversations#send({recoverFromSpiral})`
      // path uses to break the loop). Only for THIS why — a media-recovery or
      // transport-disconnect cold reconnect never abandoned a turn, so resending there would
      // inject an unrelated, unsolicited message.
      if (why === 'tool_spiral_hard_limit' && this._recoverSpiralTurn && this._lastTurnText) {
        const resendText = this._lastTurnText;
        this._lastTurnText = null;   // consume — a later spiral must not replay stale text
        this._applyBeforeSend(`${SPIRAL_RECOVERY_PREFIX}${resendText}`, { kind: 'spiralRecovery', threadId: this._threadId })
          .then((finalText) => {
            if (this.state !== 'connected') return;
            // The rebuilt session is saying its opening line right now, and typed text sent
            // during it is dropped (see speak()). Queue the resend behind that turn exactly like
            // a speak() call would be; it goes out the moment the opening line ends.
            const done = (sent) => {
              if (!sent) return;
              this._lastTurnText = null;   // consumed — a spiral on the resend itself must not replay it again
              this.emit('spiralRecovered', { text: resendText });
            };
            if (this._mustHold()) this._heldTurns.push({ text: finalText, raw: resendText, resolve: done });
            else { this._sendTurn(finalText, resendText); done(true); }
          })
          .catch((e) => this._log('error', 'spiral recovery resend blocked/failed', e));
      }
    } catch (err) {
      if (!this._isEnding() && attempt + 1 < this._timeouts.coldAttempts) {
        this.emit('connectivityChanged', { channel: 'socket', state: 'reconnect_retry', detail: String(err && /** @type {any} */ (err).message || err) });
        await this._sleepUnlessEnding(this._timeouts.coldBackoff);
        if (!this._isEnding()) return await this._coldReconnect(why, attempt + 1);
        return;
      }
      this._endWith(new KalturaError({ type: 'https://docs.kaltura.com/agentic/errors/reconnect_failed', title: 'reconnect failed', code: 'reconnect_failed', detail: `The session could not be restored: ${String(err && /** @type {any} */ (err).message || err)}`, phase: 'reconnect', retryable: true, cause: err }), 'reconnect_failed');
    } finally {
      this._coldReconnecting = false;
    }
  }

  /** Wait `ms`, or less if the session ends first. @param {number} ms */
  _sleepUnlessEnding(ms) {
    return new Promise((resolve) => {
      const finish = () => { clearTimeout(t); this._pendingAwaits.delete(finish); resolve(undefined); };
      const t = setTimeout(finish, ms);
      t.unref?.();
      this._pendingAwaits.add(finish);
    });
  }

  _teardownTransports() {
    this._clearReconnectTimer();
    if (this._prep) { clearTimeout(this._prep.idleTimer); this._prep = null; }
    this._serverTurn = null;   // server TURN credentials end with the session, like the token
    this._fallbackBad = false;
    // Shared by disconnect() and _endWith() — any ACK still pending when the session ends
    // can never be delivered (cleared on disconnect, not left to grow unbounded).
    this._pendingToolAcks.clear();
    // Any socket wait still armed can never be answered: the socket's listeners go away below.
    // Reject them now so a connect()/resume()/_coldReconnect() torn down mid-handshake settles
    // immediately instead of on its own (up to 30 s) timeout.
    for (const cancel of [...this._pendingAwaits]) cancel();
    this._pendingAwaits.clear();
    this._pausedPendingApprove = null;   // a held approve dies with the session
    this._dropHeldTurns();               // held speak() calls resolve false: the session ended first
    this._dropTapReply();
    this._uninterruptibleTurn = false;
    this._silentOpening = false;
    this._openingLine = '';
    this._lastSpeechLine = '';
    this.speaking = false;
    this._turnMonitor.reset(); this._turnBoundary.reset(); this._repeatGuard.startOver();
    this._clearBrainWatchdog();
    this._stopHealthWatchdog();
    this._settleResponsePending();   // never leave the pending signal stuck across teardown
    this._clearIdleTimers();
    for (const ch of /** @type {const} */ (['asr', 'stv'])) { if (this._iceGraceTimers[ch]) { clearTimeout(this._iceGraceTimers[ch]); this._iceGraceTimers[ch] = null; } }
    for (const ch of /** @type {const} */ (['asr', 'stv'])) {
      if (this._iceNewTimers[ch]) { clearTimeout(this._iceNewTimers[ch]); this._iceNewTimers[ch] = null; }
    }
    this._unwireNetwork();
    this._unwireLifecycle();
    this._unwireUnload();
    // Teardown landing mid-connect (_connectStv() still awaiting `playable`) must cancel its
    // pending mediaReady timers too — otherwise the hard-cap fires up to 6s later on a session
    // that's already disconnected/errored, violating mediaReady's "once per connect" contract.
    this._cancelStvPlayable?.();
    this._cancelStvPlayable = null;
    this._closePeer(this._pcAsr);
    this._closePeer(this._pcStv);
    // Closing the downlink peer locally does not free the server's egress session: DELETE the
    // WHEP resource too. Every path that kills the transports reaches this (disconnect(),
    // _endWith(), connect()'s catch), so no path can leak the subscription. It rides keepalive
    // because teardown is often the last thing a page does, and a DELETE is safe to send twice.
    this._releaseCurrentWhep({ keepalive: true });
    // Stop the STV downlink's tracks and clear the elements' srcObject — otherwise the last
    // frame and any buffered audio linger after disconnect(). Element bindings survive, so
    // a later connect() re-binds the same elements.
    this._avatarMedia.teardown();
    try { this._hwMuteTimers.forEach(clearTimeout); this._hwMuteTimers = []; } catch { /* */ }
    this._stopVad();
    this._endScreenShare();
    this._stopStatsBeacon();
    this._releaseNoiseProcessor();
    try { this._micStream?.getTracks?.().forEach((t) => { t.onmute = t.onunmute = null; t.stop?.(); }); } catch { /* */ }
    try { if (this._socket) this._unwireSocket(this._socket); this._socket?.disconnect?.(); } catch { /* */ }
    if (this._capacityTimer) { clearTimeout(this._capacityTimer); this._capacityTimer = null; }
    this._pcAsr = this._pcStv = this._micStream = this._socket = this._asrAudioSender = this._onAsrIceCandidate = null;
    this._micPromise = null;   // a still-pending acquire lands in _attachMic's not-live guard and is stopped there
  }

  /**
   * Close a peer connection. Deferred to a macrotask when called from inside the peer's own
   * `ontrack` dispatch (i.e. an app calling `disconnect()` from a 'track' listener): Chromium
   * hangs the renderer if `RTCPeerConnection.close()` runs synchronously, or in a microtask,
   * inside `ontrack`. Callers null their reference right away either way, so the stale-pc guard
   * in `pc.ontrack` already ignores anything the peer fires before the deferred close lands.
   * @param {RTCPeerConnection|null|undefined} pc
   */
  _closePeer(pc) {
    if (!pc) return;
    const close = () => { try { pc.close?.(); } catch { /* already closed */ } };
    if (this._inOntrack) setTimeout(close, 0); else close();
  }

  _setState(s) {
    this.state = s;
    if (s === 'connected') this._startHealthWatchdog();
    this.emit('stateChange', { state: s });
  }

  /** Start the peer health tick (idempotent). It only acts while `connected`, so it can keep running across a recovery. */
  _startHealthWatchdog() {
    if (this._healthTimer) return;
    this._healthTimer = setInterval(() => this._healthTick(), this._timeouts.healthTick);
    /** @type {any} */ (this._healthTimer).unref?.();
  }

  _stopHealthWatchdog() {
    if (this._healthTimer) { clearInterval(this._healthTimer); this._healthTimer = null; }
    this._videoFlow = { pc: null, bytes: -1, since: 0, busy: false };
    this._stallRecoveries = 0;
  }

  /**
   * A peer can die with no ICE event: an external `close()` fires nothing, and a stalled sender
   * keeps ICE `connected` while no video arrives. Each tick catches both, then hands the channel
   * to `_recoverMedia`. Skipped while paused or released, when no media is expected.
   */
  _healthTick() {
    if (this.state !== 'connected' || this.paused || this._sessionReleased || this._resuming) {
      this._videoFlow = { pc: null, bytes: -1, since: 0, busy: false };   // the stall window starts fresh when checks resume
      return;
    }
    for (const ch of /** @type {const} */ (['asr', 'stv'])) {
      const pc = ch === 'asr' ? this._pcAsr : this._pcStv;
      if (pc && !this._mediaRecovering[ch] && peerIsDead(pc)) this._recoverMedia(ch, pc);
    }
    this._checkVideoFlow();
  }

  /** Recover the STV channel when its inbound video bytes have not grown for `timeouts.videoStall`. */
  _checkVideoFlow() {
    const pc = this._pcStv, flow = this._videoFlow;
    if (!pc || this.mode === 'audio' || this._mediaRecovering.stv || typeof pc.getStats !== 'function' || flow.busy) return;
    if (flow.pc !== pc) { this._videoFlow = { pc, bytes: -1, since: this._now(), busy: false }; }
    const cur = this._videoFlow;
    cur.busy = true;
    Promise.resolve(pc.getStats()).then((report) => {
      cur.busy = false;
      if (this._videoFlow !== cur || this._pcStv !== pc || this.state !== 'connected') return;
      let bytes = -1;
      report.forEach?.((r) => { if (r.type === 'inbound-rtp' && (r.kind || r.mediaType) === 'video') bytes = Math.max(bytes, r.bytesReceived ?? 0); });
      // A peer that never got a packet reports no video receiver. After a stall recovery that
      // means "still stalled"; before one it means there is nothing to judge yet.
      if (bytes < 0) { if (!this._stallRecoveries) return; bytes = 0; }
      const now = this._now();
      if (bytes > cur.bytes) {
        if (cur.bytes >= 0 && bytes > 0) this._stallRecoveries = 0;   // video flows again
        cur.bytes = bytes; cur.since = now;
        return;
      }
      if (now - cur.since >= this._timeouts.videoStall && !this._mediaRecovering.stv) {
        this._videoFlow = { pc: null, bytes: -1, since: 0, busy: false };
        if (this._stallRecoveries >= MAX_STALL_RESUBSCRIBES) {
          // Re-subscribing did not bring the video back: the session itself is bad.
          this._stallRecoveries = 0;
          this.emit('connectivityChanged', { channel: 'stv', state: 'recover_failed', detail: 'video stalled after re-subscribe' });
          this._coldReconnect('video stalled').catch((e) => this._endWith(e));
          return;
        }
        this._stallRecoveries++;
        this._recoverMedia('stv', pc);
      }
    }, () => { cur.busy = false; });
  }
}

// ─────────────────────────── helpers ───────────────────────────

/** Same TURN servers, ignoring order inside each entry's URL list. @param {any[]} [a] @param {any[]} [b] */
function sameIceServers(a, b) {
  const key = (/** @type {any[]} */ l) => JSON.stringify((l || []).map((s) => [[...(Array.isArray(s.urls) ? s.urls : [s.urls])].sort(), s.username || '', s.credential || '']));
  return key(a) === key(b);
}

/** True when a peer has failed or been closed, which fires no ICE event when closed from outside. @param {any} pc */
function peerIsDead(pc) {
  return pc.connectionState === 'failed' || pc.connectionState === 'closed' || pc.signalingState === 'closed';
}

/**
 * Caption text for the scripted opening turn (speechId `<nonce>-approved-permissions`)
 * when it carries `SILENT_OPENING`: the app sees `SILENT_OPENING_LABEL`, never the raw
 * phrase. `null` for every other turn, including a normal reply that happens to contain
 * the phrase, so the caller falls through to the regular text.
 * @param {unknown} speechId @param {unknown} text
 * @returns {string|null}
 */
function openingText(speechId, text) {
  return isOpeningSpeechId(speechId) && isSilentOpening(text) ? SILENT_OPENING_LABEL : null;
}


/** Fatal errors whose `error` event already fired, so `_endWith()` skips a second one. */
const ANNOUNCED = new WeakSet();
/**
 * The server's reason code from an `unsupportedClient` payload, or undefined. Only an upper-case
 * word of 1 to 64 characters passes. Nothing else from the frame is read.
 * @param {unknown} payload
 */
function serverCodeOf(payload) {
  const code = payload && typeof payload === 'object' ? /** @type {any} */ (payload).code : undefined;
  return typeof code === 'string' && /^[A-Z_]{1,64}$/.test(code) ? code : undefined;
}
/** The SDK error for a fatal socket event. @param {string} event @param {unknown} [payload] */
function fatalError(event, payload) {
  const info = FATAL_CODE[event];
  const serverCode = event === 'unsupportedClient' ? serverCodeOf(payload) : undefined;
  return new KalturaError({ type: `https://docs.kaltura.com/agentic/errors/${info.code}`, title: info.code.replace(/_/g, ' '), code: info.code, status: info.num || undefined, detail: info.detail, retryable: info.retry, serverCode });
}
/** A fatal socket event that ended `connect()`. @param {string} event @param {unknown} [payload] */
function fatal(event, payload) {
  const err = fatalError(event, payload);
  err.phase = 'connect';
  return err;
}
/** Map a getUserMedia rejection to a distinct SDK code + actionable guidance. */
function micError(err) {
  const name = (err && (err.name || err.constructor?.name)) || '';
  const M = {
    NotAllowedError: ['mic_permission_denied', 'Microphone permission was denied. Allow mic access in the browser/site settings and retry.'],
    SecurityError: ['mic_permission_denied', 'Microphone blocked by browser security policy (HTTPS/permissions). Allow mic access and retry.'],
    NotFoundError: ['mic_not_found', 'No microphone was found. Connect a mic (or input device) and retry.'],
    OverconstrainedError: ['mic_not_found', 'No microphone matched the requested constraints.'],
    NotReadableError: ['mic_in_use', 'The microphone is in use or unreadable (another app/tab may hold it). Close it and retry.'],
    AbortError: ['mic_in_use', 'Microphone access was aborted by the system. Retry.'],
  };
  const [code, detail] = M[name] || ['devices_permission_denied', 'getUserMedia({audio:true}) was denied or unavailable.'];
  return new KalturaError({ type: `https://docs.kaltura.com/agentic/errors/${code}`, title: code.replace(/_/g, ' '), code, detail, body: redact(String(err && err.message || err)) });
}
function timeoutErr(label, phase) {
  return new KalturaError({ type: 'https://docs.kaltura.com/agentic/errors/timeout', title: 'timeout', code: 'timeout', detail: `${label}: timed out waiting for the server${phase ? ` (step: ${phase})` : ''}. Trying again can help.`, phase, retryable: true });
}
/** The server reported a mic-uplink signaling error. Same code, phase and retry hint as the ASR timeout it replaces. @param {unknown} p */
function asrSignalErr(p) {
  return new KalturaError({ type: 'https://docs.kaltura.com/agentic/errors/timeout', title: 'timeout', code: 'timeout', phase: 'asr', retryable: true, detail: 'ASRConnectionFailed: the server reported a signaling error while setting up the microphone link (step: asr). Trying again can help.', body: p });
}
/** One connect lane finishing after the session was torn down (the other lane failed first, or the app disconnected). */
function noTokenErr() {
  return new KalturaError({ type: 'about:blank', title: 'no token', code: 'invalid_state', detail: 'The session has no token: disconnect() clears it. Call setToken() with a fresh conversation KS before connecting again.' });
}
function connectAbortedErr() {
  return new KalturaError({ type: 'about:blank', title: 'connect aborted', code: 'connect_failed', phase: 'connect', retryable: true, detail: 'The session was torn down while this handshake was in flight.' });
}
function deadline(ms) { const end = Date.now() + ms; return { expired: () => Date.now() > end }; }
function whepStatusHint(status) {
  if (status === 404) return 'WHEP 404 — no active STV session (recreate the session).';
  if (status === 409) return 'WHEP 409 — the stream already has a viewer.';
  if (status === 415) return 'WHEP 415 — wrong content-type (must be application/sdp).';
  return `WHEP HTTP ${status}.`;
}
function ua() { return (typeof navigator !== 'undefined' && navigator.userAgent) || 'kaltura-intelligent-agents-sdk'; }
async function defaultGetDisplayMedia(constraints) {
  const md = globalThis.navigator?.mediaDevices;
  if (!md?.getDisplayMedia) throw unsupported('This browser cannot share a screen (getDisplayMedia is missing). Use a current desktop browser, or pass cfg.getDisplayMedia.');
  return md.getDisplayMedia(constraints);
}
async function defaultGetUserMedia(constraints) {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices) throw new Error('getUserMedia unavailable — inject one for non-browser use.');
  return navigator.mediaDevices.getUserMedia(constraints);
}
