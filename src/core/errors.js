/**
 * Error model — every error the SDK throws is a {@link KalturaError} shaped as
 * an RFC 9457 "problem detail" ({type,title,status,detail,instance,...}), even
 * though the upstream APIs return errors inconsistently (sometimes HTTP 200
 * with a `{message}` body). The SDK normalizes all of them into one stable
 * contract, so callers branch on a machine-readable `code`, never on prose.
 *
 * Every field that can carry upstream free text (`title`, `detail`, `body`) is
 * passed through {@link redact}/{@link redactString} so a token embedded in an
 * upstream error message can never surface in a thrown error.
 */
import { redact, redactString } from './redact.js';

/**
 * Phase times of a `connect()`, in ms from the start of that call. A phase that was not reached
 * is absent. `firstFrame` is also absent when no frame was painted in time.
 * @typedef {object} ConnectTimings
 * @property {number} [micRequested]        The microphone request started.
 * @property {number} [socketOpen]          The socket opened.
 * @property {number} [serverConnected]     The server acknowledged the connection.
 * @property {number} [joinComplete]        The room join finished.
 * @property {number} [stvNewSessionReply]  The avatar session was created.
 * @property {number} [whepSent]            The WHEP subscribe request left.
 * @property {number} [whepAnswer]          The WHEP answer arrived.
 * @property {number} [iceConnectedStv]     The video peer's ICE connected.
 * @property {number} [firstTrack]          The first downlink track arrived.
 * @property {number} [firstFrame]          The first video frame was painted.
 * @property {number} [mediaReady]          `mediaReady` was emitted.
 * @property {number} [asrReady]            The microphone uplink was negotiated.
 * @property {number} [approved]            `approvedPermissions` was sent.
 * @property {number} [connected]           The state became `connected`.
 */

/**
 * @typedef {object} ProblemDetail
 * @property {string} type            A URI-reference identifying the problem class.
 * @property {string} title           Short human-readable summary.
 * @property {number} [status]        HTTP status, when there was one.
 * @property {string} [detail]        Human-readable explanation for this occurrence.
 * @property {string} [instance]      The request path/instance.
 * @property {string} code            Stable machine-readable code (SDK-assigned).
 * @property {string} [requestId]     Correlation id echoed from the response, if any.
 * @property {Record<string,string>} [headers]  Diagnostic response headers (see response-headers.js), when a response arrived.
 * @property {unknown} [body]         The (redacted) upstream response body.
 * @property {string} [serverCode]   On a live-session `unsupported_client` error: the server's own reason code, when it is an upper-case word (`INVALID_KS`, `USAGE_LIMIT_EXCEEDED`, `INTERNAL_ERROR`). Absent otherwise. `code` is unchanged.
 * @property {string} [phase]         The connect step that failed, on a live-session error (`serverConnect`, `join`, `joinComplete`, `agent`, `asr`, `whep`, `ice`, `connect`, `reconnect`).
 * @property {boolean} [retryable]    True when trying the same call again can succeed. Absent when the SDK has no opinion.
 * @property {number} [retryAfter]    Whole seconds to wait before retrying, from the response's `Retry-After` header (a number of seconds or an HTTP-date). Absent when the header is missing or unreadable.
 * @property {ConnectTimings} [timings]  The connect phases reached before a failed `connect()` (set by the live session, not by the constructor).
 * @property {object} [network]      Why the network failed, on a live-session `connect()` that failed at the server handshake: `{ cause, blocked, userMessage, report, probes }` (see `checkNetwork`). Host names only.
 * @property {object} [ice]          Sanitized ICE snapshot (candidate counts by type, STUN/TURN error codes, a cause and a hint) on an `ice_failed` error. No addresses or credentials.
 * @property {unknown} [cause]        The error this one wraps, when the SDK replaced it with a clearer one.
 */

