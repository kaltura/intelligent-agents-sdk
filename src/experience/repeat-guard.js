/**
 * Repeat guard: stops a loop in which the same tool call is run again for request after request with no user in it.
 *
 * `TurnBoundary` lets an identical call run again for every new request, and text the SDK sends is a new request. So a
 * tool handler that calls `speak()` after its reply ended could be answered with the same call, which runs the handler
 * again, with no end. This class counts, per call, how often it ran across requests that followed text the SDK sent.
 *
 * Any other request (voice, a tap, a click) starts the count over, and so does a send made after a pause. It does not
 * rely on the server reporting that the user spoke: after a silent reply the server sends no such frame.
 */

/** A send this long after the last reply went quiet starts the count over: a loop answers at once. */
export const REPEAT_PAUSE_MS = 30000;

/** One per session. */
export class RepeatGuard {
  constructor() {
    /** @type {Map<string, number>} */ this._runs = new Map();
    this._sent = false;
  }

  /** The SDK sent text. @param {number} quietForMs How long the previous reply has been quiet. */
  sent(quietForMs) {
    this._sent = true;
    if (quietForMs >= REPEAT_PAUSE_MS) this._runs.clear();
  }

  /** The user tapped or clicked. This holds even when text was sent a moment before, so no reply has to start first. */
  userActed() {
    this._runs.clear();
    this._sent = false;
  }

  /** A new request starts. With no text sent for it, it is the user's own. */
  newRequest() {
    if (!this._sent) this._runs.clear();
    this._sent = false;
  }

  /** Count one run of a call and return how often it has run. @param {string} key */
  count(key) {
    const n = (this._runs.get(key) ?? 0) + 1;
    this._runs.set(key, n);
    return n;
  }
}
