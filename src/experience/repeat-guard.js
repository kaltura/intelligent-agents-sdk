/**
 * Repeat guard: stops a tool call that runs again and again with no user in the loop.
 *
 * An identical call may run once per request, and text the app sends is a request. So an app that answers a call with
 * text (a tool handler that calls `speak()` or `sendText()`) can get the same call back, which runs the handler again,
 * with no end. This class counts how often each call has run since the user last did something. The session stops a
 * call whose count passes its `toolRepeatLimit`.
 *
 * The count starts over when the user does something: speaks, taps, clicks, or sends text from a key press or a click.
 * It also starts over when the app sends text after a pause, because a loop answers at once.
 *
 * It only counts. It holds no timers and never sends anything.
 */

/** Text the app sends this long after the last reply went quiet is not part of a loop. */
export const REPEAT_PAUSE_MS = 30000;

/** The reply to text starts within a second. A request that starts later than this after app text does not answer it. */
export const APP_REPLY_MS = 10000;

/** How many calls are remembered. A loop repeats one call, or takes turns between a few. */
const MAX_CALLS = 32;

/**
 * Whether the user pressed a key or clicked in the last few seconds, as the browser reports it. `false` where the
 * browser cannot say, so text sent there counts as the app's own.
 */
export const inUserGesture = () => globalThis.navigator?.userActivation?.isActive === true;

/** One per session. */
export class RepeatGuard {
  /** @param {{now?: () => number}} [o] `now`: millisecond clock, default `Date.now`. */
  constructor(o = {}) {
    this._now = o.now ?? (() => Date.now());
    /** Runs per call, oldest first. @type {Map<string, number>} */ this._runs = new Map();
    /** When the app sent text that no reply has answered yet. @type {number|null} */ this._appSentAt = null;
  }

  /** The user did something (a tap, a click), or the conversation ended. */
  startOver() {
    this._runs.clear();
    this._appSentAt = null;
  }

  /**
   * Text was sent.
   * @param {boolean} byUser It came from a key press or a click (see {@link inUserGesture}).
   * @param {number} quietMs How long the conversation has been quiet.
   */
  textSent(byUser, quietMs) {
    if (byUser || quietMs >= REPEAT_PAUSE_MS) this._runs.clear();
    this._appSentAt = byUser ? null : this._now();
  }

  /**
   * A reply to the user or the app starts, on a session with a microphone. The first reply after app text answers
   * that text. A new request that answers no app text is the user speaking.
   * @param {boolean} newRequest It begins a new request, not a continuation of the one before.
   */
  replyStarted(newRequest) {
    const answersApp = this._appSentAt !== null && this._now() - this._appSentAt < APP_REPLY_MS;
    if (newRequest && !answersApp) this._runs.clear();
    this._appSentAt = null;
  }

  /**
   * A call is about to run.
   * @param {string} key The call: its name and arguments.
   * @returns {number} How many times it has come since the count last started over, this time included.
   */
  run(key) {
    const count = (this._runs.get(key) ?? 0) + 1;
    this._runs.delete(key);   // so it is stored again as the newest
    this._runs.set(key, count);
    if (this._runs.size > MAX_CALLS) this._runs.delete(this._runs.keys().next().value);
    return count;
  }
}