export class KalturaError extends Error {
  /** @param {ProblemDetail} problem */
  constructor(problem) {
    super(redactString(problem.detail || problem.title || problem.code));
    this.name = 'KalturaError';
    /** @type {string} */ this.type = problem.type;
    /** @type {string} */ this.title = redactString(problem.title);
    /** @type {number|undefined} */ this.status = problem.status;
    /** @type {string|undefined} */ this.detail = problem.detail ? redactString(problem.detail) : undefined;
    /** @type {string|undefined} */ this.instance = problem.instance;
    /** @type {string} */ this.code = problem.code;
    /** @type {string|undefined} */ this.requestId = problem.requestId;
    /** @type {Record<string,string>|undefined} */ this.headers = problem.headers && Object.keys(problem.headers).length ? { ...problem.headers } : undefined;
    /** @type {unknown} */ this.body = redact(problem.body);
    /** @type {string|undefined} */ this.serverCode = problem.serverCode;
    /** @type {string|undefined} */ this.phase = problem.phase;
    /** @type {boolean|undefined} */ this.retryable = problem.retryable;
    /** @type {number|undefined} */ this.retryAfter = problem.retryAfter;
    /** @type {object|undefined} */ this.ice = problem.ice;
    /** @type {object|undefined} */ this.network = problem.network;
    if (problem.cause !== undefined) Object.defineProperty(this, 'cause', { value: problem.cause, enumerable: false, writable: true, configurable: true });
  }

  /** RFC 9457 JSON representation (already redacted). */
  toJSON() {
    return {
      type: this.type, title: this.title, status: this.status,
      detail: this.detail, instance: this.instance, code: this.code,
      requestId: this.requestId, headers: this.headers, body: this.body,
      ...(this.serverCode !== undefined && { serverCode: this.serverCode }),
      ...(this.phase !== undefined && { phase: this.phase }),
      ...(this.retryable !== undefined && { retryable: this.retryable }),
      ...(this.retryAfter !== undefined && { retryAfter: this.retryAfter }),
      ...(this.ice !== undefined && { ice: this.ice }),
      ...(this.network !== undefined && { network: this.network }),
    };
  }
}

const BASE = 'https://docs.kaltura.com/agentic/errors/';

/** Map a known upstream error string to a stable SDK code.
 * @type {Array<[RegExp, string]>}
 */
const CODE_BY_PATTERN = [
  [/AGENT_PARTNER_CONFIG_GENIE_ID_MISMATCH/i, 'genie_id_mismatch'],
  [/AGENT_PARTNER_CONFIG_NOT_FOUND/i, 'intellect_not_found'],
  [/AGENT_NOT_FOUND/i, 'agent_not_found'],
  [/CATALOG_ITEM_NOT_FOUND/i, 'catalog_item_not_found'],
  [/INVALID_INSIGHT_SETTINGS/i, 'invalid_insight_settings'],
  [/LIFECYCLE_RULE_NOT_FOUND/i, 'lifecycle_rule_not_found'],
  [/INSIGHT_SETTING_NOT_FOUND/i, 'insight_setting_not_found'],
  [/VOICE_DOES_NOT_EXIST_ON_ELEVEN_LABS/i, 'voice_not_found_elevenlabs'],
  [/VOICE_DOES_NOT_EXIST_ON_CARTESIA/i, 'voice_not_found_cartesia'],
  [/VOICE_DOES_NOT_HAVE_SAMPLES/i, 'voice_has_no_samples'],
  [/UPLOAD_TOKEN_FILE_TYPE_RESTRICTED_FOR_UPLOAD/i, 'upload_file_type_restricted'],
  [/Invalid filter type/i, 'invalid_filter'],
  [/union_tag_not_found/i, 'missing_discriminator'],
];

/** Actionable next step appended to `detail` for codes that need one.
 * @type {Record<string,string>}
 */
const HINT_BY_CODE = {
  payment_required: 'The server refused the request as Payment Required, which points to a plan or entitlement limit. Check the plan with your Kaltura contact. A temporary load limit is not reported this way: a live conversation gets the retryable capacity_unavailable instead.',
  voice_has_no_samples: 'The provider holds no audio samples for this voice, so it cannot be cloned. Upload an audio file with catalog.createVoice instead.',
  upload_file_type_restricted: 'The account restricts this file type for upload. Upload a different file type, or ask your Kaltura contact about the account\'s file type restriction.',
};

/** Codes where the same call always gets the same answer. */
const NOT_RETRYABLE = new Set(['payment_required', 'voice_has_no_samples', 'upload_file_type_restricted']);

