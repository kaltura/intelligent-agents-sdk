/**
 * What both sessions share about a client tool call that waits for the app's answer (`wait_for_response`).
 */
import { KalturaError } from '../core/errors.js';

/**
 * The number fields of a `show_user_properties_form` call, from the form definition on the call.
 * @param {{name:string, toolMetadata?:object}} call
 * @returns {string[]}
 */
export function formNumberKeys(call) {
  const sections = call.name === 'show_user_properties_form' ? /** @type {any} */ (call.toolMetadata)?.args?.sections : null;
  if (!Array.isArray(sections)) return [];
  return sections.flatMap((s) => (Array.isArray(s?.fields) ? s.fields : [])).filter((f) => f?.type === 'number' && typeof f.key === 'string').map((f) => f.key);
}

/**
 * Throw when an answer holds something that is not a number for a number field. A numeric string passes, and an absent
 * or empty value means "not answered".
 * @param {object|null} response
 * @param {string[]|undefined} keys
 */
export function assertNumberValues(response, keys) {
  for (const key of response && keys || []) {
    const v = /** @type {Record<string, unknown>} */ (response)[key];
    if (v === undefined || v === null || v === '') continue;
    const numeric = typeof v === 'number' || (typeof v === 'string' && v.trim() !== '');
    if (!numeric || !Number.isFinite(Number(v))) throw new KalturaError({ type: 'about:blank', title: 'bad respondToTool', code: 'bad_request', detail: `"${key}" is a number field of this form. Send a number, or leave it out.` });
  }
}

/**
 * Whether one of `ids` is a call that still waits for the app. An old one does not count: the server has moved on.
 * @param {Set<string>} ids
 * @param {Map<string, {at:number}>} pending
 * @param {number} now
 * @param {number} maxAgeMs
 */
export function waitsForApp(ids, pending, now, maxAgeMs) {
  for (const id of ids) {
    const p = pending.get(id);
    if (p && now - p.at <= maxAgeMs) return true;
  }
  return false;
}
