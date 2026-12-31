/**
 * Turn monitor: watches the timing of each agent turn and raises warnings for the
 * failures a tester can only describe as "the avatar is silent" or "it is slow".
 * It only observes. It never sends, interrupts or holds anything, so it cannot
 * drop a held turn (constitution R-7). Content-free: it keeps counts, lengths and
 * timestamps. The one exception is a short in-memory sample of the reply, used for
 * a script check and dropped at the end of the turn.
 */
import { dominantScript, normalizeLanguage, scriptFits, scriptOfLanguage } from '../management/doctor/language.js';
import { isServerLine } from './speech-id.js';

/** Defaults. 0 turns a check off. */
export const TURN_MONITOR_DEFAULTS = Object.freeze({ speechStartGraceMs: 3000, slowTurnMs: 10000, toolHeavyLimit: 5 });

/**
 * A send older than this belongs to no turn: it got no reply. The server sends the reply's `agent_start_speech` as soon as it
 * has the input (a tap adds a 300 ms settle and a bounded wait), well inside this.
 */
const SENT_MAX_AGE_MS = 30000;

/**
 * A send this much older than the next `userStartedTalking` is not that speech's turn. A typed turn
 * is followed by the server's own `userStartedTalking` within a round trip (a few ms on a live agent). A tap or a typed text
 * that never got a reply is not, and must not date the speech that follows it.
 */
const SEND_THEN_SPEECH_MS = 2000;

/** Speech ids of replaced turns kept so a late frame for one of them is ignored. */
const RETIRED_MAX = 64;

/** Reply characters kept for the script check. */
const SAMPLE_CHARS = 400;

/**
 * @typedef {object} TurnTimings
 * @property {string|undefined} turnId
 * @property {'sent'|'turn_start'} origin  `sent` when the SDK sent the turn. `turn_start` for a spoken turn (the server starts it when it commits the user's speech) or a turn the server began
 * @property {number|null} firstSegmentMs  Origin to the first reply segment
 * @property {number|null} firstSpeechChunkMs  Origin to the first caption chunk
 * @property {number|null} startedTalkingMs  Origin to `avatarStartTalking`
 * @property {number|null} finishedMs  Origin to the end of generation
 * @property {number} toolCalls  Raw tool segments in the turn
 */

/**
 * @typedef {object} TurnMonitorOptions
 * @property {(name: string, payload: object) => void} emit  Called for `warning` and `turnTimings`
 * @property {() => boolean} isAudioOnly  True in audio-only mode: the SDK has no audio downlink to watch
 * @property {() => boolean} isPaused
 * @property {() => number} [now]  Millisecond clock. Default `Date.now`
 * @property {typeof setTimeout} [setTimer]
 * @property {typeof clearTimeout} [clearTimer]
 * @property {number} [speechStartGraceMs]
 * @property {number} [slowTurnMs]
 * @property {number} [toolHeavyLimit]
 */

/** One monitor per session. */
export class TurnMonitor {
  /** @param {TurnMonitorOptions} o */
  constructor(o) {
    this._emit = o.emit;
    this._audioOnly = o.isAudioOnly;
    this._paused = o.isPaused;
    this._now = o.now ?? (() => Date.now());
    this._setTimer = o.setTimer ?? ((...a) => setTimeout(...a));
    this._clearTimer = o.clearTimer ?? ((t) => clearTimeout(t));
    this._grace = o.speechStartGraceMs ?? TURN_MONITOR_DEFAULTS.speechStartGraceMs;
    this._slowMs = o.slowTurnMs ?? TURN_MONITOR_DEFAULTS.slowTurnMs;
    this._toolHeavy = o.toolHeavyLimit ?? TURN_MONITOR_DEFAULTS.toolHeavyLimit;
    /** @type {Set<string>} */ this._warned = new Set();
    /** @type {any} */ this._timer = null;
    /** Send time of the next turn, set by {@link TurnMonitor#sent}. A send with no reply expires. @type {number|null} */ this._pendingSentAt = null;
    /** Speech ids of turns this monitor replaced. @type {Set<string>} */ this._retired = new Set();
    /** @type {any} */ this._turn = null;
    /** @type {unknown} */ this._languageCode = undefined;
  }

  /**
   * The SDK sent a turn (typed text, or the end of a tap-to-talk capture). Marks the origin of the next reply to the user.
   * Never call it for a spoken turn: the server starts that reply before it reports the turn
   * (`agentTurnToTalk`), so that frame is the end of this turn, not the origin of the next one.
   */
  sent() { this._pendingSentAt = this._now(); }

  /**
   * `userStartedTalking`. A typed turn is followed by this frame within a round trip, so a send much older
   * than the frame got no reply, and the speech that follows it is a new turn.
   */
  userStartedTalking() {
    if (this._pendingSentAt !== null && this._now() - this._pendingSentAt > SEND_THEN_SPEECH_MS) this._pendingSentAt = null;
  }