/** @param {number} status */
function codeForStatus(status) {
  if (status === 400) return 'bad_request';
  if (status === 401) return 'unauthorized';
  if (status === 402) return 'payment_required';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 405) return 'method_not_allowed';
  if (status === 409) return 'conflict';
  if (status === 413) return 'payload_too_large';
  if (status === 422) return 'validation_error';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server_error';
  return 'error';
}

/** Drop trailing dots and whitespace. A scan from the end stays linear, unlike `/[.\s]+$/` on long text. @param {string} s */
function trimTrailingDots(s) {
  let end = s.length;
  while (end > 0 && /[.\s]/.test(s[end - 1])) end--;
  return s.slice(0, end);
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
// The three HTTP-date formats (RFC 9110): IMF-fixdate, obsolete RFC 850, and asctime (always GMT).
const IMF_DATE_RE = /^[A-Za-z]{3}, (\d{2}) ([A-Za-z]{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE_RE = /^[A-Za-z]+, (\d{2})-([A-Za-z]{3})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE_RE = /^[A-Za-z]{3} ([A-Za-z]{3}) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

/**
 * Epoch milliseconds of an HTTP-date in any of its three formats, or `NaN`.
 * An RFC 850 date more than 50 years ahead of now (full timestamp) means the previous century.
 * @param {string} v
 */
function parseHttpDate(v) {
  let m;
  let day, mon, year, h, mi, sec;
  let century = false;
  if ((m = IMF_DATE_RE.exec(v))) [, day, mon, year, h, mi, sec] = m;
  else if ((m = RFC850_DATE_RE.exec(v))) {
    [, day, mon, year, h, mi, sec] = m;
    year = 2000 + Number(year);
    century = true;
  } else if ((m = ASCTIME_DATE_RE.exec(v))) [, mon, day, h, mi, sec, year] = m;
  else return NaN;
  const month = MONTHS.indexOf(String(mon).toLowerCase());
  if (month < 0) return NaN;
  let t = Date.UTC(Number(year), month, Number(day), Number(h), Number(mi), Number(sec));
  if (century) {
    const limit = new Date();
    limit.setUTCFullYear(limit.getUTCFullYear() + 50);
    if (t > limit.getTime()) t = Date.UTC(Number(year) - 100, month, Number(day), Number(h), Number(mi), Number(sec));
  }
  const d = new Date(t);
  // Reject overflow such as 31 Feb or 25:00, which Date.UTC would roll over.
  return d.getUTCDate() === Number(day) && d.getUTCHours() === Number(h) && d.getUTCMinutes() === Number(mi) && d.getUTCSeconds() === Number(sec) ? t : NaN;
}

/**
 * Whole seconds to wait, from a `Retry-After` header: a count of seconds or an HTTP-date (any of the three formats).
 * Anything else (empty, negative, fractional, free text) is `undefined`.
 * @param {Record<string,string>|undefined} headers
 */
function parseRetryAfter(headers) {
  if (!headers || typeof headers !== 'object') return undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === 'retry-after');
  const raw = key === undefined ? undefined : headers[key];
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim();
  if (/^\d+$/.test(v)) return Number.isSafeInteger(Number(v)) ? Number(v) : undefined;
  const when = parseHttpDate(v);
  return Number.isNaN(when) ? undefined : Math.max(0, Math.ceil((when - Date.now()) / 1000));
}

/**
 * Build a KalturaError from an HTTP response that failed. Every client that
 * turns a failed response into an error (`Http`, the management converse
 * stream, the chat session) calls this, so the error shape is defined here once.
 * A `Retry-After` response header becomes `err.retryAfter` in seconds.
 * @param {{status:number, path:string, body:unknown, requestId?:string, headers?:Record<string,string>}} ctx
 */
export function errorFromResponse({ status, path, body, requestId, headers }) {
  const upstreamMsg = extractMessage(body);
  // A failed response can carry the server's code in the body, next to a message that does not repeat it.
  const bodyCode = body && typeof body === 'object' && typeof /** @type {any} */ (body).code === 'string' ? /** @type {any} */ (body).code : '';
  let code = codeForStatus(status);
  for (const [re, c] of CODE_BY_PATTERN) if (re.test(`${bodyCode} ${upstreamMsg || ''}`)) { code = c; break; }
  const base = upstreamMsg || `HTTP ${status} from ${path}`;
  const hint = HINT_BY_CODE[code];
  const retryAfter = parseRetryAfter(headers);
  let detail = hint ? `${trimTrailingDots(base)}. ${hint}` : base;
  if (retryAfter !== undefined) detail = `${trimTrailingDots(detail)}. Retry after ${retryAfter} ${retryAfter === 1 ? 'second' : 'seconds'}.`;
  return new KalturaError({
    type: BASE + code,
    title: code.replace(/_/g, ' '),
    status,
    detail,
    instance: path,
    code,
    retryable: NOT_RETRYABLE.has(code) ? false : undefined,
    retryAfter,
    requestId,
    headers,
    body,
  });
}

/** Node error codes, on `err.cause.code` of a failed `fetch`, that mean the server's certificate chain was not accepted. */
const TLS_UNTRUSTED_CODES = new Set(['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_UNTRUSTED']);

/**
 * A `tls_untrusted` error when a failed `fetch` was refused over the server's certificate chain, else `null`.
 * The usual cause is a firewall or proxy that inspects TLS traffic and signs with its own certificate authority.
 * The same call gets the same answer, so it is not retryable.
 * @param {unknown} err The error `fetch` threw. @param {string} path
 * @returns {KalturaError|null}
 */
export function tlsUntrustedError(err, path) {
  const e = /** @type {any} */ (err);
  const reason = e?.cause?.code ?? e?.code;
  if (typeof reason !== 'string' || !TLS_UNTRUSTED_CODES.has(reason)) return null;
  return new KalturaError({
    type: BASE + 'tls_untrusted', title: 'tls untrusted', status: 0, instance: path, code: 'tls_untrusted', retryable: false, cause: err,
    detail: `The server's TLS certificate was not accepted (${reason}). This happens when a firewall or proxy that inspects traffic signs with its own certificate authority, which this machine does not trust. Ask the network owner to exempt the Kaltura hosts from TLS inspection (see docs/NETWORK-REQUIREMENTS.md), or trust the proxy's authority with NODE_EXTRA_CA_CERTS. Do not turn certificate checks off.`,
  });
}

/** Keys an error-only envelope may carry. A body with any other key is a real payload. */
const ERROR_ENVELOPE_KEYS = new Set(['error', 'message', 'detail', 'code', 'status', 'statusCode', 'success', 'ok', 'requestId', 'request_id']);

/** @param {unknown} v */
function errorText(v) {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object') {
    const o = /** @type {Record<string, unknown>} */ (v);
    if (typeof o.message === 'string') return o.message;
    if (typeof o.detail === 'string') return o.detail;
  }
  return undefined;
}

/**
 * Some endpoints return HTTP 200 with an error in the body instead of a
 * failing status. Detect that and raise it as a real error. Recognized shapes:
 * a `KalturaAPIException`, `{code, message, args}`, `{message, error:true}`,
 * and an error-ONLY envelope: `{error: string|{message}}`, `{success:false}`
 * or `{status|statusCode: >=400}` whose keys are all envelope keys
 * (error/message/detail/code/status/statusCode/success/ok/requestId). A body
 * that also carries any other key is treated as a real payload.
 * @param {unknown} body
 * @param {string} path
 * @returns {KalturaError|null}
 */
export function errorFromOkBody(body, path) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = /** @type {Record<string, unknown>} */ (body);
  const code = typeof b.code === 'string' ? b.code : undefined;
  const message = typeof b.message === 'string' ? b.message : undefined;
  // A KalturaAPIException shape: {code, message, objectType:"KalturaAPIException"} or {message} with no success payload.
  const looksLikeException =
    b.objectType === 'KalturaAPIException' ||
    (code && message && b.args !== undefined) ||
    (message && b.error === true);
  let detail = message;
  let wireStatus;
  if (!looksLikeException) {
    const keys = Object.keys(b);
    const envelopeOnly = keys.length > 0 && keys.every((k) => ERROR_ENVELOPE_KEYS.has(k));
    const numStatus = [b.status, b.statusCode].find((v) => typeof v === 'number' && v >= 400);
    const failed = (b.error && b.error !== true) || b.success === false || b.ok === false || numStatus !== undefined;
    if (!envelopeOnly || !failed) return null;
    detail = errorText(b.error) || message || errorText(b.detail) || (code ? String(code) : undefined);
    wireStatus = numStatus;
  }
  let sdkCode = 'api_exception';
  for (const [re, c] of CODE_BY_PATTERN) if (re.test(`${code || ''} ${detail || ''}`)) { sdkCode = c; break; }
  const hint = HINT_BY_CODE[sdkCode];
  const text = detail || `HTTP 200 from ${path} carried an error body`;
  return new KalturaError({
    type: BASE + sdkCode,
    title: code || 'api exception',
    status: 200,
    detail: hint ? `${trimTrailingDots(text)}. ${hint}` : text,
    instance: path,
    code: sdkCode,
    retryable: NOT_RETRYABLE.has(sdkCode) ? false : undefined,
    body: wireStatus === undefined ? body : { ...b, wireStatus },
  });
}

