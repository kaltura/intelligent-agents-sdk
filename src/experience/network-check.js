/**
 * Network check: tells a filtered network from an offline one, so an app can show the right message.
 *
 * A browser hides why a request failed. `fetch` rejects with one generic error whether the device is offline, a firewall
 * re-signed the TLS certificate, a web filter blocked the host, or DNS failed. This check probes the Kaltura service
 * hosts the session needs and one control host, then compares. It only observes. Each HTTPS probe is a `no-cors` GET of
 * the host's root that reads no body and sends no credentials, custom headers, tokens, cookies or referrer. The WebSocket
 * probe sends the browser's standard handshake, which carries `Origin` and any cookies the browser holds for that host.
 *
 * | `cause`             | Meaning                                                                                       |
 * |---------------------|-----------------------------------------------------------------------------------------------|
 * | `reachable`         | Every service host answered. The check found no block at the DNS, TCP or TLS level.           |
 * | `websocket_blocked` | The hosts answer over HTTPS, but a WebSocket to the first service host does not open.         |
 * | `filtered`          | The control host answered and a service host did not: a firewall, web filter or DNS block.    |
 * | `unreachable`       | The control host failed too, or there was none: no internet, or all of Kaltura is blocked.    |
 * | `offline`           | The browser reports no network (`navigator.onLine === false`).                                |
 * | `unknown`           | Nothing could be judged: no `fetch`, no valid URL, or the page's Content Security Policy refused every probe. |
 *
 * A block page that a device serves over a certificate the browser trusts passes the HTTPS probe, so the check reports
 * `reachable` for it. The report holds host names only, never a path, query, token or address.
 */
import { REGIONS } from '../core/endpoints.js';
import { DEFAULT_CM_URL } from './wire.js';

/** How long one probe waits, in ms. A check runs the HTTPS probes together, then the WebSocket probe, so it takes at most twice this. */
export const NETWORK_CHECK_TIMEOUT_MS = 3000;

/** Where to read what to allow. */
export const NETWORK_REQUIREMENTS_URL = 'https://github.com/kaltura/intelligent-agents-sdk/blob/main/docs/NETWORK-REQUIREMENTS.md';

/**
 * @typedef {'reachable'|'websocket_blocked'|'filtered'|'unreachable'|'offline'|'unknown'} NetworkCause
 */

/**
 * @typedef {object} NetworkProbe
 * @property {string} host
 * @property {'service'|'control'|'websocket'} role
 * @property {boolean} ok
 * @property {number} ms
 * @property {'timeout'|'csp'|'network'} [reason]  Set when `ok` is false. `csp`: the page's own policy refused the request, so it says nothing about the network.
 */

/**
 * @typedef {object} NetworkReport
 * @property {NetworkCause} cause
 * @property {NetworkProbe[]} probes
 * @property {string[]} blocked  Service hosts that failed.
 * @property {string} userMessage  Plain words for the person using the app.
 * @property {string} report  Plain text to copy to a network administrator. Host names only.
 */

/** @param {string} url */
function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

/** The `https://host/` or `http://host/` form of a URL, or `null` for anything else. @param {unknown} url */
function originOf(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'https:' || u.protocol === 'http:' ? `${u.origin}/` : null;
  } catch { return null; }
}

/**
 * One probe. A `no-cors` request resolves when a TLS connection was made and a response came back, whatever it holds,
 * and rejects when the host could not be reached or its certificate was not accepted. The timer settles the probe even
 * when the supplied `fetch` ignores its abort signal.
 * @param {typeof fetch} f @param {string} url @param {'service'|'control'} role @param {number} timeoutMs @param {() => number} now
 * @returns {Promise<NetworkProbe>}
 */
