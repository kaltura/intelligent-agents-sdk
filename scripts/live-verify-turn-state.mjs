#!/usr/bin/env node
/**
 * Live verification of per-turn state, in a real browser against the real backend.
 *
 * Several SDK parts keep state "per turn": the client-command dedupe, the tool-spiral counters, `Presenter`'s
 * one-navigation-per-turn guard, `SiteNavigator`'s once-per-turn slot and the GenUI clear on a new turn. They must start
 * over for every new request the user makes, and must NOT start over while one request is still being answered
 * (a long spoken request reaches the server in parts, and the agent may answer a part that the next part replaces).
 *
 * The script provisions a throwaway agent with three real client tools, asks it for commands by typing and by speaking,
 * and compares what the SDK dispatched with what the raw socket frames show the agent asked for. The frames are the
 * ground truth: the script never assumes the brain obeyed. A scenario where the agent did not call a tool is reported
 * `inconclusive`, not failed.
 *
 * | id | scenario                                   | asserts |
 * |----|--------------------------------------------|---------|
 * | A  | typed "Next slide." three times            | the SDK sees three requests, whatever the server's `isNewTurn` says, dispatches each call, and the GenUI renderer clears once for each |
 * | B  | typed slide 2, slide 3, slide 2            | every call is dispatched, including the repeat of slide 2 |
 * | C  | spoken "Next slide." twice                 | both replies are dispatched |
 * | D  | one spoken command that arrives in parts   | dispatches match the SDK's own grouping of the replies into requests (informational on how the server splits it) |
 * | E1-E3 | typed "Next slide." twice, 0.3 / 0.9 / 1.5 s apart | informational: what the server sends for a reply that a second request replaces, and what the SDK dispatches |
 * | L1-L4 | one continuous spoken request at 175 / 110 / 260 / 85 words per minute | the SDK adds no split of its own, and the longest quiet before a part is under two thirds of the quiet window |
 * | L5-L11 | the same, in other voices (British, Australian, Indian English) and in Spanish, Hebrew, German and French | the same |
 * | K  | 40 typed requests on one connection (`--soak N`) | every request is seen, answered and dispatched once, and what the state machines remember stays bounded |
 * | F  | typed "Next slide." twelve times           | every call is dispatched, and `toolSpiralDetected` fires only when one reply itself streamed ten tool segments |
 * | G  | `Presenter` with `oneNavPerTurn`, slides 2, 3, 4 | every request whose first call changes the slide moves it, and no more than one move per distinct call |
 * | H  | `SiteNavigator`, Alpha, Beta, Alpha        | every request navigates once, and a drop as `once_per_turn` happens only for a second call inside one request |
 * | I  | a tool handler that answers every call with `speak()` | the loop ends: the call runs up to the limit, the next one is stopped with `toolCallStopped` |
 * | J  | the same typed command, first from real clicks, then from the app alone | text sent from a click is never stopped, app text is stopped at the limit |
 * | M  | chat transport: a tool handler that answers every call with `sendText()` | the loop ends at the limit |
 * | P  | the app sends a command up to the limit, then the user speaks the same command | the spoken command runs and starts the count over, the app's next sends are counted from there |
 * | Q  | spoken "Next slide." three times, while the handler answers every call with narration text | every spoken command runs, none is stopped |
 * | S  | the same command five times from a timer, marked `fromUser` | none is stopped, although the browser reports no gesture |
 * | R  | a spoken command again, over the avatar's long answer to the first one | informational: what the server sends for a command spoken over the reply, and what the SDK dispatches |
 * | T  | spoken "Next slide." four times, each over the avatar's answer to the one before | every reply that called the tool ran it |
 * | U  | spoken "Next slide." twice, the second before the avatar answers the first | when the server hands both back as one reply, that reply's call runs too |
 * | N  | a tool handler that answers every call with two texts | the loop ends at the limit |
 * | O  | a tool handler that answers every call with the same text twice, back to back | the loop ends at the limit, whether the server answers one of the two or both |
 *
 * Needs `say` (macOS) and `ffmpeg` for the spoken scenarios, which run in Chromium only (its fake microphone plays a file). The typed
 * scenarios also run in `--browser firefox|webkit|chrome`.
 *
 * Usage
 *   node scripts/live-verify-turn-state.mjs                       # --env prod, AGENTIC_* vars
 *   flags: --only IDS --lead SECONDS (silence before the first spoken command, default 14)
 *          --headed --out DIR --keep --dump-events --save-fixtures DIR
 *
 * QA note: non-production targets such as nvq2 are for employees and certified partners only.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  bootstrap, Report, mdTable, management, deleteAgent, verifyDeleted, undoOnThrow, mintPageInit, startServer,
  contextOptions, openHarness, redact, waitFor, all, sleep,
} from './live-verify-kickoff-shared.mjs';
import { callHook } from './live-verify-hooks-shared.mjs';
import { buildSpeech as buildSpeechFile, launchWithSpeech } from './live-verify-speech-shared.mjs';
import { launchBrowser, warmFirefoxMedia } from './live-verify-kickoff-shared.mjs';
import { tools, goToTool } from '../src/management/index.js';
import { TURN_QUIET_MS } from '../src/experience/turn-boundary.js';

const { args, target, runId, outDir } = bootstrap(process.argv.slice(2), 'turn-state');
const ONLY = typeof args.only === 'string' ? new Set(args.only.split(',').map((s) => s.trim().toUpperCase())) : null;
const LEAD_S = Math.max(4, Number(args.lead) || 14);
const HEADED = !!args.headed;
const BROWSER = String(args.browser || 'chromium');
if (!['chromium', 'chrome', 'firefox', 'webkit'].includes(BROWSER)) throw new Error(`--browser ${BROWSER}: use chromium, chrome, firefox or webkit`);
const OPENING = 'Ready.';
const buildSpeech = (/** @type {(string|number|{say: string, rate?: number, voice?: string})[]} */ items) => buildSpeechFile(items, runId);

const suffix = Math.random().toString(36).slice(2, 6);
const NEXT = `next_slide_${suffix}`;
const GOTO = `goto_slide_${suffix}`;
const NAV = `go_to_${suffix}`;
const MANIFEST = {
  version: 1, lang: 'en', generatedAt: '2026-01-01T00:00:00.000Z',
  pages: [
    { path: '/alpha/', title: 'Alpha', sections: [{ key: 'intro', id: 'intro', text: 'Intro' }] },
    { path: '/beta/', title: 'Beta', sections: [{ key: 'intro', id: 'intro', text: 'Intro' }] },
  ],
};
const RULES = [
  'You drive a slide deck and a website with three tools. For EVERY request, call the matching tool exactly ONCE, then confirm out loud in one short friendly sentence of six to ten words, such as "Sure, moving to the next slide for you." Do this every time, even when you did the same thing before in this conversation.',
  `- The user asks for the next slide: call ${NEXT}.`,
  `- The user asks for slide N (a number): call ${GOTO} with slide_num N.`,
  `- The user asks to see the Alpha page: call ${NAV} with path "/alpha/". The Beta page: path "/beta/".`,
  'Never describe the tools. Never repeat a call inside one answer.',
  'This is a live voice conversation. The user hears you and does not read. Every answer, including the short confirmation after a tool call, must be spoken aloud by the avatar. Never answer with on-screen text.',
].join('\n');

const report = new Report({ runId, target: target.name, browser: BROWSER, headed: HEADED });
report.data.scenarios = [];
const kaltura = management(target);
const admin = await kaltura.sessions.createAdminToken({ userId: 'sdk-live-verify' });

/** One throwaway agent with the three tools, rules in its base directive, and `kaltura_genie_experiences` off. */
async function provisionAgent() {
  const created = await kaltura.provision({
    brief: 'A terse assistant that only operates a slide deck and a website with tools, and answers in one or two words.',
    ks: admin.ks,
    openingPhrase: OPENING,
    capabilities: { kaltura_genie_experiences: 'off' },
    tools: [
      tools.client({ name: NEXT, description: 'Advance the on-screen deck by one slide. Call it whenever the user asks for the next slide.', waitForResponse: false }),
      tools.client({ name: GOTO, description: 'Show a slide of the on-screen deck by its number.', args: { slide_num: { prompt: 'The slide number, 1 to 9.', type: 'int', required: true } }, waitForResponse: false }),
      goToTool({ name: NAV, siteLabel: 'the test site' }),
    ],
  });
  await kaltura.intellectConfig.patch(created.configId, (cur) => ({ base_directive: `${String(cur.base_directive ?? '')}\n\n${RULES}` }), admin.ks);
  const toolIds = created.blocks?.tools?.ids ?? [];
  return { ids: { configId: created.configId, agentId: created.agentId, widgetId: created.widgetId, avatarId: created.avatarId ?? created.avatarIds?.[0] }, toolIds };
}

