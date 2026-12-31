/**
 * Wire helpers — pure functions that build the exact socket payloads and ICE
 * configs the live runtime expects (WIRE-PROTOCOL §2–§6). No I/O, no state —
 * unit-testable in isolation and reused by the session machine.
 */
import { parseToolCall, GENUI_RUNTIMES, genuiRuntimeAlias } from '../core/stream.js';
import { isPrivateOrLoopbackHost } from '../core/net-guard.js';

/** Default session-server host (overridden by appInit's conversationManagerUrl). */
export const DEFAULT_CM_URL = 'https://conversation.avatar.us.kaltura.ai';

/**
 * The valid `force_experience` values (single source of truth). The server rejects
 * anything else with HTTP 422, so the SDK validates against this list BEFORE the
 * network call. Used by `conversations.stream` (headless). The live `buildJoin` always
 * sends `avatar_only`.
 */
export const EXPERIENCES = ['markdown', 'summarization', 'flashcards', 'avatar_only'];

/**
 * The `model_type` wire values (LOWERCASE, see the Converse section of
 * docs/api/operate.md). There is no `'DEFAULT'` literal: the field is
 * omitted to use the server default. The explicit values are `'fast'` and
 * `'smart'`, sent only when the caller asks for them; `primary` is a sentinel
 * meaning "omit".
 *
 * The SDK cannot prove which model replied. Callers can assert acceptance,
 * not model identity.
 * @type {{readonly fast:'fast', readonly smart:'smart', readonly primary:null}}
 */
export const MODEL_TYPES = Object.freeze({ fast: 'fast', smart: 'smart', primary: null });

/**
 * Normalize a caller-supplied model selector to its wire value, or `undefined`
 * (= OMIT the field). Accepts `'fast'` or `'smart'` (any case, trimmed),
 * `'primary'`/`'default'`/empty/null (→ omit). Anything else is also omitted;
 * here we only canonicalize the two documented choices. Pure, never throws.
 * @param {unknown} sel
 * @returns {('fast'|'smart'|undefined)}
 */
export function modelTypeWire(sel) {
  if (typeof sel !== 'string') return undefined;
  const v = sel.trim().toLowerCase();
  return v === 'fast' || v === 'smart' ? v : undefined;
}

/**
 * Map a streamed brain segment to the AGENT-initiated action it represents, for
 * the guardrail gate (`_gateAgentAction`; OWASP LLM06 Excessive Agency). Returns
 * `null` for spoken/control segments (text/avatar/think/turn) so the gate is
 * SKIPPED — the default-allow path keeps existing nav/GenUI flowing untouched.
 *
 * A real GenUI segment carries its runtime in
 * `seg.metadata.runtimeName` (NOT a top-level `seg.runtimeName`) and an
 * adapter-normalized `seg.type` ending in `-tool` (e.g. `followups-tool`). We
 * read BOTH and strip the trailing `-tool`. The synthetic `navigate` action has
 * NO real typed segment — real nav is a `type:"tool"` call (`navigate_to_slide`),
 * which already maps to `tool-call` above; Presenter never parses spoken text.
 * We classify `type:'navigate'` only so a SYNTHETIC test fixture can exercise
 * the veto; the docs label that demo synthetic.
 *
 * Mapping (→ `_gateAgentAction` action types):
 *   - `type:"tool"` native function call → `tool-call` (runtime = the tool name)
 *   - `user-properties-form`            → `structured-data-form`
 *   - any other genui runtime (the nine built-in tools, plus aliases such as `video-tool` → `external-video`)  → `render-genui`
 *   - `navigate` (synthetic only)       → `navigate`
 *   - spoken/control/empty              → `null` (not gated)
 *
 * `sources`/`followups` map to `render-genui` (NOT a distinct vetoable type) so
 * the default policy never blocks them — only an explicit `genui:false` would.
 * A `tool-call` carries the parsed `{name,args}` in `payload` (via
 * {@link import('../core/stream.js').parseToolCall}) so the guardrail hook can
 * veto a specific client command by name. Pure, never throws.
 * @param {unknown} seg A parsed brainSegment object.
 * @returns {{type:string, runtime:string, runtimeName:string, widgetName:string, payload:any}|null}
 */