async function probe(f, url, role, timeoutMs, now) {
  const host = hostOf(url);
  const t0 = now();
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  /** @type {any} */ let timer;
  let timedOut = false;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => { timedOut = true; ctrl?.abort(); reject(new Error('timeout')); }, timeoutMs); });
  /** @type {any} */ const doc = typeof document !== 'undefined' ? document : null;
  let csp = false;
  const onViolation = (/** @type {any} */ e) => { if (hostOf(String(e?.blockedURI ?? '')) === host) csp = true; };
  doc?.addEventListener?.('securitypolicyviolation', onViolation);
  try {
    const request = Promise.resolve(f(url, { method: 'GET', mode: 'no-cors', cache: 'no-store', credentials: 'omit', redirect: 'manual', referrerPolicy: 'no-referrer', signal: ctrl?.signal }));
    request.catch(() => {});   // a request that loses the race must not become an unhandled rejection
    await Promise.race([request, timeout]);
    return { host, role, ok: true, ms: now() - t0 };
  } catch {
    // The violation event is queued as a task: let it run before reading the flag.
    await new Promise((r) => setTimeout(r, 0));
    return { host, role, ok: false, ms: now() - t0, reason: timedOut ? 'timeout' : csp ? 'csp' : 'network' };
  } finally {
    clearTimeout(timer);
    doc?.removeEventListener?.('securitypolicyviolation', onViolation);
  }
}

/**
 * Does a WebSocket to the host open? Closed again at once, nothing is sent.
 * @param {string} origin `https://host/` or `http://host/`. @param {number} timeoutMs @param {() => number} now
 * @returns {Promise<NetworkProbe|null>} `null` when the runtime has no `WebSocket`.
 */
async function probeWebSocket(origin, timeoutMs, now) {
  const WS = /** @type {any} */ (globalThis).WebSocket;
  if (typeof WS !== 'function') return null;
  const host = hostOf(origin);
  const t0 = now();
  const wsUrl = `${origin.replace(/^http/, 'ws')}socket.io/?EIO=4&transport=websocket`;
  return new Promise((resolve) => {
    let ws;
    const done = (/** @type {boolean} */ ok, /** @type {'timeout'|'network'} */ reason) => {
      clearTimeout(timer);
      try { ws?.close(); } catch { /* already closed */ }
      resolve({ host, role: 'websocket', ok, ms: now() - t0, ...(ok ? {} : { reason }) });
    };
    const timer = setTimeout(() => done(false, 'timeout'), timeoutMs);
    try {
      ws = new WS(wsUrl);
      ws.onopen = () => done(true, 'network');
      ws.onerror = () => done(false, 'network');
      ws.onclose = () => done(false, 'network');
    } catch { done(false, 'network'); }
  });
}

/**
 * Judge probe results. Pure: no I/O.
 * @param {{ probes: NetworkProbe[], online?: boolean }} i
 * @returns {{ cause: NetworkCause, blocked: string[] }}
 */
export function classifyNetwork({ probes, online }) {
  if (online === false) return { cause: 'offline', blocked: [] };
  const usable = probes.filter((p) => p.ok || p.reason !== 'csp');
  const services = usable.filter((p) => p.role === 'service');
  const controls = usable.filter((p) => p.role === 'control');
  const ws = usable.find((p) => p.role === 'websocket');
  if (services.length === 0) return { cause: 'unknown', blocked: [] };
  const blocked = [...new Set(services.filter((p) => !p.ok).map((p) => p.host))];
  if (blocked.length === 0) return ws && !ws.ok ? { cause: 'websocket_blocked', blocked: [ws.host] } : { cause: 'reachable', blocked: [] };
  return { cause: controls.some((p) => p.ok) ? 'filtered' : 'unreachable', blocked };
}

const MESSAGES = Object.freeze({
  reachable: 'The check found no network block. Please try again.',
  websocket_blocked: 'Your network reaches the service but blocks the live connection. Try another network, or ask your IT team to allow WebSocket traffic to the hosts in the report.',
  filtered: 'Your network is blocking the connection to this service. Try another network, or ask your IT team to allow the hosts in the report.',
  unreachable: 'The service cannot be reached from here. Check your internet connection or try another network.',
  offline: 'You are offline. Check your internet connection and try again.',
  unknown: 'The connection could not be checked. Please try again.',
});

/**
 * Plain text for a network administrator.
 * @param {NetworkCause} cause @param {NetworkProbe[]} probes @param {string[]} blocked
 */
