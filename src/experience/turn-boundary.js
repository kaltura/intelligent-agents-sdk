/**
 * Turn boundary: decides whether an `agent_start_speech` begins a new REQUEST or continues the one before.
 *
 * Per-turn state (the client-command dedupe, the tool-spiral counters, `Presenter`'s one navigation per turn,
 * `SiteNavigator`'s once-per-turn slot, the GenUI clear) must start over for every new request, and must not start over
 * while one request is still being answered. The server's own `isNewTurn` flag cannot tell these apart: it is `false`
 * for the first reply after an opening and for any request that repeats or extends the one before it (the same
 * command twice, "slide two" then "slide three"), so a command the user repeats was silently dropped. It is also
 * `true` for some later parts of a long spoken request, and `true` is still believed here: a part the server flags new is a
 * new request, even while the user is speaking on.
 *
 * This class keeps what the frames show about the previous reply and answers from that. It only observes. It holds no
 * timers and never sends anything.
 *
 * A reply starts a NEW request when any of these holds:
 *  - the server says `isNewTurn: true`;
 *  - there is no previous reply;
 *  - the previous reply played to its end without being interrupted (`stvFinishedTalking`);
 *  - the previous reply ended with nothing to say (text or tool segments only), or its speech ended without ever
 *    starting: no audio follows, so a command the user then repeats by voice must run again;
 *  - the previous reply ended (`agent_end_turn`) and the user sent something after it (typed text, a tap or a click), which
 *    covers a reply that finished with no audio;
 *  - the user spoke over the previous reply (`agentInterrupted`) and this reply does not answer the same words with new
 *    ones added: the user said something else, or said the same command again;
 *  - this reply answers the words of the previous one with only a repeat of them added, and the SDK sent nothing since
 *    that reply began: the user said the command again before the first answer was spoken;
 *  - nothing has come for the previous reply for the quiet window ({@link TURN_QUIET_MS} by default, 20 s; the session option
 *    `turnQuietMs` changes it).
 *
 * Otherwise it CONTINUES the request: the previous reply was replaced before it finished (a second send a moment later,
 * a spoken request arriving in parts), or it was cut off by the user speaking on, and this reply answers the words so far
 * plus the new ones.
 *
 * One exception keeps the calls already made (`keepCalls`). After a silent reply, a spoken request can come back as the
 * words so far plus new ones. That is a new request, but an identical tool call in it must not run again. When the added
 * words only say again what was just said, the user repeated a command, and it does run.
 */

import { userWords, plainWords } from './speech-id.js';

/**
 * Default quiet window, in ms: how long a reply may stay silent before the next one is a new request. The parts of one
 * continuous spoken request arrive at the speech recognizer's own pace, and the quiet before a part grows with slower speech
 * and some languages. Live captures: 2 to 5.4 s at normal and fast rates, 7.9 s at 85 words per minute, 9.3 to 9.9 s in British
 * and Australian English and Spanish, 12 to 12.5 s in French and German. 20 s keeps the longest of those under 65% of the window.
 * Apps that mostly take short spoken commands can lower it with `turnQuietMs`; apps for long dictation can raise it.
 */
export const TURN_QUIET_MS = 20000;

/**
 * @typedef {object} PreviousReply
 * @property {string|null} id
 * @property {number} startedAt  Its `agent_start_speech`.
 * @property {number} activityAt  Last frame of any kind for this reply.
 * @property {number|null} endedAt  `agent_end_turn`.
 * @property {boolean} talking  Audio started.
 * @property {boolean} interrupted
 * @property {boolean} playedOut  Nothing more of it will play: audio finished uninterrupted, or there is none.
 * @property {boolean} silent  It ended without any audio to play.
 * @property {boolean} replied  A segment arrived.
 * @property {boolean} speaks  It has something to say aloud.
 */

/**
 * How the words of reply `nextId` relate to the words of `prevId`. Punctuation, case and spacing do not count.
 *  - `more`: the same words with something new added;
 *  - `again`: the same words, then only what was just said once more or several times;
 *  - `other`: anything else, the same words alone included.
 * @param {string|null} prevId @param {string|null} nextId
 * @returns {'more'|'again'|'other'}
 */
function wordsAfter(prevId, nextId) {
  const before = plainWords(userWords(prevId));
  const after = plainWords(userWords(nextId));
  if (!before || !after.startsWith(before) || after.length === before.length) return 'other';
  const added = after.slice(before.length);
  for (let times = 1; times <= added.length; times++) {
    if (added.length % times) continue;
    const said = added.slice(0, added.length / times);
    if (before.endsWith(said) && said.repeat(times) === added) return 'again';
  }
  return 'more';
}

