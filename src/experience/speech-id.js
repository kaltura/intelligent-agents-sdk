/**
 * Speech ids. The server names every utterance `<nonce>-<descriptor>`, with a short alphanumeric nonce. A reply to the
 * user's words has the descriptor `transcript-<words>` or `tap-to-talk-<words>`, and the words can be anything,
 * including text that ends like a server line. The server's own lines have exactly one of three descriptors, so every
 * match here is anchored on the whole id: a suffix test would take the user's words "wake-up" for the check-in.
 */

/** The scripted opening, the "are you still there?" check-in and the goodbye. */
const SERVER_LINE = /^[A-Za-z0-9]+-(?:wake-up|hangup-message|approved-permissions)$/;
/** Turns that typed text cannot interrupt (and is dropped during): the check-in and the goodbye. */
const UNINTERRUPTIBLE = /^[A-Za-z0-9]+-(?:wake-up|hangup-message)$/;
const OPENING = /^[A-Za-z0-9]+-approved-permissions$/;
const USER_WORDS = /^[A-Za-z0-9]+-(?:transcript|tap-to-talk)-(.*)$/s;

/** The user's words in the id of a reply to them, or `null`. @param {unknown} speechId @returns {string|null} */
export function userWords(speechId) { return typeof speechId === 'string' ? USER_WORDS.exec(speechId)?.[1] ?? null : null; }

/** Words reduced to their letters and digits, in lower case, so punctuation, case and spacing do not count. @param {unknown} words */
export function plainWords(words) { return String(words ?? '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ''); }

/** One of the server's own lines. @param {unknown} speechId */
export function isServerLine(speechId) { return typeof speechId === 'string' && SERVER_LINE.test(speechId); }

/** The check-in or the goodbye. @param {unknown} speechId */
export function isUninterruptibleSpeechId(speechId) { return typeof speechId === 'string' && UNINTERRUPTIBLE.test(speechId); }

/** The scripted opening turn. @param {unknown} speechId */
export function isOpeningSpeechId(speechId) { return typeof speechId === 'string' && OPENING.test(speechId); }
