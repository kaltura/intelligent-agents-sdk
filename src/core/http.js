/**
 * HTTP transport — the single chokepoint for every REST call on both backends.
 *
 * - `fetch` is INJECTABLE (constructor option) so the SDK has zero runtime deps
 *   and is fully unit-testable with a fake. Defaults to `globalThis.fetch`
 *   (native in Node ≥18 and all browsers).
 * - Every failed response becomes an {@link KalturaError} (RFC 9457).
 * - HTTP-200-with-exception bodies (a KalturaAPIException or an error-only envelope in a 200
 *   response) are caught too, and a 2xx body that opens like JSON (`{` or `[`) but does not parse throws
 *   `invalid_response` instead of returning the raw string.
 * - A `requestId` is attached to every call (echoed from the server when it
 *   sends one, else a client-generated correlation id) and rides on errors.
 * - The diagnostic response headers (`x-kaltura-session`, `x-session-id`, ...)
 *   ride on errors as `headers` and reach the `onResponse` hook for every
 *   response, success or failure.
 * - Diagnostic logging routes through {@link redact}; a token can't leak.
 * - Retries use truncated exponential backoff + jitter. GET/HEAD retry on a
 *   network error or a 429/502/503/504 response. A POST sent with
 *   `safeToResend` (a read, or a token mint) also retries on any network error.
 *   Any other write may already have run, so it retries only when the connection
 *   never opened (refused, DNS failure, connect timeout). It is not retried
 *   after a timeout, a dropped connection, or any received status, with or
 *   without an idempotency key.
 * - Response bodies are size-capped at `maxResponseBytes` (default 10 MiB),
 *   enforced incrementally while streaming the body (not after buffering it
 *   in full) so a chunked response without an honest Content-Length can't
 *   exhaust memory before the guard fires. A response exceeding the cap
 *   throws `response_too_large`.
 */
import { errorFromResponse, errorFromOkBody, tlsUntrustedError } from './errors.js';
import { redact } from './redact.js';
import { uuidv4 } from './ids.js';
import { pickResponseHeaders, makeResponseNotifier } from './response-headers.js';
import { KalturaError } from './errors.js';

/**
 * @typedef {object} HttpOptions
 * @property {typeof fetch} [fetch]      Injected fetch (default globalThis.fetch).
 * @property {(level:string,msg:string,data?:unknown)=>void} [logger] Redacted diagnostic sink.
 * @property {(type:string,outcome:string,fields?:object)=>void} [audit] Structured security-event emitter (auth.fail on 401/403).
 * @property {(info:import('./response-headers.js').ResponseInfo)=>void} [onResponse] Called for every received response, success or failure, once per attempt, with the filtered diagnostic headers.
 * @property {number} [timeoutMs]        Per-request timeout in ms (default 30 000).
 * @property {number} [maxRetries]       Max retry attempts on transient failures (default 3).
 * @property {number} [baseDelayMs]      Base backoff delay in ms (default 200).
 * @property {number} [maxDelayMs]       Max backoff delay cap in ms (default 10 000).
 * @property {(ms:number)=>Promise<void>} [delayFn] Inject a custom sleep (default setTimeout). Used in tests to run retries at zero cost.
 * @property {number} [maxResponseBytes] Max response body size in bytes (default 10 MiB).
 */

/** HTTP status codes that are safe to retry (transient server/infra errors). */
const RETRIABLE_STATUSES = new Set([429, 502, 503, 504]);

/** Status 0 = network-layer error (no response received). */
const NETWORK_ERROR_STATUS = 0;

/** Connect-phase error codes: the request never reached the server, so a write is safe to resend. */
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

/**
 * HTTP transport with injectable fetch, retry/backoff, and response size budgeting.
 */