const { ids, toolIds } = await provisionAgent();
const agent = { ...ids };
report.note('agent', { tools: [NEXT, GOTO, NAV], toolIds: toolIds.length });
async function cleanup() {
  await deleteAgent(kaltura, admin.ks, ids);
  for (const id of toolIds) { try { await kaltura.tools.delete(id, admin.ks, { confirmPermanent: true }); } catch (err) { console.warn(`cleanup: tool delete failed: ${/** @type {any} */ (err)?.message || err}`); } }
}
const { server, origin } = await undoOnThrow(
  () => startServer(async () => mintPageInit(kaltura, agent, target.genieUrl)),
  cleanup,
);

/** @typedef {{t: number, tRel: number, type: string, detail?: any}} Ev */
const ev = (/** @type {import('playwright').Page} */ page, /** @type {string} */ fn, /** @type {any} */ arg) => callHook(page, fn, arg);

// ---------------------------------------------------------------------------
// reading the recording
// ---------------------------------------------------------------------------

/** Frames the server sent, in order. @param {Ev[]} evs */
const frames = (evs) => evs.filter((e) => e.type === 'socket:in').map((e) => ({ t: e.t, ev: e.detail.ev, id: e.detail.speechId, d: e.detail }));

/** A call's identity: its name and its arguments with sorted keys, so a repeat of the same call in one reply is one call. @param {string} text */
function callKey(text) {
  const i = text.indexOf(' ');
  const name = i < 0 ? text : text.slice(0, i);
  try {
    const v = JSON.parse(i < 0 ? '{}' : text.slice(i + 1));
    const canon = (/** @type {any} */ x) => (x && typeof x === 'object' ? Array.isArray(x) ? x.map(canon) : Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])])) : x);
    return `${name}:${JSON.stringify(canon(v))}`;
  } catch { return text; }
}

/**
 * What the server asked for, per reply: every `agent_start_speech` (a reply, whatever `isNewTurn` says) and the tool
 * segments streamed under its speech id.
 * @param {Ev[]} evs
 */
function serverView(evs) {
  const fr = frames(evs);
  const t0 = fr[0]?.t ?? 0;
  const starts = fr.filter((f) => f.ev === 'agent_start_speech').map((f) => ({ id: String(f.id), isNewTurn: f.d.isNewTurn, at: f.t - t0 }));
  /** @type {Map<string, Map<string, Set<string>>>} reply id -> tool name -> distinct calls (name + canonical arguments) */
  const calls = new Map();
  for (const f of fr) {
    if (f.ev !== 'agent_raw_text' || f.d.dt !== 'tool' || !f.d.dc) continue;
    const text = String(f.d.dc);
    const name = text.split(/\s+/)[0];
    const byName = calls.get(String(f.id)) ?? new Map();
    const keys = byName.get(name) ?? new Set();
    keys.add(callKey(text));
    byName.set(name, keys);
    calls.set(String(f.id), byName);
  }
  const talked = fr.filter((f) => f.ev === 'stvStartedTalking').length;
  const ended = new Set(fr.filter((f) => f.ev === 'agent_end_turn').map((f) => String(f.id)));
  const finished = new Set(fr.filter((f) => f.ev === 'stvFinishedGenerating').map((f) => String(f.id)));
  return { fr, t0, starts, calls, talked, ended, finished };
}

/** Replies that streamed `name` at least once. @param {ReturnType<typeof serverView>} sv @param {string} name */
const repliesCalling = (sv, name) => [...sv.calls.entries()].filter(([, m]) => m.has(name)).map(([id]) => id);
/** The agent looped on a tool so hard that the SDK sent a request of its own to stop it. The user's requests then number one more. @param {Ev[]} evs */
const recovered = (evs) => evs.some((e) => e.type === 'toolSpiralRecovering');

/**
 * The requests the SDK saw, from its own `turnStart` events: a reply with `isNewTurn: true` begins one, a reply with
 * `false` continues it. Each request lists the calls its replies streamed, the same call repeated counted once.
 * One exception: after a silent reply, a spoken request can come back with words added. Calls already run for it are
 * listed in `ran`, and are not expected again.
 * @param {Ev[]} evs @param {ReturnType<typeof serverView>} sv
 */
function requestsOf(evs, sv) {
  /** @type {{ids: string[], flags: (boolean|undefined)[], calls: Map<string, Set<string>>, ran: Map<string, Set<string>>}[]} */
  const groups = [];
  for (const e of evs) {
    if (e.type !== 'turnStart') continue;
    const id = String(e.detail.speechId);
    if (e.detail.isNewTurn === true || groups.length === 0) {
      const prev = groups[groups.length - 1];
      const ran = prev && addedToSilentReply(sv, prev.ids[prev.ids.length - 1], id) ? union(prev.ran, prev.calls) : new Map();
      groups.push({ ids: [], flags: [], calls: new Map(), ran });
    }
    const g = groups[groups.length - 1];
    g.ids.push(id); g.flags.push(e.detail.serverIsNewTurn);
    for (const [name, keys] of sv.calls.get(id) ?? []) {
      const set = g.calls.get(name) ?? new Set();
      for (const k of keys) set.add(k);
      g.calls.set(name, set);
    }
  }
  return groups;
}
/** Requests that made at least one call to `name`. @param {ReturnType<typeof requestsOf>} reqs @param {string} name */
const requestsCalling = (reqs, name) => reqs.filter((g) => (g.calls.get(name)?.size ?? 0) > 0).length;
/** Calls beyond the first inside a request: what a one-navigation-per-request guard is meant to drop. @param {ReturnType<typeof requestsOf>} reqs @param {string} name */
const extraCalls = (reqs, name) => reqs.reduce((n, g) => n + Math.max(0, (g.calls.get(name)?.size ?? 0) - 1), 0);

/** Calls to `name` the server made, summed over requests: a call repeated inside one request is one call. @param {ReturnType<typeof requestsOf>} reqs @param {string} name */
const groupedCalls = (reqs, name) => reqs.reduce((n, g) => n + [...(g.calls.get(name) ?? [])].filter((k) => !g.ran.get(name)?.has(k)).length, 0);

/** The calls of both maps. @param {Map<string, Set<string>>} a @param {Map<string, Set<string>>} b */
const union = (a, b) => new Map([...a.keys(), ...b.keys()].map((n) => [n, new Set([...(a.get(n) ?? []), ...(b.get(n) ?? [])])]));