export function classifyAgentAction(seg) {
  if (!seg || typeof seg !== 'object') return null;
  const s = /** @type {Record<string, any>} */ (seg);

  // Native function-calling tool call (the client-side-command channel). The
  // tool name doubles as the action `runtime` so a policy/hook can gate by name.
  if (s.type === 'tool') {
    const call = parseToolCall(s);
    if (!call) return null;
    return { type: 'tool-call', runtime: call.name, runtimeName: call.name, widgetName: '', payload: call };
  }

  const metadata = (s.metadata && typeof s.metadata === 'object') ? s.metadata : {};
  const runtimeName = pickStr(metadata.runtimeName, s.runtimeName, s.runtime_name);
  const widgetName = pickStr(metadata.widgetName, s.widgetName, s.widget_name);
  // Normalize the segment type / runtime by stripping the trailing `-tool`, then map aliases.
  const typeKey = stripTool(s.type);
  const typeRuntime = genuiRuntimeAlias(typeKey);
  const runtime = genuiRuntimeAlias(stripTool(runtimeName)) || (RUNTIME_KEYS.has(typeRuntime) ? typeRuntime : '');

  // Synthetic navigate (no real typed nav segment — see Presenter for real nav).
  if (typeKey === 'navigate' || runtime === 'navigate') {
    return { type: 'navigate', runtime: 'navigate', runtimeName, widgetName, payload: s.content ?? s.payload ?? null };
  }
  if (!runtime) return null;   // spoken/control/empty → not a gateable action
  const type = runtime === 'user-properties-form' ? 'structured-data-form' : 'render-genui';
  return { type, runtime, runtimeName, widgetName, payload: s.content ?? null };
}

/**
 * The adapter-normalized GenUI runtime keys (after `-tool` stripping). DERIVED
 * from `core/stream.js`'s `GENUI_RUNTIMES` (the single source of truth) —
 * the same derivation `genui/parse.js`'s `RUNTIMES` uses — so the two lists can
 * never drift.
 */
const RUNTIME_KEYS = new Set(GENUI_RUNTIMES.map((r) => r.replace(/-tool$/, '')));

/** Strip a trailing `-tool` suffix from a wire type/runtime; '' for non-strings. @param {unknown} v */
function stripTool(v) { return typeof v === 'string' ? v.trim().replace(/-tool$/, '') : ''; }
/** First non-empty trimmed string among candidates, else ''. @param {...unknown} cands */
function pickStr(...cands) { for (const c of cands) if (typeof c === 'string' && c.trim()) return c.trim(); return ''; }

/** The SDK's default TURN credentials, used when the caller gives none. */
export const DEFAULT_TURN_CREDENTIALS = Object.freeze({ username: 'kaltura', credential: 'avatar' });

/**
 * Build the 4-URL TURN block. Explicit ports+transports are REQUIRED — a bare
 * `turn:host` yields no relay candidate and the uplink silently sends 0 packets
 * (WIRE-PROTOCOL §5). The SDK supplies default TURN credentials; pass `creds` to override them.
 * @param {string} turnServerUrl Hostname (with or without `turn:`/trailing slash).
 * @param {{username?:string, credential?:string}} [creds]
 * @returns {{urls:string[], username:string, credential:string}|null} `null` when the host is empty.
 */
export function turnServers(turnServerUrl, creds = {}) {
  const host = String(turnServerUrl || '').replace(/\/$/, '').replace(/^turns?:/, '');
  if (!host) return null;
  return {
    urls: [
      `turn:${host}:80?transport=udp`,
      `turn:${host}:443?transport=udp`,
      `turn:${host}:80?transport=tcp`,
      `turns:${host}:443?transport=tcp`,
    ],
    username: creds.username || DEFAULT_TURN_CREDENTIALS.username,
    credential: creds.credential || DEFAULT_TURN_CREDENTIALS.credential,
  };
}