export class Http {
  /** @param {HttpOptions} [opts] */
  constructor(opts = {}) {
    const f = opts.fetch || globalThis.fetch;
    if (typeof f !== 'function') {
      throw new Error('No fetch available — pass { fetch } (Node <18 has no global fetch).');
    }
    // Bind to globalThis so the native browser `fetch` keeps its required receiver
    // (calling `this._fetch(...)` on an unbound native fetch throws "Illegal invocation").
    // A user-injected fetch is bound too — harmless for ordinary functions.
    /** @type {typeof fetch} */ this._fetch = f.bind(globalThis);
    this._log = opts.logger || (() => {});
    this._audit = typeof opts.audit === 'function' ? opts.audit : () => {};
    this._notify = makeResponseNotifier(opts.onResponse, this._log);
    this._timeoutMs = opts.timeoutMs ?? 30000;
    this._maxRetries = opts.maxRetries ?? 3;
    this._baseDelayMs = opts.baseDelayMs ?? 200;
    this._maxDelayMs = opts.maxDelayMs ?? 10000;
    this._delayFn = opts.delayFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this._maxResponseBytes = opts.maxResponseBytes ?? 10 * 1024 * 1024; // 10 MiB
  }

  /**
   * Report a received response to the `onResponse` hook and the debug log.
   * `request()` calls it for every attempt. Call it yourself for a response
   * that bypasses `request()` (a raw stream). A throwing hook is swallowed.
   * @param {import('./response-headers.js').ResponseInfo} info
   */
  notifyResponse(info) {
    this._log('debug', `⋯ ${info.status} ${info.path} headers`, info.headers);
    this._notify(info);
  }

  /**
   * POST JSON (the shape of nearly every Agentic/Genie call) and parse the body.
   * @param {object} req
   * @param {string} req.url            Absolute URL.
   * @param {string} req.ks             KS token for the Authorization header.
   * @param {unknown} [req.body]        JSON body (omitted if undefined).
   * @param {string} [req.idempotencyKey] Sent as the Idempotency-Key header. It does not make the request retriable.
   * @param {boolean} [req.safeToResend] See {@link Http#request}.
   * @returns {Promise<{data:any, requestId:string}>}
   */
  async postJson(req) {
    return this.request({ method: 'POST', ...req, json: true });
  }

  /**
   * Generic request with full control. Returns parsed JSON (or text) + requestId.
   * Retries with exponential backoff: GET/HEAD retry on a network error or a
   * 429/502/503/504 response. `safeToResend` requests retry on any network error.
   * Other requests retry only when the connection never opened.
   * @param {object} req
   * @param {string} req.method
   * @param {string} req.url
   * @param {string} [req.ks]
   * @param {unknown} [req.body]
   * @param {boolean} [req.json]        Serialize body as JSON + set content-type.
   * @param {Record<string,string>} [req.headers]
   * @param {string} [req.idempotencyKey] Sent as the Idempotency-Key header. It does not make the request retriable.
   * @param {AbortSignal} [req.signal]
   * @param {boolean} [req.safeToResend] The call changes nothing on the server (a read, or a token mint), so it is resent after a timeout or a dropped connection, like a GET.
   * @returns {Promise<{data:any, requestId:string, status:number, headers:Headers}>}
   */
  async request(req) {
    const { method, url, ks, body, json, headers = {}, idempotencyKey, signal, safeToResend } = req;
    const path = pathOf(url);
    const isGet = method === 'GET' || method === 'HEAD';
    const resendable = isGet || safeToResend === true;

    const h = { ...headers };
    if (ks) h['Authorization'] = `KS ${ks}`;
    let payload;
    if (body !== undefined) {
      if (json) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
      else payload = /** @type {any} */ (body);
    }
    if (idempotencyKey) h['Idempotency-Key'] = idempotencyKey;

    let lastErr;
    for (let attempt = 0; attempt <= this._maxRetries; attempt++) {
      // Honour caller abort before starting each attempt
      if (signal && signal.aborted) throw errorFromResponse({ status: 0, path, body: 'aborted by caller', requestId: '' });

      if (attempt > 0) {
        const delay = Math.min(this._maxDelayMs, this._baseDelayMs * Math.pow(2, attempt - 1));
        const jittered = delay * (0.5 + Math.random() * 0.5);
        await this._delayFn(jittered);
        // Recheck abort after the sleep
        if (signal && signal.aborted) throw errorFromResponse({ status: 0, path, body: 'aborted by caller', requestId: '' });
        this._log('debug', `↺ retry ${attempt}/${this._maxRetries} ${method} ${path}`);
      }

      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), this._timeoutMs);
      const sig = mergeSignals(signal, ctrl.signal);