/** The user's words in a reply id, letters and digits only. @param {string} id */
const spokenWords = (id) => (/^[A-Za-z0-9]+-transcript-(.*)$/s.exec(id)?.[1] ?? '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '');

/** Whether reply `next` answers the words of the silent reply `prev` plus new ones, not the same words said again. @param {ReturnType<typeof serverView>} sv @param {string} prev @param {string} next */
function addedToSilentReply(sv, prev, next) {
  const before = spokenWords(prev);
  const after = spokenWords(next);
  if (!before || !after.startsWith(before) || before.endsWith(after.slice(before.length))) return false;
  const at = (/** @type {string} */ id) => sv.fr.findIndex((f) => f.ev === 'agent_start_speech' && String(f.id) === id);
  return !sv.fr.slice(at(prev), at(next)).some((f) => f.ev === 'stvStartedTalking');
}

/** Dispatches the SDK made for `name`. @param {Ev[]} evs @param {string} name */
const dispatched = (evs, name) => evs.filter((e) => e.type === 'tool:dispatch' && e.detail.name === name);

/** One compact line per frame that matters, for the log and the fixtures. @param {ReturnType<typeof serverView>} sv */
function timeline(sv) {
  const keep = new Set(['userStartedTalking', 'agent_start_speech', 'agent_end_turn', 'agentTurnToTalk', 'stvStartedTalking', 'stvFinishedGenerating', 'stvFinishedTalking', 'agentInterrupted']);
  return sv.fr.filter((f) => keep.has(f.ev) || (f.ev === 'agent_raw_text' && f.d.dt === 'tool')).map((f) => {
    const id = f.id ? ` ${String(f.id).slice(0, 4)}` : '';
    const extra = f.ev === 'agent_start_speech' ? ` new=${f.d.isNewTurn}` : f.ev === 'agent_raw_text' ? ` ${f.d.dc}` : '';
    return `${f.t - sv.t0} ${f.ev === 'agent_raw_text' ? 'tool' : f.ev}${id}${extra}`;
  });
}

// ---------------------------------------------------------------------------
// driving the page
// ---------------------------------------------------------------------------

const framesNow = async (/** @type {import('playwright').Page} */ page) => /** @type {Ev[]} */ (await page.evaluate(() => /** @type {any} */ (window).__events.slice()));

/** Wait for the conversation to go quiet: at least `starts` replies began and no frame came for `quietMs`. */
async function settle(/** @type {import('playwright').Page} */ page, starts, { quietMs = 3500, timeoutMs = 90000 } = {}) {
  await waitFor(page, (e) => {
    const fr = frames(e);
    const n = fr.filter((f) => f.ev === 'agent_start_speech').length;
    const last = fr[fr.length - 1];
    return n >= starts && last && Date.now() - last.t > quietMs;
  }, timeoutMs, `${starts} replies and a quiet socket`);
}

async function connectAndWaitOpening(/** @type {import('playwright').Page} */ page, /** @type {string} */ id) {
  const c = await ev(page, 'testConnect');
  report.check(`${id}: connect() resolved`, c.ok, c.ok ? undefined : c);
  if (!c.ok) throw new Error(`connect failed: ${c.code} ${c.message}`);
  await waitFor(page, (e) => all(e, 'socket:in', (d) => d?.ev === 'stvFinishedTalking').length >= 1, 45000, 'the opening to end');
}

/** Type each command, waiting for its reply to finish before the next. */
async function typeCommands(/** @type {import('playwright').Page} */ page, /** @type {string[]} */ texts) {
  for (let i = 0; i < texts.length; i++) {
    await sleep(500);
    await ev(page, 'testSpeak', texts[i]);
    // After the last one, wait out the silence grace (3 s) so a reply that never played is reported before the page is closed.
    await settle(page, i + 1, { quietMs: i === texts.length - 1 ? 4500 : 2500, timeoutMs: 60000 });
  }
}

// ---------------------------------------------------------------------------
// scenarios
// ---------------------------------------------------------------------------

/**
 * Compare the SDK's dispatches with what the server streamed, per tool, grouped the way the SDK grouped the replies into
 * requests: each request's distinct calls are dispatched once. `expectRequests` also checks the grouping itself, for a
 * scenario where the user clearly made that many separate requests.
 * @param {string} id @param {Ev[]} evs @param {string} name @param {{expectRequests?: number}} [opt]
 */
function judgeDispatches(id, evs, name, opt = {}) {
  const sv = serverView(evs);
  const reqs = requestsOf(evs, sv);
  const callers = repliesCalling(sv, name);
  const expected = groupedCalls(reqs, name);
  const got = dispatched(evs, name).length;
  report.note(`${id}: ${name}`, { replies: sv.starts.length, requests: reqs.length, repliesThatCalledIt: callers.length, expectedDispatches: expected, dispatched: got, serverIsNewTurn: sv.starts.map((s) => s.isNewTurn), sdkIsNewTurn: evs.filter((e) => e.type === 'turnStart').map((e) => e.detail.isNewTurn) });
  if (opt.expectRequests !== undefined && recovered(evs)) report.note(`${id}: INCONCLUSIVE for the request count, the agent looped on a tool and the SDK sent its own recovery request`);
  else if (opt.expectRequests !== undefined) report.check(`${id}: the SDK sees ${opt.expectRequests} separate requests, whatever the server's isNewTurn says`, reqs.length === opt.expectRequests, { requests: reqs.length, serverIsNewTurn: sv.starts.map((s) => s.isNewTurn) });
  const renderer = evs.some((e) => e.type === 'renderer:ready');
  if (renderer) report.check(`${id}: the GenUI renderer clears once for every request the SDK saw (${reqs.length} requests)`, evs.filter((e) => e.type === 'genui:clear').length === reqs.length, { clears: evs.filter((e) => e.type === 'genui:clear').length, requests: reqs.length });
  if (callers.length === 0) { report.note(`${id}: INCONCLUSIVE, the agent never called ${name}`); return; }
  report.check(`${id}: every request's distinct calls are dispatched, once (${expected} expected, ${got} dispatched)`, got === expected, { expected, dispatched: got });
}

/**
 * A loop in which a tool handler answers every call with text: the call runs `limit` times, the next one is stopped and
 * reported, and nothing runs after that.
 * @param {string} id @param {Ev[]} evs @param {{stopped: boolean, limit: number, manyStops?: boolean}} o `manyStops`: replies already on their way when the call was stopped may ask for it again.
 */
function judgeLoop(id, evs, { stopped, limit, manyStops = false }) {
  const runs = dispatched(evs, NEXT).length;
  const stops = evs.filter((e) => e.type === 'toolCallStopped').map((e) => ({ name: e.detail.call?.name, count: e.detail.count, limit: e.detail.limit }));
  const gestures = evs.filter((e) => e.type === 'app:send').map((e) => e.detail.gesture);
  report.note(`${id}: loop`, { runs, stops, handlerSendsInAGesture: gestures.filter((g) => g !== false).length, spiralEvents: evs.filter((e) => e.type === 'toolSpiralDetected' || e.type === 'toolSpiralRecovering').length });
  if (gestures.some((g) => g !== false)) { report.note(`${id}: INCONCLUSIVE, the browser reported a user gesture for a send the handler made`); return; }
  if (!stopped && runs < limit) { report.note(`${id}: INCONCLUSIVE, the agent stopped calling the tool on its own`); return; }
  report.check(`${id}: the call ran ${limit} times and no more (${runs})`, runs === limit, { runs });
  const first = stops[0];
  report.check(`${id}: toolCallStopped fired ${manyStops ? 'first' : 'once,'} for call ${limit + 1}, and names it`, (manyStops ? stops.length >= 1 : stops.length === 1) && first.name === NEXT && first.count === limit + 1 && first.limit === limit, { stops });
}

/**
 * Silent replies and the warning that names them. An avatar speaks only `avatar` and `avatar-filler` segments, so every
 * reply that played audio must have streamed one, and every `speech_not_started` must carry the cause the frames show.
 * @param {string} id @param {Ev[]} evs
 */
function judgeSilence(id, evs) {
  const sv = serverView(evs);
  const causes = evs.filter((e) => e.type === 'warning' && e.detail.code === 'speech_not_started').map((e) => e.detail.cause);
  const replies = sv.starts.map((st, i) => {
    const end = sv.starts[i + 1]?.at ?? Infinity;
    const mine = sv.fr.filter((f) => f.t - sv.t0 >= st.at && f.t - sv.t0 < end);
    const own = mine.filter((f) => f.ev === 'agent_raw_text' && String(f.id) === st.id);
    return {
      finished: mine.some((f) => f.ev === 'stvFinishedGenerating' && String(f.id) === st.id),
      // Audio of this reply: its own speech text or caption chunks. A bare `stvStartedTalking` can be the opening replayed after a reconnect.
      talked: mine.some((f) => (f.ev === 'generatingSpeech' || f.ev === 'stvSpeechChunk') && String(f.id) === st.id),
      avatar: own.some((f) => f.d.dt === 'avatar' || f.d.dt === 'avatar-filler'), text: own.some((f) => f.d.dt === 'text'),
    };
  });
  const audibleWithoutAvatar = replies.filter((r) => r.talked && !r.avatar).length;
  const silent = replies.filter((r) => r.finished && !r.talked && (r.avatar || r.text));
  const silentText = silent.filter((r) => !r.avatar).length;
  const silentAvatar = silent.length - silentText;
  const warnedText = causes.filter((c) => c === 'no_avatar_segment').length;
  const warnedAudio = causes.filter((c) => c === 'no_audio').length;
  report.note(`${id}: silence`, { replies: replies.length, audible: replies.filter((r) => r.talked).length, silentTextOnly: silentText, silentWithAvatar: silentAvatar, warnings: causes });
  report.check(`${id}: a reply with audio streamed an avatar segment (${audibleWithoutAvatar} did not)`, audibleWithoutAvatar === 0, { audibleWithoutAvatar });
  report.check(`${id}: every speech_not_started names a known cause that the frames support`, causes.every((c) => c === 'no_avatar_segment' || c === 'no_audio') && warnedText <= silentText && warnedAudio <= silentAvatar, { causes, silentText, silentAvatar });
  const last = replies[replies.length - 1];
  if (last && last.finished && !last.talked && !last.avatar && last.text) report.check(`${id}: a text-only last reply was reported as having nothing to say`, warnedText >= 1, { warnedText });
}

/**
 * Two typed requests with the same text, `gapMs` apart: the second arrives while the first is still being answered.
 * Informational about the server (what it sends for the reply it replaces), and a consistency check on the SDK
 * (its dispatches match its own grouping of the replies into requests).
 * @param {number} gapMs
 */
function doubleSend(gapMs) {
  const id = `E${gapMs === 300 ? 1 : gapMs === 900 ? 2 : 3}`;
  return {
    name: `typed "Next slide." twice, ${gapMs} ms apart`,
    async run(/** @type {import('playwright').Page} */ page) {
      await ev(page, 'testOnTool', NEXT);
      await connectAndWaitOpening(page, id);
      await sleep(500);
      await ev(page, 'testSpeak', 'Next slide.');
      await sleep(gapMs);
      await ev(page, 'testSpeak', 'Next slide.');
      await settle(page, 1, { quietMs: 6000, timeoutMs: 60000 });
      return async (/** @type {Ev[]} */ evs) => {
        const sv = serverView(evs);
        const reqs = requestsOf(evs, sv);
        const perReply = sv.starts.map((s) => ({ id: s.id.slice(0, 4), tool: sv.calls.has(s.id), ended: sv.ended.has(s.id), finished: sv.finished.has(s.id) }));
        const expected = groupedCalls(reqs, NEXT);
        report.note(`${id}: replaced reply`, { gapMs, replies: perReply, requests: reqs.length, expectedDispatches: expected, dispatched: dispatched(evs, NEXT).length });
        if (expected > 0) report.check(`${id}: dispatches match the SDK's own grouping`, dispatched(evs, NEXT).length === expected, { expected, dispatched: dispatched(evs, NEXT).length });
      };
    },
  };
}

const SCENARIOS = {
  // I, J, N, O, M, P, Q and S test the repeat guard. It treats text sent from a user gesture as the user's, and Playwright's evaluate()
  // counts as a gesture in the page. So the app-only part of each scenario sends from in-page timers, starts after the
  // gesture has lapsed (9 s is past every browser's few seconds), and is not polled from here while it runs.
  I: {
    name: 'a tool handler that answers every call with a later speak()',
    harness: { repeatLimit: 4 },
    async run(/** @type {import('playwright').Page} */ page) {
      // The delay also puts the send after the reply ended, as a handler that waits for a transition does. A send made
      // at once replaces the reply in flight, which is the same request, so the call is dropped there.
      await ev(page, 'testOnToolSpeak', { name: NEXT, text: 'Next slide.', delayMs: 9000 });
      await connectAndWaitOpening(page, 'I');
      await ev(page, 'testSpeak', 'Next slide.');
      const stopped = await ev(page, 'testWaitForEvent', { type: 'toolCallStopped', timeoutMs: 240000 });
      await sleep(14000);   // nothing may follow
      return async (/** @type {Ev[]} */ evs) => judgeLoop('I', evs, { stopped, limit: 4 });
    },
  },
  J: {
    name: 'the same typed command, first from real clicks, then from the app alone',
    harness: { repeatLimit: 3 },
    async run(/** @type {import('playwright').Page} */ page) {
      await ev(page, 'testOnTool', NEXT);
      await connectAndWaitOpening(page, 'J');
      for (let i = 0; i < 5; i++) {
        await sleep(500);
        await page.mouse.click(5, 5);   // a real click: the browser reports a user gesture for the next few seconds
        await ev(page, 'testSpeak', 'Next slide.');
        await settle(page, i + 1, { quietMs: 2500, timeoutMs: 60000 });
      }
      await ev(page, 'testSendSeries', { texts: ['Next slide.', 'Next slide.', 'Next slide.'], firstDelayMs: 9000, gapMs: 9000 });
      await sleep(9000 + 3 * 9000 + 6000);
      return async (/** @type {Ev[]} */ evs) => {
        const user = evs.filter((e) => e.type === 'speak:call').map((e) => e.detail.gesture);
        const app = evs.filter((e) => e.type === 'app:send').map((e) => e.detail.gesture);
        const runs = dispatched(evs, NEXT).length;
        const stops = evs.filter((e) => e.type === 'toolCallStopped').map((e) => e.detail.count);
        const calls = repliesCalling(serverView(evs), NEXT).length;
        report.note('J: sends', { user, app, runs, stops, repliesThatCalledIt: calls });
        report.check('J: the browser reported a gesture for the five clicked sends and none for the three app sends', user.length === 5 && user.every((g) => g === true) && app.length === 3 && app.every((g) => g === false), { user, app });
        if (calls < 8) { report.note('J: INCONCLUSIVE, the agent did not call the tool in every reply'); return; }
        // Limit 3. Each clicked send starts the count over, so the last leaves it at 1. Then two app sends run and the third is stopped.
        report.check(`J: all five clicked sends ran, then two of the three app sends (${runs} runs)`, runs === 7, { runs });
        report.check('J: the third app send was stopped as the 4th run', JSON.stringify(stops) === '[4]', { stops });
      };
    },
  },
  N: {
    name: 'a tool handler that answers every call with two texts',
    harness: { repeatLimit: 3 },
    async run(/** @type {import('playwright').Page} */ page) {
      // Each text gets its own reply. Only the second asks for the call again.
      await ev(page, 'testOnToolSpeak', { name: NEXT, texts: ['Thank you.', 'Next slide.'], delayMs: 9000, gapMs: 4000 });
      await connectAndWaitOpening(page, 'N');
      await ev(page, 'testSpeak', 'Next slide.');
      const stopped = await ev(page, 'testWaitForEvent', { type: 'toolCallStopped', timeoutMs: 240000 });
      await sleep(14000);   // nothing may follow
      return async (/** @type {Ev[]} */ evs) => judgeLoop('N', evs, { stopped, limit: 3, manyStops: true });   // texts already on their way are answered too, and the agent may call the tool for them
    },
  },
  O: {
    name: 'a tool handler that answers every call with the same text twice, back to back',
    harness: { repeatLimit: 3 },
    async run(/** @type {import('playwright').Page} */ page) {
      await ev(page, 'testOnToolSpeak', { name: NEXT, texts: ['Next slide.', 'Next slide.'], delayMs: 9000 });
      await connectAndWaitOpening(page, 'O');
      await ev(page, 'testSpeak', 'Next slide.');
      const stopped = await ev(page, 'testWaitForEvent', { type: 'toolCallStopped', timeoutMs: 240000 });
      await sleep(14000);   // nothing may run after it
      return async (/** @type {Ev[]} */ evs) => {
        const sv = serverView(evs);
        report.note('O: what the server started', { sends: evs.filter((e) => e.type === 'app:send').length, replies: sv.starts.length, repliesThatCalledIt: repliesCalling(sv, NEXT).length });
        judgeLoop('O', evs, { stopped, limit: 3, manyStops: true });
      };
    },
  },
  P: {
    name: 'the app sends a command up to the limit, then the user speaks the same command',
    harness: { repeatLimit: 2 },
    speech: [LEAD_S + 45, 'Next slide.', 240],
    async run(/** @type {import('playwright').Page} */ page) {
      await ev(page, 'testOnTool', NEXT);
      await connectAndWaitOpening(page, 'P');
      // Two app sends before the spoken command (about 50 s after the opening), two after it.
      await ev(page, 'testSendSeries', { texts: ['Next slide.', 'Next slide.'], firstDelayMs: 9000, gapMs: 13000 });
      await ev(page, 'testSendSeries', { texts: ['Next slide.', 'Next slide.'], firstDelayMs: 80000, gapMs: 15000 });
      await sleep(80000 + 15000 + 20000);
      return async (/** @type {Ev[]} */ evs) => {
        const app = evs.filter((e) => e.type === 'app:send').map((e) => e.detail.gesture);
        const runs = dispatched(evs, NEXT).length;
        const stops = evs.filter((e) => e.type === 'toolCallStopped').map((e) => e.detail.count);
        const sv = serverView(evs);
        const calls = repliesCalling(sv, NEXT).length;
        report.note('P: sends', { app, replies: sv.starts.map((st) => st.id.replace(/^[^-]+-/, '')), runs, stops, repliesThatCalledIt: calls });
        if (app.some((g) => g !== false)) { report.note('P: INCONCLUSIVE, the browser reported a user gesture for an app send'); return; }
        if (recovered(evs)) { report.note('P: INCONCLUSIVE, the agent streamed a tool spiral, so the SDK reconnected and resent the turn'); return; }
        if (calls < 5) { report.note('P: INCONCLUSIVE, the agent did not call the tool in every reply, or the spoken command was not heard'); return; }
        // Limit 2. Two app sends run. The spoken command would be run 3, and it runs because voice starts the count over.
        // The next app send is run 2, and the last one is stopped as run 3.
        report.check(`P: the spoken command ran although the count was at the limit (${runs} runs)`, runs === 4, { runs });
        report.check('P: only the last app send was stopped, as the 3rd run since the user spoke', JSON.stringify(stops) === '[3]', { stops });
      };
    },
  },
  Q: {
    name: 'spoken "Next slide." three times, while the handler answers every call with narration text',
    harness: { repeatLimit: 2 },
    speech: [LEAD_S + 10, 'Next slide.', 35, 'Next slide.', 35, 'Next slide.', 240],
    async run(/** @type {import('playwright').Page} */ page) {
      await ev(page, 'testOnToolSpeak', { name: NEXT, text: 'Say one short sentence about this slide.', delayMs: 0 });
      await connectAndWaitOpening(page, 'Q');
      await sleep((LEAD_S + 10 + 3 * 40 + 20) * 1000);
      return async (/** @type {Ev[]} */ evs) => {
        const app = evs.filter((e) => e.type === 'app:send').map((e) => e.detail.gesture);
        const runs = dispatched(evs, NEXT).length;
        const stops = evs.filter((e) => e.type === 'toolCallStopped').map((e) => e.detail.count);
        const sv = serverView(evs);
        report.note('Q: sends', { app, replies: sv.starts.map((st) => st.id.replace(/^[^-]+-/, '')), runs, stops });
        if (app.some((g) => g !== false)) { report.note('Q: INCONCLUSIVE, the browser reported a user gesture for a send the handler made'); return; }
        if (recovered(evs)) { report.note('Q: INCONCLUSIVE, the agent streamed a tool spiral, so the SDK reconnected and resent the turn'); return; }
        if (runs + stops.length < 3) { report.note('Q: INCONCLUSIVE, the agent did not call the tool for every spoken command, or a command was not heard'); return; }
        report.check(`Q: every spoken command ran (${runs} runs)`, runs >= 3, { runs });
        report.check('Q: nothing was stopped', stops.length === 0, { stops });
      };
    },
  },
  S: {
    name: 'the same command five times from a timer, marked fromUser',
    harness: { repeatLimit: 2 },
    async run(/** @type {import('playwright').Page} */ page) {
      await ev(page, 'testOnTool', NEXT);
      await connectAndWaitOpening(page, 'S');
      await ev(page, 'testSendSeries', { texts: Array(5).fill('Next slide.'), firstDelayMs: 9000, gapMs: 9000, fromUser: true });
      await sleep(9000 + 5 * 9000 + 6000);
      return async (/** @type {Ev[]} */ evs) => {
        const app = evs.filter((e) => e.type === 'app:send').map((e) => e.detail.gesture);
        const runs = dispatched(evs, NEXT).length;
        const stops = evs.filter((e) => e.type === 'toolCallStopped').map((e) => e.detail.count);
        const calls = repliesCalling(serverView(evs), NEXT).length;
        report.note('S: sends', { app, runs, stops, repliesThatCalledIt: calls });
        if (app.some((g) => g !== false)) { report.note('S: INCONCLUSIVE, the browser reported a user gesture for a timer send'); return; }
        if (recovered(evs)) { report.note('S: INCONCLUSIVE, the agent streamed a tool spiral, so the SDK reconnected and resent the turn'); return; }
        if (calls < 5) { report.note('S: INCONCLUSIVE, the agent did not call the tool in every reply'); return; }
        report.check(`S: all five sends ran (${runs} runs), with the limit at 2`, runs === 5, { runs });
        report.check('S: nothing was stopped', stops.length === 0, { stops });
      };
    },
  },
  R: {
    name: 'a spoken command again, over the avatar\'s long answer to the first one',
    speech: [LEAD_S, 'Next slide, and then tell me a long story about the ocean.', 7, 'Next slide.', 240],
    async run(/** @type {import('playwright').Page} */ page) {
      await ev(page, 'testOnTool', NEXT);
      await connectAndWaitOpening(page, 'R');
      await sleep((LEAD_S + 45) * 1000);
      return async (/** @type {Ev[]} */ evs) => {
        const sv = serverView(evs);
        const cut = evs.filter((e) => e.type === 'socket:in' && e.detail?.ev === 'agentInterrupted').length;
        const turns = evs.filter((e) => e.type === 'turnStart').map((e) => ({ sdk: e.detail.isNewTurn, server: e.detail.serverIsNewTurn }));
        report.note('R: a command spoken over the reply (informational)', {
          interruptions: cut, replies: sv.starts.map((st) => ({ words: st.id.replace(/^[^-]+-/, ''), serverIsNewTurn: st.isNewTurn })),
          turns, repliesThatCalledIt: repliesCalling(sv, NEXT).length, runs: dispatched(evs, NEXT).length,
        });
      };
    },
  },
  T: {
    name: 'spoken "Next slide." four times, each one over the avatar\'s answer to the one before',
    speech: [LEAD_S, 'Next slide.', 2.4, 'Next slide.', 2.4, 'Next slide.', 2.4, 'Next slide.', 240],
    async run(/** @type {import('playwright').Page} */ page) {
      await ev(page, 'testOnTool', NEXT);
      await connectAndWaitOpening(page, 'T');
      await sleep((LEAD_S + 40) * 1000);
      return async (/** @type {Ev[]} */ evs) => {
        const sv = serverView(evs);
        const cut = evs.filter((e) => e.type === 'socket:in' && e.detail?.ev === 'agentInterrupted').length;
        const calls = repliesCalling(sv, NEXT).length;
        const runs = dispatched(evs, NEXT).length;
        report.note('T: commands spoken over the reply', {
          interruptions: cut, replies: sv.starts.map((st) => ({ words: st.id.replace(/^[^-]+-/, ''), serverIsNewTurn: st.isNewTurn })),
          sdkIsNewTurn: evs.filter((e) => e.type === 'turnStart').map((e) => e.detail.isNewTurn), repliesThatCalledIt: calls, runs,
        });
        if (recovered(evs)) { report.note('T: INCONCLUSIVE, the agent streamed a tool spiral, so the SDK reconnected and resent the turn'); return; }
        if (cut === 0 || calls < 2) { report.note('T: INCONCLUSIVE, no command landed over the avatar\'s answer, or the agent did not call the tool for it'); return; }
        report.check(`T: every reply that called the tool ran it (${runs} of ${calls})`, runs === calls, { runs, calls });
      };
    },
  },
  U: {
    name: 'spoken "Next slide." twice in a row, the second before the avatar answers the first',
    speech: [LEAD_S, 'Next slide.', 1.1, 'Next slide.', 240],
    async run(/** @type {import('playwright').Page} */ page) {
      await ev(page, 'testOnTool', NEXT);
      await connectAndWaitOpening(page, 'U');
      await sleep((LEAD_S + 25) * 1000);
      return async (/** @type {Ev[]} */ evs) => {
        const sv = serverView(evs);
        const words = sv.starts.map((st) => spokenWords(st.id));
        const calls = repliesCalling(sv, NEXT).length;
        const runs = dispatched(evs, NEXT).length;
        report.note('U: a command said again before the answer', {
          replies: sv.starts.map((st) => ({ words: st.id.replace(/^[^-]+-/, ''), serverIsNewTurn: st.isNewTurn })),
          sdkIsNewTurn: evs.filter((e) => e.type === 'turnStart').map((e) => e.detail.isNewTurn), repliesThatCalledIt: calls, runs,
        });
        if (recovered(evs)) { report.note('U: INCONCLUSIVE, the agent streamed a tool spiral, so the SDK reconnected and resent the turn'); return; }
        // The case under test: a reply that answers the words of the one before with the same words added once more.
        const handedBack = words.some((w, i) => i > 0 && words[i - 1] && w === words[i - 1] + words[i - 1]);
        if (!handedBack || calls < 2) { report.note('U: INCONCLUSIVE, the server did not hand the two commands back as one reply, or the agent did not call the tool in both replies'); return; }
        report.check(`U: every reply that called the tool ran it (${runs} of ${calls})`, runs === calls, { runs, calls });
      };
    },
  },
  M: {
    name: 'chat transport: a tool handler that answers every call with a later sendText()',
    harness: { mode: 'chat', repeatLimit: 3 },
    async run(/** @type {import('playwright').Page} */ page) {
      await ev(page, 'testOnToolSpeak', { name: NEXT, text: 'Next slide.', delayMs: 9000 });
      const c = await ev(page, 'testConnect');
      report.check('M: connect() resolved', c.ok, c.ok ? undefined : c);
      await ev(page, 'testSendText', 'Next slide.');
      const stopped = await ev(page, 'testWaitForEvent', { type: 'toolCallStopped', timeoutMs: 180000 });
      await sleep(14000);   // nothing may follow
      return async (/** @type {Ev[]} */ evs) => judgeLoop('M', evs, { stopped, limit: 3 });
    },
  },
  A: {
    name: 'typed "Next slide." three times',
    async run(/** @type {import('playwright').Page} */ page) {
      await ev(page, 'testOnTool', NEXT);
      await ev(page, 'testRenderer');
      await connectAndWaitOpening(page, 'A');
      await typeCommands(page, ['Next slide.', 'Next slide.', 'Next slide.']);
      return async (/** @type {Ev[]} */ evs) => judgeDispatches('A', evs, NEXT, { expectRequests: 3 });
    },
  },
  B: {
    name: 'typed slide 2, slide 3, slide 2',
    async run(page) {
      await ev(page, 'testOnTool', GOTO);
      await connectAndWaitOpening(page, 'B');
      await typeCommands(page, ['Go to slide 2.', 'Go to slide 3.', 'Go to slide 2.']);
      return async (evs) => judgeDispatches('B', evs, GOTO, { expectRequests: 3 });
    },
  },
  C: {
    name: 'spoken "Next slide." twice',
    speech: [LEAD_S, 'Next slide.', 30, 'Next slide.', 240],
    async run(page) {
      await ev(page, 'testOnTool', NEXT);
      await connectAndWaitOpening(page, 'C');
      await waitFor(page, (e) => all(e, 'socket:in', (d) => d?.ev === 'agent_end_turn').length >= 2, (LEAD_S + 90) * 1000, 'two spoken commands answered');
      await settle(page, 2, { quietMs: 4000 });
      return async (evs) => judgeDispatches('C', evs, NEXT, { expectRequests: 2 });
    },
  },
  D: {
    name: 'one spoken command that arrives in parts',
    speech: [LEAD_S, 'Okay, so I have been looking at these slides for a while now and I think we have covered enough of this part', 2.2, 'so please move on and show me the next slide now', 240],
    async run(page) {
      await ev(page, 'testOnTool', NEXT);
      await connectAndWaitOpening(page, 'D');
      await waitFor(page, (e) => all(e, 'socket:in', (d) => d?.ev === 'agent_end_turn').length >= 1, (LEAD_S + 90) * 1000, 'the spoken command answered');
      await settle(page, 1, { quietMs: 6000 });
      return async (evs) => judgeDispatches('D', evs, NEXT);
    },
  },
  E1: doubleSend(300),
  E2: doubleSend(900),
  E3: doubleSend(1500),
  F: {
    name: 'typed "Next slide." twelve times',
    async run(page) {
      await ev(page, 'testOnTool', NEXT);
      await ev(page, 'testRenderer');
      await connectAndWaitOpening(page, 'F');
      await typeCommands(page, Array.from({ length: 12 }, () => 'Next slide.'));
      return async (evs) => {
        judgeDispatches('F', evs, NEXT, { expectRequests: 12 });
        const spirals = evs.filter((e) => e.type === 'toolSpiralDetected').length;
        const sv = serverView(evs);
        const raw = new Map();
        for (const f of sv.fr) if (f.ev === 'agent_raw_text' && f.d.dt === 'tool') raw.set(String(f.id), (raw.get(String(f.id)) ?? 0) + 1);
        const worst = Math.max(0, ...raw.values());
        const limit = 10;   // the SDK's default toolSpiralLimit: raw tool segments in ONE reply
        report.note('F: raw tool segments per reply', [...raw.values()]);
        report.check(`F: toolSpiralDetected fires only when one reply streamed ${limit}+ tool segments (worst reply: ${worst}, events: ${spirals})`, (worst >= limit) === (spirals > 0), { worst, spirals });
      };
    },
  },
  G: {
    name: 'Presenter with oneNavPerTurn: slides 2, 3, 4',
    async run(page) {
      await ev(page, 'testPresenter', { toolCallName: GOTO, oneNavPerTurn: true });
      await ev(page, 'testOnTool', GOTO);
      await connectAndWaitOpening(page, 'G');
      await typeCommands(page, ['Go to slide 2.', 'Go to slide 3.', 'Go to slide 4.']);
      return async (evs) => {
        const sv = serverView(evs);
        const reqs = requestsOf(evs, sv);
        const withCall = requestsCalling(reqs, GOTO);
        const moved = evs.filter((e) => e.type === 'presenter:slide').length;
        if (!recovered(evs)) report.check('G: the SDK sees 3 separate requests', reqs.length === 3, { requests: reqs.length });
        report.note('G: presenter', { requestsThatCalledIt: withCall, extraCallsInsideARequest: extraCalls(reqs, GOTO), slideChanges: moved, dispatched: dispatched(evs, GOTO).length });
        if (withCall === 0) { report.note('G: INCONCLUSIVE, the agent never called the tool'); return; }
        // oneNavPerTurn lets the first call of a request decide. A first call to the slide already shown moves nothing and uses up the slot.
        let shown = 1; let firstCallMoves = 0;
        for (const g of reqs) {
          const first = [...(g.calls.get(GOTO) ?? [])][0];
          if (first === undefined) continue;
          const n = Number(JSON.parse(first.slice(first.indexOf(':') + 1)).slide_num);
          if (n !== shown) { firstCallMoves++; shown = n; }
        }
        report.check(`G: every request whose first call changes the slide moves it (${firstCallMoves} expected at least, ${moved} moves, ${groupedCalls(reqs, GOTO)} distinct calls at most)`, moved >= firstCallMoves && moved <= groupedCalls(reqs, GOTO), { firstCallMoves, moved });
      };
    },
  },
  H: {
    name: 'SiteNavigator: Alpha, Beta, Alpha',
    async run(page) {
      await ev(page, 'testSiteNav', { manifest: MANIFEST, toolCallName: NAV });
      await ev(page, 'testOnTool', NAV);
      await connectAndWaitOpening(page, 'H');
      await typeCommands(page, ['Show me the Alpha page.', 'Show me the Beta page.', 'Show me the Alpha page.']);
      return async (evs) => {
        const sv = serverView(evs);
        const reqs = requestsOf(evs, sv);
        const withCall = requestsCalling(reqs, NAV);
        const extra = extraCalls(reqs, NAV);
        const navs = evs.filter((e) => e.type === 'sitenav:navigate').length;
        const dropped = evs.filter((e) => e.type === 'sitenav:info' && e.detail.reason === 'once_per_turn').length;
        if (!recovered(evs)) report.check('H: the SDK sees 3 separate requests', reqs.length === 3, { requests: reqs.length });
        report.note('H: sitenav', { requestsThatCalledIt: withCall, extraCallsInsideARequest: extra, navigations: navs, droppedOncePerTurn: dropped, dispatched: dispatched(evs, NAV).length, serverIsNewTurn: sv.starts.map((s) => s.isNewTurn) });
        if (withCall === 0) { report.note('H: INCONCLUSIVE, the agent never called the tool'); return; }
        report.check(`H: every request navigates once (${withCall} requests called the tool, ${navs} navigations)`, navs === withCall, { withCall, navs, dropped });
        report.check(`H: a drop as once_per_turn happens only for a second call inside one request (${extra} such calls, ${dropped} drops)`, dropped === extra, { extra, dropped });
      };
    },
  },
};

/** One continuous request, about twenty seconds long, in each language the agent can be forced into. */
const REQUEST = {
  en: 'I would like to know in a few words what kinds of things you can do for me today, for example moving through the slides or taking me to a page, and then I would also like you to explain how you decide which one to use when I ask for something, step by step and in order',
  es: 'Me gustaría saber en pocas palabras qué cosas puedes hacer por mí hoy, por ejemplo moverte por las diapositivas o llevarme a una página, y después también quiero que me expliques cómo decides cuál usar cuando te pido algo, paso a paso y en orden',
  he: 'אני רוצה לדעת בכמה מילים אילו דברים אתה יכול לעשות בשבילי היום, למשל לעבור בין השקופיות או לקחת אותי לדף, ואחר כך אני רוצה שתסביר לי איך אתה מחליט במה להשתמש כשאני מבקש משהו, צעד אחר צעד ובסדר',
  de: 'Ich möchte in wenigen Worten wissen, was du heute für mich tun kannst, zum Beispiel durch die Folien gehen oder mich auf eine Seite bringen, und danach möchte ich auch, dass du erklärst, wie du entscheidest, was du benutzt, wenn ich etwas verlange, Schritt für Schritt und der Reihe nach',
  fr: "Je voudrais savoir en quelques mots ce que tu peux faire pour moi aujourd'hui, par exemple parcourir les diapositives ou m'emmener sur une page, et ensuite je voudrais aussi que tu m'expliques comment tu décides lequel utiliser quand je te demande quelque chose, étape par étape et dans l'ordre",
};

/**
 * One spoken request with no pause, at a given speaking rate, voice and language, about twenty seconds long. The server may split it
 * into several starts, and may flag some of them new. The safety property: the SDK adds no split of its own, so its count of
 * requests is the first reply plus the starts the server itself flagged new. Also records how long the previous reply had been quiet
 * when each part arrived, which is the margin the quiet window has.
 * @param {string} id @param {number} rate @param {{voice?: string, language?: keyof typeof REQUEST}} [opt]
 */
function continuousSpeech(id, rate, opt = {}) {
  const language = opt.language ?? 'en';
  return {
    name: `one continuous spoken request: ${opt.voice ?? 'default voice'}, ${language}, ${rate} words per minute`,
    language: language === 'en' ? undefined : language,
    speech: [LEAD_S, { say: REQUEST[language], rate, voice: opt.voice }, 240],
    async run(/** @type {import('playwright').Page} */ page) {
      await ev(page, 'testOnTool', NEXT);
      await connectAndWaitOpening(page, id);
      await waitFor(page, (e) => all(e, 'socket:in', (d) => d?.ev === 'agent_start_speech').length >= 1, (LEAD_S + 90) * 1000, 'the spoken request answered');
      // Wait longer than the quiet window itself: a part that arrives late must still be seen, and a gap over the window must show as a split.
      await settle(page, 1, { quietMs: TURN_QUIET_MS + 4000, timeoutMs: 200000 });
      return async (/** @type {Ev[]} */ evs) => {
        const sv = serverView(evs);
        const sdk = evs.filter((e) => e.type === 'turnStart').map((e) => ({ id: String(e.detail.speechId), isNew: e.detail.isNewTurn, server: e.detail.serverIsNewTurn }));
        const expected = sdk.filter((s, i) => i === 0 || s.server === true).length;
        const sdkNew = sdk.filter((s) => s.isNew).length;
        // The quiet gap before each start: the last frame that carried the previous reply's id.
        const gaps = sv.starts.slice(1).map((st, i) => {
          const prev = sv.starts[i];
          const last = Math.max(prev.at, ...sv.fr.filter((f) => String(f.id) === prev.id && f.t - sv.t0 <= st.at).map((f) => f.t - sv.t0));
          return st.at - last;
        });
        // A reply that played to its end before a later start: a new request there is by design.
        let interrupted = false; let seenStart = false; let playedOut = false;
        const lastStartAt = sv.starts[sv.starts.length - 1]?.at ?? 0;
        for (const f of sv.fr) {
          if (f.ev === 'agent_start_speech') { seenStart = true; interrupted = false; }
          else if (f.ev === 'agentInterrupted') interrupted = true;
          else if (f.ev === 'stvFinishedTalking' && seenStart && !interrupted && f.t - sv.t0 < lastStartAt) playedOut = true;
        }
        report.note(`${id}: parts`, { starts: sv.starts.length, serverIsNewTurn: sdk.map((s) => s.server), sdkIsNewTurn: sdk.map((s) => s.isNew), quietBeforeEachPartMs: gaps, quietWindowMs: TURN_QUIET_MS });
        if (sv.starts.length < 2) { report.note(`${id}: INCONCLUSIVE, the server answered the request in one piece`); return; }
        if (playedOut) { report.note(`${id}: INCONCLUSIVE, a reply played out between the parts, so a new request there is by design`); return; }
        report.check(`${id}: the SDK adds no split of its own to continuous speech (${sdkNew} requests, ${expected} flagged by the server)`, sdkNew === expected, { sdkNew, expected });
        report.check(`${id}: the longest quiet before a part (${Math.max(0, ...gaps)} ms) leaves at least a third of the ${TURN_QUIET_MS} ms window spare`, Math.max(0, ...gaps) <= TURN_QUIET_MS * 2 / 3, { gaps });
      };
    },
  };
}
SCENARIOS.L1 = continuousSpeech('L1', 175);
SCENARIOS.L2 = continuousSpeech('L2', 110);
SCENARIOS.L3 = continuousSpeech('L3', 260);
SCENARIOS.L4 = continuousSpeech('L4', 85);
SCENARIOS.L5 = continuousSpeech('L5', 175, { voice: 'Daniel' });
SCENARIOS.L6 = continuousSpeech('L6', 140, { voice: 'Karen' });
SCENARIOS.L7 = continuousSpeech('L7', 200, { voice: 'Rishi' });
SCENARIOS.L8 = continuousSpeech('L8', 175, { voice: 'Paulina', language: 'es' });
SCENARIOS.L9 = continuousSpeech('L9', 175, { voice: 'Carmit', language: 'he' });
SCENARIOS.L10 = continuousSpeech('L10', 175, { voice: 'Anna', language: 'de' });
SCENARIOS.L11 = continuousSpeech('L11', 175, { voice: 'Thomas', language: 'fr' });

/**
 * A long session: many typed requests on one connection. What the turn state machines remember must stay bounded, every
 * request must be seen and its call dispatched, and nothing may throw.
 * @param {number} count
 */
function soak(count) {
  return {
    name: `${count} typed requests on one connection`,
    harness: { repeatLimit: count },   // the soak sends one command over and over by design
    async run(/** @type {import('playwright').Page} */ page) {
      await ev(page, 'testOnTool', NEXT);
      await ev(page, 'testOnTool', GOTO);
      await connectAndWaitOpening(page, 'K');
      const before = await ev(page, 'testTurnState');
      for (let i = 0; i < count; i++) {
        const starts = (await framesNow(page)).filter((e) => e.type === 'turnStart').length;
        await sleep(300);
        await ev(page, 'testSpeak', i % 2 ? `Go to slide ${2 + (i % 7)}.` : 'Next slide.');
        await waitFor(page, (e) => e.filter((x) => x.type === 'turnStart').length > starts && all(e, 'socket:in', (d) => d?.ev === 'agent_end_turn').length >= starts + 1, 60000, `reply ${i + 1} to end`);
      }
      await settle(page, count, { quietMs: 4000, timeoutMs: 60000 });
      const after = await ev(page, 'testTurnState');
      return async (/** @type {Ev[]} */ evs) => {
        const sv = serverView(evs);
        const reqs = requestsOf(evs, sv);
        const asked = evs.filter((e) => e.type === 'speak:call').length;
        const sent = evs.filter((e) => e.type === 'socket:out' && e.detail?.ev === 'onTextEntered' && e.detail.text).length;
        report.note('K: state', { asked, sent, replies: sv.starts.length, requests: reqs.length, before, after });
        report.check(`K: every one of the ${count} requests was sent and answered (${asked} asked, ${sent} sent, ${sv.starts.length} replies)`, asked === count && sent >= count && sv.starts.length >= count, { asked, sent, replies: sv.starts.length });
        report.check(`K: the SDK saw at least ${count} requests (${reqs.length}; more only when it sent its own spiral recovery)`, reqs.length >= count && (reqs.length === count || recovered(evs)), { requests: reqs.length });
        const expected = groupedCalls(reqs, NEXT) + groupedCalls(reqs, GOTO);
        const got = dispatched(evs, NEXT).length + dispatched(evs, GOTO).length;
        report.check(`K: every request's distinct calls were dispatched once (${expected} expected, ${got} dispatched)`, got === expected, { expected, got });
        report.check('K: the monitor remembers at most 64 replaced replies', after.retired <= 64, { retired: after.retired });
        report.check('K: the per-request dedupe holds only the calls of the current request', after.firedToolCalls <= 30, { firedToolCalls: after.firedToolCalls });
        report.check('K: the repeat guard remembers at most 32 calls', after.repeatCalls <= 32, { repeatCalls: after.repeatCalls });
        report.check('K: the boundary keeps a fixed number of fields, and the monitor one reply', after.boundaryFields === before.boundaryFields && (after.replyIds ?? 0) <= 1, { before: before.boundaryFields, after: after.boundaryFields, replyIds: after.replyIds });
      };
    },
  };
}
SCENARIOS.K = soak(Number(args.soak) || 40);

for (const [id, sc] of Object.entries(SCENARIOS)) {
  if (ONLY && !ONLY.has(id)) continue;
  console.log(`\n== ${id}: ${sc.name}`);
  const t0 = Date.now();
  const before = report.checks.length;
  /** @type {string[]} */ const pageErrors = [];
  const wav = BROWSER === 'chromium' ? buildSpeech(/** @type {any} */ (sc).speech ?? [LEAD_S, 30]) : '';
  const spoken = /** @type {any} */ (sc).speech !== undefined;
  if (spoken && BROWSER !== 'chromium') { report.note(`${id}: skipped, a spoken scenario plays recorded speech into Chromium's fake microphone`); continue; }
  // A browser that fails to launch must not leave the test agent behind.
  const browser = await undoOnThrow(() => (BROWSER === 'chromium' ? launchWithSpeech(wav, { headed: HEADED }) : launchBrowser({ browser: BROWSER, headed: HEADED })), async () => { server.close(); await cleanup(); });
  if (BROWSER === 'firefox') await warmFirefoxMedia(browser);
  const context = await browser.newContext(contextOptions());
  let evs = /** @type {Ev[]} */ ([]);
  let error = null;
  try {
    if (/** @type {any} */ (sc).language) await kaltura.setForcedLanguage({ configId: ids.configId, agentId: ids.agentId, language: /** @type {any} */ (sc).language }, admin.ks);
    const page = await openHarness(context, origin, { mode: 'avatar', .../** @type {any} */ (sc).harness }, { pageErrors, pages: [], network: [] });
    const judge = await sc.run(page);
    evs = await framesNow(page);
    await ev(page, 'testDisconnect').catch(() => {});
    await judge(evs);
    if (/** @type {any} */ (sc).harness?.mode !== 'chat') {   // a chat turn has no socket frames
      judgeSilence(id, evs);
      report.note(`${id}: timeline`, timeline(serverView(evs)));
    }
  } catch (err) {
    error = String(/** @type {any} */ (err)?.message || err);
    report.check(`${id}: completed`, false, { error, pageErrors: pageErrors.slice(0, 5) });
    const page = context.pages()[0];
    if (page && !page.isClosed()) { try { evs = await framesNow(page); } catch { /* gone */ } }
  } finally {
    // Firefox logs its own advice about the number of ICE servers as console.error. It is a browser note about discovery time, not an error.
    const real = pageErrors.filter((m) => !/WebRTC: Using five or more STUN\/TURN servers/.test(m));
    report.check(`${id}: no page errors`, real.length === 0, real.slice(0, 3));
    const ok = report.checks.slice(before).every((c) => c.ok);
    if ((!ok || args['dump-events']) && evs.length) {
      const file = resolve(outDir, `${runId}-${id}-events.json`);
      writeFileSync(file, redact(JSON.stringify(evs, null, 1)));
      console.log(`[events] ${id}: ${file}`);
    }
    if (typeof args['save-fixtures'] === 'string' && evs.length) saveFixture(String(args['save-fixtures']), id, sc.name, evs);
    report.data.scenarios.push({ id, name: sc.name, ok, checks: report.checks.length - before, ms: Date.now() - t0, error });
    await context.close();
    await browser.close().catch(() => {});
    if (/** @type {any} */ (sc).language) await kaltura.setForcedLanguage({ configId: ids.configId, agentId: ids.agentId, language: null }, admin.ks).catch(() => {});
  }
}

/**
 * Write the frames the SDK acts on, with times relative to the first frame, as a golden fixture for
 * test/e2e/turn-state-replay.test.js: event names, speech ids, `isNewTurn`, the user's words, tool segments, and the SDK's own sends.
 */
function saveFixture(/** @type {string} */ dir, /** @type {string} */ id, /** @type {string} */ name, /** @type {Ev[]} */ evs) {
  mkdirSync(dir, { recursive: true });
  const KEEP = new Set(['userStartedTalking', 'agent_start_speech', 'agent_end_turn', 'generatingSpeech', 'agentTurnToTalk', 'stvStartedTalking', 'stvFinishedGenerating', 'stvFinishedTalking', 'agentInterrupted']);
  const first = evs.find((e) => e.type === 'socket:in')?.t ?? 0;
  const steps = [];
  for (const e of evs) {
    if (e.type === 'socket:in' && KEEP.has(e.detail.ev)) {
      const d = e.detail;
      steps.push({ t: e.t - first, in: d.ev, ...(d.speechId !== undefined && { speechId: d.speechId }), ...(d.isNewTurn !== undefined && { isNewTurn: d.isNewTurn }), ...(d.userTranscription !== undefined && { userTranscription: d.userTranscription }) });
    } else if (e.type === 'socket:in' && e.detail.ev === 'agent_raw_text' && e.detail.dt === 'tool') {
      steps.push({ t: e.t - first, in: 'agent_raw_text', speechId: e.detail.speechId, tool: e.detail.dc });
    } else if (e.type === 'speak:call') steps.push({ t: e.t - first, do: 'speak', text: e.detail.text });
  }
  writeFileSync(join(dir, `${id.toLowerCase()}.json`), `${JSON.stringify({ scenario: id, name, capturedFrom: 'live-verify-turn-state.mjs', tools: { next: NEXT, goto: GOTO, nav: NAV }, steps }, null, 1)}\n`);
}

server.close();
await cleanup();
if (!args.keep) {
  const gone = await verifyDeleted(kaltura, admin.ks, ids);
  report.check('cleanup: agent, avatar and intellect deleted', Object.values(gone).every((s) => s === 'deleted'), gone);
}

const md = [
  `# turn state - ${target.name} - ${report.meta.startedAt}`,
  '',
  mdTable(['id', 'scenario', 'result', 'checks', 'ms', 'error'], report.data.scenarios.map((s) => [s.id, s.name, s.ok ? 'ok' : 'FAIL', s.checks, s.ms, s.error ?? ''])),
  '',
  '## Checks',
  '',
  mdTable(['result', 'check', 'detail'], report.checks.map((c) => [c.ok ? 'ok' : 'FAIL', c.name, c.detail === undefined ? '' : JSON.stringify(c.detail)])),
  '',
].join('\n');
report.write(outDir, md);
const failed = report.data.scenarios.filter((s) => !s.ok).map((s) => s.id);
console.log(`\n${report.data.scenarios.length} scenarios, ${failed.length ? `FAILED: ${failed.join(', ')}` : 'all ok'}`);
process.exit(report.failed ? 1 : 0);