/**
 * RTCConfiguration per channel. ASR → `all`; STV → `relay` (`all` on Firefox).
 * @param {'asr'|'stv'} channel
 * @param {RTCIceServer|RTCIceServer[]|null} turn One TURN entry (from {@link turnServers}) or a list of them.
 * @param {boolean} [isFirefox]
 * @returns {RTCConfiguration}
 */
export function iceConfig(channel, turn, isFirefox = false) {
  /** @type {RTCIceTransportPolicy} */
  const policy = channel === 'stv' ? (isFirefox ? 'all' : 'relay') : 'all';
  return { iceServers: Array.isArray(turn) ? turn : turn ? [turn] : [], iceTransportPolicy: policy, bundlePolicy: 'max-bundle' };
}

const MAX_SERVER_TURN_URLS = 8;
const TURN_URL_RE = /^turns?:(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::\d{1,5})?(?:\?transport=(?:udp|tcp))?$/i;
const HOST_PORT_RE = /^(\[[0-9a-f:.]+\]|[a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::(\d{1,5}))?$/i;
const MAX_TTL_S = 30 * 86400;

/** TURN URLs for one server-sent item: a full URL, `host:port`, or a bare host (a dotted name or IP, so stray words don't count). `[]` when unusable. @param {string} item */
function expandTurnUrl(item) {
  // A scheme with no port is read as a bare host: it gets the explicit ports and transports.
  const s = item.replace(/\/$/, '').replace(/^turns?:(?=(\[[^\]]+\]|[^:?/]+)$)/i, '').replace(/^turns?:/i, (m) => m.toLowerCase());
  if (/^turns?:/i.test(s)) {
    const port = /:(\d+)(?:\?|$)/.exec(s.replace(/^turns?:\[[^\]]*\]/i, ''))?.[1];
    return TURN_URL_RE.test(s) && (port == null || (Number(port) >= 1 && Number(port) <= 65535)) ? [s] : [];
  }
  const m = HOST_PORT_RE.exec(s);
  if (!m) return [];
  if (!m[2]) return /** @type {{urls:string[]}} */ (turnServers(m[1])).urls;
  const port = Number(m[2]);
  return port >= 1 && port <= 65535 ? [`turn:${m[1]}:${port}?transport=udp`, `turn:${m[1]}:${port}?transport=tcp`] : [];
}

/** Lower-case host of a `turn:`/`turns:` URL, or `''`. @param {string} url */
function turnHost(url) { return /^turns?:(.+):\d+:(?:udp|tcp)$/.exec(turnUrlKeys(url)[0] || '')?.[1] || ''; }

/** `[, host, port]` for an unbracketed IPv6 host with a port (`::1:3478`), else `null`. Plain string scans: no regex backtracking on library input. @param {string} h */
function unbracketedV6(h) {
  const i = h.lastIndexOf(':');
  const host = h.slice(0, i);
  return i > 0 && /^\d+$/.test(h.slice(i + 1)) && host.slice(1, -1).includes(':') ? [h, host, h.slice(i + 1)] : null;
}

/**
 * Keys that compare a `turn:`/`turns:` URL however a browser spells it: `scheme:host:port:transport`,
 * with the scheme and host in lower case, an IPv6 host with or without brackets, port 3478
 * (`turn:`) or 5349 (`turns:`) when none, and transport udp (`turn:`) or tcp (`turns:`) when none.
 * A browser reports a TURN error with its own spelling of the URL (Chromium adds the port and the
 * transport, Firefox drops the query string). Pass `reported` for such a URL: a `turn:` URL with
 * no transport then gives both the udp and the tcp key, because it may stand for either.
 * `[]` when `url` is not a TURN URL.
 * @param {unknown} url @param {boolean} [reported] @returns {string[]}
 */