/**
 * Turn the `type:"error"` segments of a converse stream into one
 * {@link KalturaError}. The server reports some refusals IN-BAND: the HTTP
 * status is 200 and the refusal arrives as an `error` segment. Returns `null`
 * when the stream has none. `partial` rides in `body` so a caller can see what
 * the turn produced before it failed.
 * @param {Array<{type?:string, content?:unknown, threadId?:string, messageId?:string, [k:string]:unknown}>} segments
 * @param {{path?:string, requestId?:string, threadId?:string, partial?:object}} [ctx]
 * @returns {KalturaError|null}
 */
export function errorFromErrorSegments(segments, ctx = {}) {
  const errs = segments.filter((s) => s && s.type === 'error');
  if (!errs.length) return null;
  const joined = errs.map((s) => (typeof s.content === 'string' && s.content ? s.content : JSON.stringify(s))).join('; ');
  const text = redactString(joined).slice(0, 500);
  const denied = /No permission for thread/i.test(text);
  const code = denied ? 'thread_access_denied' : 'stream_error';
  const hint = denied
    ? `${ctx.threadId ? `Thread ${ctx.threadId} ` : 'The thread '}belongs to a different user. Start the session without this threadId, or mint the token with the userId that created the thread.`
    : '';
  return new KalturaError({
    type: BASE + code,
    title: code.replace(/_/g, ' '),
    status: 200,
    detail: `The server refused the turn: ${trimTrailingDots(text)}.${hint ? ` ${hint}` : ''}`,
    instance: ctx.path,
    code,
    requestId: ctx.requestId,
    body: { errors: errs, ...(ctx.threadId ? { threadId: ctx.threadId } : {}), ...(ctx.partial ? { partial: ctx.partial } : {}) },
  });
}