function reportText(cause, probes, blocked) {
  const lines = [`Kaltura avatar network check: ${cause}`];
  const ok = [...new Set(probes.filter((p) => p.ok).map((p) => p.host))].filter((h) => !blocked.includes(h));
  if (ok.length) lines.push(`Reachable: ${ok.join(', ')}`);
  if (blocked.length) lines.push(`Not reachable: ${blocked.join(', ')}`);
  if (cause === 'filtered' || cause === 'websocket_blocked') {
    lines.push('Please allow these hosts (HTTPS and WebSocket on port 443), do not re-sign their TLS certificates, and check that the web filter does not hold them as a new or unrated domain.');
    lines.push(`Full list: ${NETWORK_REQUIREMENTS_URL}`);
  }
  return lines.join('\n');
}

/**
 * @param {object} opts
 * @returns {Promise<NetworkReport>}
 */
async function run(opts) {
  const o = /** @type {any} */ (opts);
  const now = o.now ?? (() => Date.now());
  const timeoutMs = Number.isFinite(o.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : NETWORK_CHECK_TIMEOUT_MS;
  const services = (o.urls?.length ? o.urls : [DEFAULT_CM_URL]).map(originOf).filter((u) => u !== null);
  const region = o.region && Object.hasOwn(REGIONS, o.region) ? o.region : 'nvp1';
  const controls = (o.controlUrls ?? [REGIONS[region].ovpUrl]).map(originOf).filter((u) => u !== null);
  const f = o.fetch ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const online = /** @type {any} */ (globalThis).navigator?.onLine;
  /** @type {NetworkProbe[]} */ let probes = [];
  if (f && online !== false) {
    probes = await Promise.all([
      ...services.map((u) => probe(f, /** @type {string} */ (u), 'service', timeoutMs, now)),
      ...controls.map((u) => probe(f, /** @type {string} */ (u), 'control', timeoutMs, now)),
    ]);
  }
  let verdict = classifyNetwork({ probes, online });
  if (verdict.cause === 'reachable' && o.webSocket !== false) {
    const ws = await probeWebSocket(/** @type {string} */ (services[0]), timeoutMs, now);
    if (ws) { probes = [...probes, ws]; verdict = classifyNetwork({ probes, online }); }
  }
  return { cause: verdict.cause, probes, blocked: verdict.blocked, userMessage: MESSAGES[verdict.cause], report: reportText(verdict.cause, probes, verdict.blocked) };
}

/**
 * Find out why a connection to the Kaltura service failed. Never rejects: a check that cannot run returns `unknown`. It
 * takes at most twice `timeoutMs` (the HTTPS probes run together, then one WebSocket probe).
 * Call it after a failed `connect()`, or before one to choose between the live avatar and a fallback.
 * A `KalturaAvatarSession` whose `connect()` fails at the server handshake already does this and sets the result as
 * `error.network`.
 * @param {object} [opts]
 * @param {string[]} [opts.urls]  Service base URLs to probe. Anything that is not an http(s) URL is dropped. Default: the conversation host.
 * @param {string[]} [opts.controlUrls]  Hosts that should be reachable on any working network. Default: the region's Kaltura API host. Pass `[]` for none.
 * @param {import('../core/endpoints.js').KalturaRegion} [opts.region]  Picks the default control host. Default `nvp1`.
 * @param {typeof fetch} [opts.fetch]  Default `globalThis.fetch`. A `fetch` that ignores its abort signal is still cut off at `timeoutMs`.
 * @param {number} [opts.timeoutMs]  Per probe. Default {@link NETWORK_CHECK_TIMEOUT_MS}.
 * @param {boolean} [opts.webSocket]  When the HTTPS probes pass, also try a WebSocket to the first service host. Default `true`.
 * @param {() => number} [opts.now]
 * @returns {Promise<NetworkReport>}
 */
export async function checkNetwork(opts = {}) {
  try {
    return await run(opts);
  } catch {
    return { cause: 'unknown', probes: [], blocked: [], userMessage: MESSAGES.unknown, report: reportText('unknown', [], []) };
  }
}