export function turnUrlKeys(url, reported = false) {
  const m = typeof url === 'string' ? /^(turns?):([^?]*)(?:\?(.*))?$/i.exec(url.trim()) : null;
  if (!m) return [];
  const scheme = m[1].toLowerCase();
  // `[v6]:port`, unbracketed `v6:port` (Chromium), `host:port`, or a host alone.
  const hp = /^\[([^\]]+)\](?::(\d+))?$/.exec(m[2]) || unbracketedV6(m[2]) || /^([^:]+)(?::(\d+))?$/.exec(m[2]);
  if (!hp) return [];
  const port = Number(hp[2] || (scheme === 'turns' ? 5349 : 3478));
  const transport = /(?:^|&)transport=(udp|tcp)(?:&|$)/i.exec(m[3] || '')?.[1].toLowerCase();
  const base = `${scheme}:${hp[1].toLowerCase()}:${port}:`;
  if (transport) return [base + transport];
  if (scheme === 'turns') return [`${base}tcp`];
  return reported ? [`${base}udp`, `${base}tcp`] : [`${base}udp`];
}

/**
 * Read the TURN credentials a server message carries, without trusting its shape. Accepts an
 * object or a JSON string; `url`, `urls` or `uri` (a bare host, `host:port`, full `turn:`/`turns:`
 * URLs, a list, or a comma- or space-separated string); `credential` or `password`. Bad URLs are
 * dropped one by one and at most 8 are kept. An entry with no URL keeps `urls: []`: the caller
 * picks the host. Expiry comes from `ttl` (seconds, 60 s to 30 days) counted from `receivedAt`,
 * else from a `<unix seconds>:` username prefix within the next 30 days, else it is unknown (`null`).
 * @param {unknown} raw
 * @param {number} [receivedAt] ms timestamp of arrival on this client's clock.
 * @returns {{entry: {urls:string[], username:string, credential:string}|null, expiresAt: number|null, ttlSec: number|null, reason: 'ok'|'no_host'|'not_object'|'no_credentials'|'no_usable_url'}}
 */
export function normalizeServerTurn(raw, receivedAt = Date.now()) {
  const none = (/** @type {'not_object'|'no_credentials'|'no_usable_url'} */ reason) => ({ entry: null, expiresAt: null, ttlSec: null, reason });
  let t = raw;
  if (typeof t === 'string') { try { t = JSON.parse(t); } catch { return none('not_object'); } }
  if (!t || typeof t !== 'object' || Array.isArray(t)) return none('not_object');
  const o = /** @type {Record<string, unknown>} */ (t);
  const username = o.username;
  const credential = o.credential ?? o.password;
  if (typeof username !== 'string' || !username || typeof credential !== 'string' || !credential) return none('no_credentials');
  // The first field with content: an empty `urls` must not hide a usable `url`.
  const given = [o.urls, o.url, o.uri].find((v) => (Array.isArray(v) ? v.length : typeof v === 'string' && v.trim()));
  const items = (Array.isArray(given) ? given : [given]).flatMap((u) => (typeof u === 'string' ? u.trim().split(/[\s,]+/) : [])).filter(Boolean);
  const urls = [...new Set(items.flatMap(expandTurnUrl))].slice(0, MAX_SERVER_TURN_URLS);
  if (items.length && !urls.length) return none('no_usable_url');
  let ttlSec = Number(o.ttl);
  let expiresAt = null;
  if (Number.isFinite(ttlSec) && ttlSec >= 60 && ttlSec <= MAX_TTL_S) expiresAt = receivedAt + ttlSec * 1000;
  else {
    ttlSec = NaN;
    const m = /^(\d{9,11}):/.exec(username);
    const at = m ? Number(m[1]) * 1000 : NaN;
    if (at > receivedAt && at <= receivedAt + MAX_TTL_S * 1000) { expiresAt = at; ttlSec = (at - receivedAt) / 1000; }
  }
  return { entry: { urls, username, credential }, expiresAt, ttlSec: Number.isFinite(ttlSec) ? ttlSec : null, reason: urls.length ? 'ok' : 'no_host' };
}