  /**
   * `agent_start_speech`. The server sends one for every input it answers (words, a tap, a click, a form), each with a new
   * speech id, and the reply to an earlier input is dropped. So a new id starts a new turn, whatever `isNewTurn` says: that flag
   * is `false` for the first reply after an opening and for a question asked again, so it cannot tell a reply from a continuation. A long question
   * arrives in parts, and the reply answers the last. Everything but the server's own lines is a turn the user began, and is
   * judged by `slow_turn`. A frame with an id already seen is a repeat and changes nothing. With no id at all, `isNewTurn` decides.
   * @param {{turnId?: string, speechId?: string, isNewTurn?: boolean}} p
   */
  turnStart(p) {
    const id = typeof p.speechId === 'string' && p.speechId ? p.speechId : undefined;
    if (id !== undefined && (this._retired.has(id) || this._turn?.speechIds.has(id))) return;
    const at = this._now();
    const cur = this._turn;
    const serverLine = isServerLine(id);
    const sentAt = !serverLine && this._pendingSentAt !== null && at - this._pendingSentAt <= SENT_MAX_AGE_MS ? this._pendingSentAt : null;
    if (!serverLine) this._pendingSentAt = null;
    if (cur && id === undefined && !p.isNewTurn) return;
    if (cur) this._retire(cur);
    this._cancelTimer();
    this._turn = {
      turnId: p.turnId, origin: sentAt === null ? 'turn_start' : 'sent', originAt: sentAt ?? at, judged: sentAt !== null || (id !== undefined && !serverLine),
      speechIds: new Set(), firstSegmentAt: null, firstChunkAt: null, talkingAt: null,
      replyChars: 0, sample: '', toolCalls: 0, audio: false, spoken: false, quiet: false, toolHeavyDone: false, finished: false,
    };
    this._addSpeech(id);
  }

  /**
   * A speech id seen on `generatingSpeech`. A reply's text always carries the id of its own start. Any other id is another line
   * (a check-in, a pushed message), not part of the user's turn in flight.
   * @param {string|undefined} speechId
   */
  speechId(speechId) {
    const t = this._turn;
    if (!t || !speechId || t.speechIds.has(speechId) || this._retired.has(speechId)) return;   // a late frame of a replaced reply is nothing new
    // Something else is about to play. A user turn that never talked is not the one that will.
    if (t.talkingAt === null) this.quiet();
  }

  /**
   * A reply segment a viewer can perceive.
   * @param {string|undefined} text
   * @param {string} [speechId] The id on the frame. A segment of another reply is ignored.
   * @param {string} [type] The segment type. An avatar speaks `avatar` and `avatar-filler` segments only. Omitted: assumed spoken.
   */
  segment(text, speechId, type) {
    const t = this._turn;
    if (!t || this._foreign(t, speechId)) return;
    if (type === undefined || type === 'avatar' || type === 'avatar-filler') t.spoken = true;
    t.firstSegmentAt ??= this._now();
    if (typeof text === 'string' && text) {
      t.replyChars += text.length;
      if (t.sample.length < SAMPLE_CHARS) t.sample += text.slice(0, SAMPLE_CHARS - t.sample.length);
    }
  }

  /** A raw tool segment. Warns once when the count reaches the limit. @param {string} [speechId] The id on the frame. A tool call of another reply is ignored. */
  toolCall(speechId) {
    const t = this._turn;
    if (!t || this._foreign(t, speechId)) return;
    t.toolCalls++;
    if (this._toolHeavy > 0 && !t.toolHeavyDone && t.toolCalls >= this._toolHeavy) {
      t.toolHeavyDone = true;
      this._emit('warning', {
        code: 'tool_heavy_turn', turnId: t.turnId, count: t.toolCalls, limit: this._toolHeavy,
        message: `The agent made ${t.toolCalls} tool calls in one turn. Check its tools, and the tool descriptions, for a loop.`,
      });
    }
  }

  /** A caption chunk. Audio is on its way. */
  speechChunk() {
    const t = this._turn;
    if (!t) return;
    t.firstChunkAt ??= this._now();
    t.audio = true;
    this._cancelTimer();
  }

  /** `stvStartedTalking`. */
  startedTalking() {
    const t = this._turn;
    if (!t) return;
    t.audio = true;
    this._cancelTimer();
    if (t.talkingAt !== null) return;
    t.talkingAt = this._now();
    this._checkSlow(t);
  }