      this._log('debug', `→ ${method} ${path}`, attempt > 0 ? `(attempt ${attempt + 1})` : redact(body));
      let res, text;
      try {
        res = await this._fetch(url, { method, headers: h, body: payload, signal: sig });
        const received = pickResponseHeaders(res.headers);
        // Enforce response size budget before reading the body (P-1)
        const cl = res.headers.get('content-length');
        if (cl && parseInt(cl, 10) > this._maxResponseBytes) {
          clearTimeout(t);
          throw new KalturaError({
            type: 'https://docs.kaltura.com/agentic/errors/response_too_large',
            title: 'response too large',
            status: res.status,
            detail: `Response Content-Length ${cl} bytes exceeds limit of ${this._maxResponseBytes} bytes`,
            instance: path,
            code: 'response_too_large',
            headers: received,
          });
        }
        // Read the body incrementally so a chunked response without an honest
        // Content-Length is never fully buffered before the size guard fires (P-1).
        text = await readBodyWithLimit(res, this._maxResponseBytes, path, ctrl, received);
      } catch (err) {
        clearTimeout(t);
        // response_too_large is not retriable — re-throw immediately
        if (err instanceof KalturaError && err.code === 'response_too_large') {
          const reqId = res.headers.get('x-request-id') || res.headers.get('x-kaltura-request-id') || uuidv4();
          this.notifyResponse({ method, path, status: res.status, ok: false, attempt: attempt + 1, requestId: reqId, headers: err.headers || {} });
          throw err;
        }
        const untrusted = tlsUntrustedError(err, path);
        if (untrusted) throw untrusted;
        const aborted = ctrl.signal.aborted;
        const kErr = errorFromResponse({
          status: NETWORK_ERROR_STATUS, path,
          body: aborted ? `request timed out after ${this._timeoutMs}ms` : String(err && err.message || err),
          requestId: '',
        });
        // GET/HEAD and safeToResend retry on any network error. A write retries only if it never
        // reached the server: after a timeout or a dropped connection it may already have run.
        const notSent = res === undefined && !aborted && NOT_SENT_CODES.has(err?.cause?.code ?? err?.code);
        if ((resendable || notSent) && attempt < this._maxRetries) { lastErr = kErr; continue; }
        throw kErr;
      }
      clearTimeout(t);

      const requestId = res.headers.get('x-request-id') || res.headers.get('x-kaltura-request-id') || uuidv4();
      const respHeaders = pickResponseHeaders(res.headers);
      const data = parseBody(text, res.headers.get('content-type') || '');
      this._log('debug', `← ${res.status} ${path}`, redact(data));
      this.notifyResponse({ method, path, status: res.status, ok: res.ok, attempt: attempt + 1, requestId, headers: respHeaders });

      // Auth failures are security-relevant (OWASP "always log"; NIST AU-2).
      if (res.status === 401 || res.status === 403) this._audit('auth.fail', 'fail', { action: `${method} ${path}`, reason: `HTTP ${res.status}`, requestId });

      if (!res.ok) {
        const kErr = errorFromResponse({ status: res.status, path, body: data, requestId, headers: respHeaders });
        // Only GET/HEAD retry a received transient status: a write may already have run.
        // A write retries only when the connection never opened, see the catch block.
        if (RETRIABLE_STATUSES.has(res.status) && isGet && attempt < this._maxRetries) {
          lastErr = kErr; continue;
        }
        throw kErr;
      }