/** The most ICE server URLs one peer gets, across all entries: Firefox warns at 5 or more. */
const MAX_ICE_URLS = 4;

/** Which transport comes first when URLs are picked. UDP carries media best; TLS passes the most networks. */
const PRIMARY_ORDER = Object.freeze(['udp', 'tls', 'tcp']);
const FALLBACK_ORDER = Object.freeze(['tls', 'udp', 'tcp']);

/** @param {string} url @returns {'udp'|'tcp'|'tls'} */
function transportClass(url) {
  const key = turnUrlKeys(url)[0] || '';
  if (key.startsWith('turns:')) return 'tls';
  return key.endsWith(':udp') ? 'udp' : 'tcp';
}

/**
 * At most `n` of `urls`: one per transport in `order` first, then the rest. Port 443 wins a tie
 * (it passes more firewalls). The result keeps the input order.
 * @param {string[]} urls @param {number} n @param {readonly string[]} order @returns {string[]}
 */
function pickUrls(urls, n, order) {
  const on443 = (/** @type {string} */ u) => Number(/:443:(?:udp|tcp)$/.test(turnUrlKeys(u)[0] || ''));
  const ranked = [...urls].sort((a, b) => on443(b) - on443(a));
  const chosen = new Set(order.flatMap((c) => ranked.find((u) => transportClass(u) === c) ?? []).slice(0, n));
  for (const u of ranked) if (chosen.size < n) chosen.add(u);
  return urls.filter((u) => chosen.has(u));
}

/**
 * The ICE server list for one peer, with at most 4 URLs in total (Firefox warns at 5 or more).
 * The server's per-session entry comes first, so it wins ties, with up to 3 URLs that cover UDP,
 * TCP and TLS. The configured entry (`turnServerUrl` with `turnCredentials` or the SDK default)
 * follows with the rest, as a fallback, so a peer connects whichever one the relay accepts. Both
 * are gathered in parallel. No URL is in both entries: browsers share one UDP socket per relay
 * address, so a refused credential would otherwise also block the other one.
 * A server entry with no host uses `turnServerUrl`, unless the caller passed its own credentials, even one field
 * (those belong to the caller's server, which must never get the session's credentials). Caller
 * credentials for a host the server entry doesn't name are used alone. With `fallbackRefused`
 * (the relay refused the configured entry), the server entry is used alone, with up to 4 URLs.
 * @param {{server?: {urls:string[], username:string, credential:string}|null, turnServerUrl?: string, turnCredentials?: {username?:string, credential?:string}, fallbackRefused?: boolean}} [opts]
 * @returns {RTCIceServer[]}
 */
export function iceServersFor({ server = null, turnServerUrl = '', turnCredentials, fallbackRefused = false } = {}) {
  const fallback = turnServers(turnServerUrl, turnCredentials || {});
  // Compare the resolved pair, so a caller field filled in with a default still counts as the caller's.
  const ownCreds = !!fallback && !(fallback.username === DEFAULT_TURN_CREDENTIALS.username && fallback.credential === DEFAULT_TURN_CREDENTIALS.credential);
  let s = server;
  if (s && !s.urls.length) s = !ownCreds && fallback ? { ...s, urls: fallback.urls } : null;
  if (!s) return fallback ? [fallback] : [];
  const alone = () => [{ ...s, urls: pickUrls(s.urls, MAX_ICE_URLS, PRIMARY_ORDER) }];
  if (!fallback) return alone();
  if (ownCreds && !s.urls.some((u) => turnHost(u) === turnHost(fallback.urls[0]))) return [fallback];
  const same = s.username === fallback.username && s.credential === fallback.credential
    && s.urls.length === fallback.urls.length && s.urls.every((u) => fallback.urls.includes(u));
  if (fallbackRefused || same) return alone();
  // One URL slot stays free for the configured entry.
  const first = { ...s, urls: pickUrls(s.urls, MAX_ICE_URLS - 1, PRIMARY_ORDER) };
  const used = new Set(first.urls.flatMap((u) => turnUrlKeys(u)));
  const free = fallback.urls.filter((u) => !turnUrlKeys(u).some((k) => used.has(k)));
  return [first, { ...fallback, urls: pickUrls(free, MAX_ICE_URLS - first.urls.length, FALLBACK_ORDER) }];
}