  /** `stvFinishedGenerating`: the reply text is complete. Starts the silence timer when no audio began. @param {string} [speechId] A finish for a speech id that is not in this turn (a replaced part, a server line) is ignored. */
  finishedGenerating(speechId) {
    const t = this._turn;
    if (!t || t.finished || (speechId !== undefined && !t.speechIds.has(speechId))) return;
    t.finished = true;
    const at = this._now();
    this._emit('turnTimings', this._timings(t, at));
    this._checkReplyScript(t);
    if (this._grace > 0 && !t.audio && !t.quiet && t.replyChars > 0 && !this._audioOnly() && !this._paused()) {
      this._timer = this._setTimer(() => {
        this._timer = null;
        if (this._turn !== t || t.audio || t.quiet || this._audioOnly() || this._paused()) return;
        const cause = t.spoken ? 'no_audio' : 'no_avatar_segment';
        this._emit('warning', {
          code: 'speech_not_started', turnId: t.turnId, replyChars: t.replyChars, elapsedMs: this._now() - t.originAt, cause,
          message: cause === 'no_audio'
            ? 'The agent replied but no audio started. Check the voice, and the client for blocked autoplay or a muted tab.'
            : 'The agent replied in text segments only, and an avatar speaks only avatar segments, so there was nothing to say. Check the agent instructions.',
        });
      }, this._grace);
    }
  }

  /** The turn will not produce normal audio: interrupted, paused, reconnecting, silent opening, check-in or goodbye. */
  quiet() {
    if (this._turn) this._turn.quiet = true;
    this._cancelTimer();
  }

  /** The connection ended or restarted. Nothing is pending after this. */
  reset() {
    this._cancelTimer();
    this._turn = null;
    this._pendingSentAt = null;
    this._retired.clear();
  }

  /**
   * The session language settings arrived. Warns once when `languageCode` and `asr.language` differ.
   * @param {{languageCode?: unknown, asr?: {language?: unknown}}|null|undefined} cc
   */
  configReady(cc) {
    this._languageCode = cc?.languageCode;
    const a = normalizeLanguage(cc?.languageCode);
    const b = normalizeLanguage(cc?.asr?.language);
    if (!a || !b || a === b || this._once(`config_language_differs:${a}:${b}`)) return;
    this._emit('warning', {
      code: 'config_language_differs', languageCode: a, asrLanguage: b,
      message: `The session language is "${a}" but speech recognition listens for "${b}". Callers are recognized as "${b}".`,
    });
  }

  /** A frame that names a reply other than the turn in flight (a replaced one, a pushed message). No id means the frame cannot say. @param {any} t @param {string|undefined} speechId */
  _foreign(t, speechId) { return speechId !== undefined && !t.speechIds.has(speechId); }

  /** @param {string|undefined} speechId */
  _addSpeech(speechId) {
    if (!this._turn || !speechId) return;
    this._turn.speechIds.add(speechId);
  }

  /** A turn is replaced: remember its speech ids so a late frame for them cannot touch the new turn. @param {any} t */
  _retire(t) {
    for (const id of t.speechIds) this._retired.add(id);
    while (this._retired.size > RETIRED_MAX) this._retired.delete(this._retired.values().next().value);
  }

  _cancelTimer() { if (this._timer) { this._clearTimer(this._timer); this._timer = null; } }

  /** @param {string} key @returns {boolean} true when it was already raised */
  _once(key) { if (this._warned.has(key)) return true; this._warned.add(key); return false; }

  /** @param {any} t @param {number} finishedAt @returns {TurnTimings} */
  _timings(t, finishedAt) {
    const rel = (/** @type {number|null} */ at) => (at === null ? null : at - t.originAt);
    return {
      turnId: t.turnId, origin: t.origin, firstSegmentMs: rel(t.firstSegmentAt), firstSpeechChunkMs: rel(t.firstChunkAt),
      startedTalkingMs: rel(t.talkingAt), finishedMs: finishedAt - t.originAt, toolCalls: t.toolCalls,
    };
  }

  /** Slow start: only for turns the user began (typed, tapped or spoken), so a server-started turn is never judged. @param {any} t */
  _checkSlow(t) {
    if (!(this._slowMs > 0) || !t.judged || t.quiet || t.talkingAt - t.originAt <= this._slowMs) return;
    const toSegment = (t.firstSegmentAt ?? t.talkingAt) - t.originAt;
    const toSpeech = t.talkingAt - (t.firstSegmentAt ?? t.originAt);
    const stage = toSegment >= toSpeech ? 'first_segment' : 'speech_start';
    this._emit('warning', {
      code: 'slow_turn', turnId: t.turnId, elapsedMs: t.talkingAt - t.originAt, limitMs: this._slowMs, stage, toolCalls: t.toolCalls,
      message: stage === 'first_segment'
        ? `The first reply took ${toSegment} ms. Look at thinking mode, prompt size and tool calls.`
        : `The first reply came in time but speech took ${toSpeech} ms more to start. Look at the voice.`,
    });
  }

  /** Once per session: the reply is written in a script the session language does not use. @param {any} t */
  _checkReplyScript(t) {
    if (t.quiet) return;
    const want = scriptOfLanguage(this._languageCode);
    const got = dominantScript(t.sample);
    if (!want || !got || scriptFits(got, want) || this._once(`reply_language_differs_from_config:${got}:${want}`)) return;
    this._emit('warning', {
      code: 'reply_language_differs_from_config', replyScript: got, languageScript: want,
      message: `The reply is written in ${got} script and the session language uses ${want}. The voice may not speak it.`,
    });
  }
}