/** One per session. */
export class TurnBoundary {
  /** @param {{now?: () => number, quietMs?: number}} [o] `now`: millisecond clock, default `Date.now`. `quietMs`: the quiet window, default {@link TURN_QUIET_MS}; a value that is not a number of at least 1000 is ignored, and `Infinity` turns the quiet rule off. */
  constructor(o = {}) {
    this._now = o.now ?? (() => Date.now());
    this._quietMs = typeof o.quietMs === 'number' && o.quietMs >= 1000 ? o.quietMs : TURN_QUIET_MS;
    /** @type {PreviousReply|null} */ this._prev = null;
    /** @type {number|null} */ this._sentAt = null;
    /** Since when the conversation is quiet, while there is no previous reply. */ this._since = this._now();
    /** After `start()` returned `true`: keep the calls already made, so an identical call does not run again. */
    this.keepCalls = false;
  }

  /** How long, in ms, the conversation has been quiet: since the last frame of the last reply, or since the start when there was none. A reconnect does not start it over. */
  quietFor() { return this._now() - (this._prev?.activityAt ?? this._since); }

  /** The SDK sent something the agent answers: typed text, the end of a tap-to-talk capture, a click on a rendered element. */
  sent() { this._sentAt = this._now(); }

  /**
   * An `agent_start_speech` frame. Returns whether it begins a new request. A frame whose id is the reply already in
   * flight is a repeat and returns `false`.
   * @param {{speechId?: string, isNewTurn?: boolean}} p
   * @returns {boolean}
   */
  start(p) {
    const at = this._now();
    const id = typeof p.speechId === 'string' && p.speechId ? p.speechId : null;
    const prev = this._prev;
    if (prev && id !== null && prev.id === id) return false;
    // After a silent reply the server can hand back the same spoken request with words added to it.
    const sentSince = prev?.endedAt != null && this._sentAt !== null && this._sentAt >= prev.endedAt;
    const words = prev ? wordsAfter(prev.id, id) : 'other';
    this.keepCalls = !!prev && prev.silent && !sentSince && p.isNewTurn !== true && at - prev.activityAt < this._quietMs && words === 'more';
    const fresh = p.isNewTurn === true || prev === null || prev.playedOut
      || (prev.endedAt !== null && this._sentAt !== null && this._sentAt >= prev.endedAt)
      || (prev.interrupted && words !== 'more')
      || (words === 'again' && (this._sentAt === null || this._sentAt < prev.startedAt))
      || at - prev.activityAt >= this._quietMs;
    this._prev = { id, startedAt: at, activityAt: at, endedAt: null, talking: false, interrupted: false, playedOut: false, silent: false, replied: false, speaks: false };
    return fresh;
  }

  /** A frame that carries the id of a reply and shows it is alive: reply text, a caption chunk, the end of generation. @param {string|undefined} speechId */
  activity(speechId) {
    const prev = this._prev;
    if (prev && speechId !== undefined && prev.id === speechId) prev.activityAt = this._now();
  }

  /** A reply segment. Only `avatar` and `avatar-filler` segments are spoken. @param {string|undefined} speechId @param {string|undefined} type */
  segment(speechId, type) {
    const prev = this._prev;
    if (!prev || speechId === undefined || prev.id !== speechId) return;
    prev.replied = true;
    if (type === 'avatar' || type === 'avatar-filler') prev.speaks = true;
  }

  /** `generatingSpeech` or a caption chunk: the reply has speech. @param {string|undefined} speechId */
  speech(speechId) {
    const prev = this._prev;
    if (!prev || speechId === undefined || prev.id !== speechId) return;
    prev.speaks = true;
    prev.activityAt = this._now();
  }

  /** `agent_end_turn`: the reply finished generating. @param {string|undefined} speechId */
  ended(speechId) {
    const prev = this._prev;
    if (!prev || speechId === undefined || prev.id !== speechId) return;
    prev.activityAt = prev.endedAt = this._now();
    if (prev.replied && !prev.speaks && !prev.talking) prev.playedOut = prev.silent = true;
  }

  /** `stvStartedTalking`: the previous reply's audio began. */
  startedTalking() {
    const prev = this._prev;
    if (!prev) return;
    prev.talking = true;
    prev.activityAt = this._now();
  }

  /** `stvFinishedTalking`: the audio ended. It played out unless the user cut it off. */
  finishedTalking() {
    const prev = this._prev;
    if (!prev || (!prev.talking && prev.endedAt === null)) return;   // the end of the reply before this one
    if (!prev.talking) prev.silent = true;
    prev.activityAt = this._now();
    if (!prev.interrupted) prev.playedOut = true;
  }

  /** The reply failed: nothing of it will play, so the next one is a new request. @param {string|undefined} speechId */
  failed(speechId) {
    const prev = this._prev;
    if (prev && (speechId === undefined || prev.id === speechId)) prev.playedOut = true;
  }

  /** `agentInterrupted`: the user spoke over the reply. */
  interrupted() {
    const prev = this._prev;
    if (!prev) return;
    prev.interrupted = true;
    prev.activityAt = this._now();
  }

  /** The connection ended or restarted. Nothing of the old conversation counts, except how long it has been quiet. */
  reset() {
    this._since = this._prev?.activityAt ?? this._since;
    this._prev = null;
    this._sentAt = null;
  }
}