/**
 * `new RTCCtor(config)`, with one feature-detected fallback: WebKit's native
 * ICE-server URL parser rejects ANY `?transport=` query string on a
 * `turn:`/`turns:` URL (`new RTCPeerConnection()` throws
 * synchronously, "Invalid TURN URL query string", before any connection
 * attempt). Retried once with those query strings stripped — `turn:host:443`
 * still defaults to UDP and `turns:host:443` still defaults to TCP+TLS per
 * RFC 7065, so 3 of the 4 URLs built by turnServers() keep working
 * unchanged; only the plain-TCP-on-port-80 fallback (which has no
 * query-less spelling) is lost, on this engine only.
 * @param {new (config: RTCConfiguration) => RTCPeerConnection} RTCCtor
 * @param {RTCConfiguration} config
 * @returns {RTCPeerConnection}
 */
export function createPeerConnection(RTCCtor, config) {
  try {
    return new RTCCtor(config);
  } catch (err) {
    const hasQuery = config.iceServers?.some((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]).some((u) => typeof u === 'string' && u.includes('?')));
    if (!hasQuery || !/turn url query string/i.test(String(err?.message))) throw err;
    return new RTCCtor({ ...config, iceServers: withoutTurnQuery(config.iceServers) });
  }
}

/**
 * The same ICE servers with every `?` query string removed from their URLs, for engines that
 * reject `?transport=` (see {@link createPeerConnection}). Plain `turn:` TCP URLs are dropped (without
 * the query they would mean UDP), then duplicates, then entries left with no URL.
 * @param {RTCIceServer[]} iceServers
 * @returns {RTCIceServer[]}
 */
export function withoutTurnQuery(iceServers) {
  return iceServers.map((s) => ({
    ...s,
    urls: [...new Set((Array.isArray(s.urls) ? s.urls : [s.urls])
      .filter((u) => !(typeof u === 'string' && /^turn:[^?]*\?(.*&)?transport=tcp(&|$)/i.test(u)))
      .map((u) => (typeof u === 'string' ? u.split('?')[0] : u)))],
  })).filter((s) => s.urls.length);
}

/**
 * The `join` payload (WIRE-PROTOCOL §4a; `out join` in test/fixtures/golden-session.json). The server reads
 * `kaltura.{ks,entryId,threadId}` and routes by socket.id; the rest is sent for
 * parity with the production clients.
 *
 * IMPORTANT: `kaltura.ks` (the enriched conversation KS from
 * appInit) MUST be included — without it the session server accepts the
 * socket and emits `onServerConnected` but then never responds to `join`
 * (no `clientConfiguration`/`joinComplete`), and the connect stalls/drops.
 * @param {object} opts {room, ks, threadId?, entryId?, contextId?, contextType?, capabilities?, userAgent?, isMobile?, client?, requestVars?}
 */
export function buildJoin(opts) {
  const kaltura = {
    contextId: opts.contextId,
    threadId: opts.threadId,
    force_experience: 'avatar_only',
    capabilities: opts.capabilities || { avatar: 'on', generate_followup_questions: 'on' },
  };
  if (opts.ks) kaltura.ks = opts.ks;          // required by the live runtime to advance past join
  if (opts.entryId) kaltura.entryId = opts.entryId;
  if (opts.contextType) kaltura.contextType = opts.contextType;
  // Join-time `{{var}}` values — already validated by the caller
  // (`assertRequestVars`) before this is built; passed through as-is on the wire.
  if (opts.requestVars) kaltura.request_vars = opts.requestVars;
  return {
    client: opts.client,
    room: opts.room,
    channel: opts.room,
    kaltura,
    userAgent: opts.userAgent || '',
    userAgentHints: null,
    isMobile: !!opts.isMobile,
    channel_password: null,
    peer_name: 'unknown',
    peer_video: false,
    peer_audio: true,
  };
}

