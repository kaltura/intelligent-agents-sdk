/**
 * Repeat guard: stops a tool call that runs again and again with no user in the loop.
 *
 * An identical call may run once per request, and text the app sends is a request. So an app that answers a call with
 * text (a tool handler that calls `speak()` or `sendText()`) can get the same call back, which runs the handler again,
 * with no end. This class counts how often each call has run since the user last did something. The session stops a
 * call whose count passes its `toolRepeatLimit`.
 *
 * The count starts over when the user does something: speaks, taps, clicks, or sends text from a key press or a click.
 * An app marks user input the browser cannot see with `fromUser`.
 * It also starts over when the app sends text after a pause, because a loop answers at once.
 *
 * It keeps counts and the texts the app sent. It holds no timers and never sends anything.
 */

import { isServerLine, plainWords, userWords } from './speech-id.js';

/**
 * A loop answers at once. So text the app sends this long after the last reply went quiet is not part of one, and a
 * reply that starts this long after the app sent text does not answer it.
 */
export const REPEAT_PAUSE_MS = 30000;

/** How many calls, and how many app texts, are remembered. A loop repeats one call, or takes turns between a few. */
const MAX_KEPT = 32;

/**
 * Whether the user pressed a key or clicked in the last few seconds, as the browser reports it. `false` where the
 * browser cannot say, so text sent there counts as the app's own.
 */
export const inUserGesture = () => globalThis.navigator?.userActivation?.isActive === true;

/** One per session. */
export class RepeatGuard {
  /** @param {() => number} [now] Millisecond clock, default `Date.now`. */
  constructor(now = () => Date.now()) {
    this._now = now;
    /** Runs per call, oldest first. @type {Map<string, number>} */ this._runs = new Map();
    /** Texts the app sent and the reply to them has not started, oldest first, as plain words. @type {{words: string, at: number}[]} */ this._appTexts = [];
    /** The id of the last reply that started. @type {unknown} */ this._replyId = null;
  }

  /** The user did something, or the conversation ended. */
  startOver() {
    this._runs.clear();
    this._appTexts = [];
  }

  /**
   * Text was sent.
   * @param {boolean} byUser It is the user's input: sent from a key press or a click (see {@link inUserGesture}), or marked `fromUser`.
   * @param {number} quietMs How long the conversation has been quiet.
   * @param {string} [text] The text, on a session with a microphone. {@link replyStarted} uses it to tell the reply
   *   to this text from a reply to the user's voice.
   */
  textSent(byUser, quietMs, text) {
    if (byUser) { this.startOver(); return; }
    if (quietMs >= REPEAT_PAUSE_MS) this._runs.clear();
    if (text === undefined) return;
    this._appTexts.push({ words: plainWords(text), at: this._now() });
    if (this._appTexts.length > MAX_KEPT) this._appTexts.shift();
  }

  /**
   * A reply starts, on a session with a microphone. The id of a reply carries the words it answers, and they end with
   * the newest input. So a reply whose words end with a text the app sent in the last {@link REPEAT_PAUSE_MS} answers
   * the app. Any other reply answers the user's voice, whether the user started a new request or spoke over the reply
   * before. Text with no letters or digits matches any reply.
   * @param {unknown} speechId The id of the reply.
   */
  replyStarted(speechId) {
    if ((speechId && speechId === this._replyId) || isServerLine(speechId)) return;   // the frame came twice, or the line answers nobody
    this._replyId = speechId;
    const said = plainWords(userWords(speechId));
    const since = this._now() - REPEAT_PAUSE_MS;
    const answered = this._appTexts.findIndex((sent) => sent.at > since && said.endsWith(sent.words));
    if (answered >= 0) this._appTexts.splice(0, answered + 1);   // and every text the app sent before it
    else this.startOver();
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
    if (this._runs.size > MAX_KEPT) this._runs.delete(this._runs.keys().next().value);
    return count;
  }
}