      // A 2xx body that opens like a JSON object or array but does not parse is a truncated or
      // corrupt reply. Handing the raw string back would surface later as a confusing `undefined`
      // field. Other strings pass: a bare value such as the session-start token is legitimate.
      if (typeof data === 'string' && /^[[{]/.test(data.trim())) {
        throw new KalturaError({
          type: 'https://docs.kaltura.com/agentic/errors/invalid_response',
          title: 'invalid response',
          status: res.status,
          detail: `HTTP ${res.status} from ${path} returned a body that is not valid JSON: ${data.slice(0, 200)}`,
          instance: path, code: 'invalid_response', requestId, headers: Object.keys(respHeaders).length ? respHeaders : undefined,
          body: data.slice(0, 2000),
        });
      }
      const okErr = errorFromOkBody(data, path);
      if (okErr) { okErr.requestId = requestId; okErr.headers = Object.keys(respHeaders).length ? respHeaders : undefined; throw okErr; }
      return { data, requestId, status: res.status, headers: res.headers };
    }
    // Should only reach here if all retries exhausted
    throw lastErr;
  }
}

/**
 * Read a Response body up to `maxBytes`, aborting the moment the running byte
 * count exceeds the limit instead of buffering the whole thing first (P-1).
 * Falls back to `res.text()` when no streaming body is available (e.g. a
 * test fake, or a runtime without a spec-compliant `ReadableStream` body) —
 * with a post-hoc length check.
 * @param {Response} res @param {number} maxBytes @param {string} path @param {AbortController} ctrl @param {Record<string,string>} headers
 * @returns {Promise<string>}
 */
async function readBodyWithLimit(res, maxBytes, path, ctrl, headers) {
  const body = res.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await res.text();
    if (text.length > maxBytes) {
      throw new KalturaError({
        type: 'https://docs.kaltura.com/agentic/errors/response_too_large',
        title: 'response too large',
        status: res.status,
        detail: `Response body ${text.length} bytes exceeds limit of ${maxBytes} bytes`,
        instance: path,
        code: 'response_too_large',
        headers,
      });
    }
    return text;
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      // Stop pulling further chunks and tear down the underlying request —
      // the guard must fire before the rest of the body is ever read.
      try { await reader.cancel(); } catch { /* already closed/errored */ }
      try { ctrl.abort(); } catch { /* no-op if already aborted */ }
      throw new KalturaError({
        type: 'https://docs.kaltura.com/agentic/errors/response_too_large',
        title: 'response too large',
        status: res.status,
        detail: `Response body exceeds limit of ${maxBytes} bytes (aborted after ${total} bytes)`,
        instance: path,
        code: 'response_too_large',
        headers,
      });
    }
    out += decoder.decode(value, { stream: true });
  }
  out += decoder.decode();
  return out;
}

/** @param {string} text @param {string} contentType */
function parseBody(text, contentType) {
  if (!text) return null;
  if (contentType.includes('application/json') || /^[[{]/.test(text.trim())) {
    try { return JSON.parse(text); } catch { /* fall through */ }
  }
  // KS endpoints return a bare quoted string; CSV reports return raw text.
  const trimmed = text.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) { try { return JSON.parse(trimmed); } catch { /* */ } }
  return text;
}

/** @param {string} url */
function pathOf(url) { try { return new URL(url).pathname; } catch { return url; } }

/** @param {AbortSignal|undefined} a @param {AbortSignal} b */
function mergeSignals(a, b) {
  if (!a) return b;
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') return AbortSignal.any([a, b]);
  if (a.aborted) return a;
  const ac = new AbortController();
  const fire = () => ac.abort(a.reason ?? b.reason);
  a.addEventListener('abort', fire, { once: true });
  b.addEventListener('abort', fire, { once: true });
  return ac.signal;
}