/**
 * The `stvNewSession` create payload. `cast_mode` selects the egress: default/
 * omit ⇒ SRS WHEP (working). NEVER default to `'webrtc'` (leaks a private STV
 * address and fails); the SDK only ever omits it.
 * @param {string} roomId @param {string} [castMode]
 */
export function buildStvNewSession(roomId, castMode) {
  return castMode ? { room_id: roomId, cast_mode: castMode } : { room_id: roomId };
}

/**
 * The WHEP play URL. Prefer the server-returned `webrtc_url`; else build the SRS
 * form. (WIRE-PROTOCOL §6.)
 * @param {string|undefined} webrtcUrl @param {string} srsBaseUrl @param {string} sessionId
 */
export function whepUrl(webrtcUrl, srsBaseUrl, sessionId) {
  if (webrtcUrl) return webrtcUrl;
  return `${String(srsBaseUrl).replace(/\/$/, '')}/rtc/v1/whep/?app=app&stream=${sessionId}`;
}

/** True if a WHEP URL's host is a private/loopback/link-local address — the shape that's actually broken (unreachable from a browser), regardless of which cast_mode produced it. @param {string} url */
export function whepUrlHasPrivateIp(url) {
  return isPrivateOrLoopbackHost(String(url));
}

/** Linear-time `url.replace(/[?#].*$/, '').replace(/\/+$/, '')`: the URL comes from the server, so no backtracking regex on it. @param {string} url */
function withoutQueryAndTrailingSlashes(url) {
  let end = url.search(/[?#]/);
  if (end === -1) end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end -= 1;
  return url.slice(0, end);
}

/**
 * The URL the WHEP resource (this viewer of this STV session) is released at with a `DELETE`.
 *
 * The subscribe 201 carries a `Location` header. Absolute → used as-is. Relative and naming a
 * viewer (`…/viewer/{viewerId}`) → the `/viewer/…` suffix is appended to the subscribe URL: the
 * header is path-absolute from the media server's own root, so plain URL resolution would drop the
 * path prefix the subscribe URL carries and the DELETE would miss. Any other relative header
 * resolves against the subscribe URL the standard way (the `srsBaseUrl` fallback form's
 * `?action=delete` shape).
 * @param {string} location   `Location` header from the 201.
 * @param {string} requestUrl The URL the subscribe was POSTed to.
 */
export function whepResourceUrl(location, requestUrl) {
  const loc = String(location);
  const viewer = loc.indexOf('/viewer/');
  if (viewer !== -1 && !/^[a-z][a-z0-9+.-]*:\/\//i.test(loc)) {
    return `${withoutQueryAndTrailingSlashes(String(requestUrl))}${loc.slice(viewer)}`;
  }
  try { return new URL(loc, requestUrl).href; } catch { return loc; }
}

/** The text-injection payload for {@link speak}. @param {string} text @param {boolean} [isFinal] @param {boolean} [isSpeechStart] */
export function buildTextEntered(text, isFinal = true, isSpeechStart) {
  const p = { text, isFinal };
  if (isSpeechStart !== undefined) p.isSpeechStart = isSpeechStart;
  return p;
}

/** Detect the audio/phone-mode stvNewSession reply (no STV video). @param {any} payload */
export function isAudioMode(payload) {
  return !!(payload && payload.status && /no STV session/i.test(payload.status));
}

/** Capacity re-poll backoff schedule (seconds); clamps at the last entry once exhausted (WIRE-PROTOCOL §4b). */
export const CAPACITY_BACKOFF = [30, 45, 60, 90, 120, 180, 240, 300, 360];