/** @param {unknown} body */
function extractMessage(body) {
  if (typeof body === 'string') return redactString(body).slice(0, 500);
  if (body && typeof body === 'object') {
    const b = /** @type {Record<string, unknown>} */ (body);
    if (typeof b.message === 'string') return b.message;
    if (Array.isArray(b.message)) {
      const msgs = b.message.filter((m) => typeof m === 'string' && m);
      if (msgs.length) return redactString(msgs.join('; ')).slice(0, 500);
    }
    if (typeof b.detail === 'string') return b.detail;
    // 422 validation errors return detail as an array of {loc, msg, type}; join the msgs
    // so the actionable text (e.g. "Input should be 'markdown','flashcards'…") surfaces.
    if (Array.isArray(b.detail)) {
      const msgs = b.detail.map((d) => (d && typeof d === 'object' && d.msg) ? String(d.msg) : (typeof d === 'string' ? d : '')).filter(Boolean);
      if (msgs.length) return redactString(msgs.join('; ')).slice(0, 500);
    }
    // An object detail such as {error, limit, window} (a rate limit answer): show the text and the limit.
    const d = b.detail;
    if (d && typeof d === 'object' && !Array.isArray(d)) {
      const o = /** @type {Record<string, unknown>} */ (d);
      const text = [o.error, o.message].find((v) => typeof v === 'string' && v);
      if (typeof text === 'string') {
        const limit = typeof o.limit === 'number' && Number.isFinite(o.limit) ? `limit ${o.limit}` : '';
        const win = typeof o.window === 'string' && o.window ? o.window : '';
        const scope = limit && win ? `${limit} per ${win}` : limit || (win && `window ${win}`);
        return redactString(scope ? `${text} (${scope})` : text).slice(0, 500);
      }
    }
    if (typeof b.error === 'string') return b.error;
  }
  return undefined;
}
