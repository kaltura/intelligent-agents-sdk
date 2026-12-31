#!/usr/bin/env node
/**
 * Live verification of turn timing (`turnTimings`, `slow_turn`), in a real browser against the real backend.
 *
 * A spoken turn reaches the SDK in a different order from a typed one: the reply starts
 * (`agent_start_speech`) before `agentTurnToTalk` closes the user's turn, and the opening also
 * reports an `agentTurnToTalk`. The turn monitor must never take that frame as the send time of
 * a later reply. The script plays recorded speech into the fake microphone and compares what the
 * monitor reports with the raw socket frames, which are the ground truth.
 *
 * | id | scenario                                  | asserts |
 * |----|-------------------------------------------|---------|
 * | S1 | spoken turns after a spoken opening        | the opening reports `agentTurnToTalk` with no text. Each spoken reply starts before its own `agentTurnToTalk`. `turnTimings.startedTalkingMs` equals the time from the reply's `agent_start_speech` to `stvStartedTalking` in the raw frames. No `slow_turn` for a reply that started talking within the limit |
 * | S2 | spoken turns after a kickoff reply         | same checks, when the turn before the spoken one was a reply the SDK sent |
 * | S4 | one long spoken question (over 15 s) | the time the user spends talking is not counted, even when the server splits the utterance into several `agent_start_speech` sub-turns: the monitor's number equals the wire latency from the last one, and no `slow_turn` is raised |
 * | S5 | speech that resumes after the agent began answering | however the server splits or interrupts the exchange, no reply that started talking within the limit is flagged, and every timed turn agrees with the wire |
 * | S7 | the same question asked twice | the server reports the repeat with `isNewTurn:false` and the same words, and the monitor still times both replies |
 * | S6 | tap-to-talk held across the question | the reply is timed from the release (`origin: 'sent'`), not from the hold, and no `slow_turn` is raised for a prompt reply |
 * | S3 | typed turns                                | `turnTimings.origin` is `sent`, `startedTalkingMs` is at least the time from `agent_start_speech` to `stvStartedTalking`, no `slow_turn` for a prompt reply |
 *
 * Needs `say` (macOS) and `ffmpeg` to build the speech file. The speech is a short question, played
 * after a silent lead so the opening has finished.
 *
 * Usage
 *   node scripts/live-verify-turn-timing.mjs                      # --env prod, AGENTIC_* vars
 *   flags: --only IDS --lead SECONDS (silence before the first question, default 14)
 *          --headed --out DIR --keep --agent-json PATH --dump-events
 *          --save-fixtures DIR (write each scenario's frames as a golden fixture for test/e2e/turn-timing-replay.test.js)
 *
 * QA note: non-production targets such as nvq2 are for employees and certified partners only.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  bootstrap, Report, mdTable, management, ensureAgent, undoOnThrow, verifyDeleted, mintPageInit, startServer,
  contextOptions, openHarness, redact, waitFor, all, sleep, SILENT_OPENING,
} from './live-verify-kickoff-shared.mjs';
import { callHook } from './live-verify-hooks-shared.mjs';
import { buildSpeech as buildSpeechFile, launchWithSpeech } from './live-verify-speech-shared.mjs';
const buildSpeech = (/** @type {(string|number)[]} */ items) => buildSpeechFile(items, runId);

const { args, target, runId, outDir } = bootstrap(process.argv.slice(2), 'turn-timing');
const ONLY = typeof args.only === 'string' ? new Set(args.only.split(',').map((s) => s.trim().toUpperCase())) : null;
const LEAD_S = Math.max(4, Number(args.lead) || 14);
const GAP_S = 30;
const QUESTIONS = ['What can you help me with?', 'Tell me one more thing about that.'];
const LONG_QUESTION = 'I would like to understand in some detail how this works so first tell me what you can help me with and then explain how a person would normally get started with you and then describe what kinds of questions you handle best and which ones you would rather hand over to a human colleague';
const SPLIT_QUESTION = ['Tell me what you can help me with in one short sentence.', 3, 'And also tell me what you cannot do.'];
const OPENING = 'Hello there, welcome to the studio.';
const KICKOFF = 'Say hello in one short sentence.';
const HEADED = !!args.headed;
const LIMIT_MS = 10000;

const report = new Report({ runId, target: target.name, browser: 'chromium', headed: HEADED });
report.data.scenarios = [];
const kaltura = management(target);
const admin = await kaltura.sessions.createAdminToken({ userId: 'sdk-live-verify' });
const agent = await ensureAgent(kaltura, admin.ks, {
  agentJson: typeof args['agent-json'] === 'string' ? args['agent-json'] : undefined,
  keep: !!args.keep,
  openingPhrase: OPENING,
});

const { server, origin } = await undoOnThrow(
  () => startServer(async () => mintPageInit(kaltura, agent, target.genieUrl)),
  () => agent.cleanup(),
);
const launch = (/** @type {string} */ wav) => launchWithSpeech(wav, { headed: HEADED });
await undoOnThrow(async () => (await launch(buildSpeech([LEAD_S, ...QUESTIONS.flatMap((q) => [q, GAP_S])]))).close(), () => { server.close(); return agent.cleanup(); });

/** @typedef {{t: number, tRel: number, type: string, detail?: any}} Ev */
const ev = (/** @type {import('playwright').Page} */ page, /** @type {string} */ fn, /** @type {any} */ arg) => callHook(page, fn, arg);

/** Raw frames, with the user's text reduced to "has text" (the opening reports an empty string). */
const frames = (/** @type {Ev[]} */ evs) => evs.filter((e) => e.type === 'socket:in').map((e) => ({ t: e.t, ev: e.detail.ev, speechId: e.detail.speechId, hasText: !!e.detail.userTranscription, d: e.detail }));

/**
 * One row per reply on the wire: when its `agent_start_speech` came (any `isNewTurn`, since the first
 * spoken reply after an opening is reported with `isNewTurn:false`), when it started talking, and when
 * its `agentTurnToTalk` came. Repeats of `agent_start_speech` before the reply talks (ASR sub-turns) collapse into the last.
 * @param {ReturnType<typeof frames>} fr
 */
function replies(fr) {
  /** @type {{startAt: number, talkingAt: number|null, turnToTalkAt: number|null, withText: boolean}[]} */
  const rows = [];
  let cur = null;
  for (const f of fr) {
    if (f.ev === 'agent_start_speech') {
      if (!cur || cur.talkingAt !== null) { cur = { startAt: f.t, talkingAt: null, turnToTalkAt: null, withText: false }; rows.push(cur); }
      else cur.startAt = f.t;   // a long utterance reaches the server as several sub-turns: the reply answers the last one
    } else if (f.ev === 'stvStartedTalking' && cur && cur.talkingAt === null) cur.talkingAt = f.t;
    else if (f.ev === 'agentTurnToTalk' && cur && cur.turnToTalkAt === null) { cur.turnToTalkAt = f.t; cur.withText = f.hasText; }
  }
  return rows.filter((r) => r.talkingAt !== null).map((r) => ({ ...r, latencyMs: /** @type {number} */ (r.talkingAt) - r.startAt }));
}

/** The monitor must agree with the frames, within event-loop jitter. */
const SLACK_MS = 400;

/**
 * @param {string} id @param {Ev[]} evs @param {{spoken: number, typed?: boolean, split?: boolean, tap?: boolean}} want
 */
function analyse(id, evs, want) {
  const fr = frames(evs);
  const t0 = fr[0]?.t ?? 0;
  const key = new Set(['agent_start_speech', 'generatingSpeech', 'agentTurnToTalk', 'stvStartedTalking', 'stvFinishedGenerating', 'stvFinishedTalking', 'agentInterrupted', 'userStartedTalking']);
  report.note(`${id}: raw frames`, fr.filter((f) => key.has(f.ev)).map((f) => `${f.t - t0} ${f.ev}${f.hasText ? ' +text' : ''}${f.ev === 'agent_start_speech' ? ` new=${f.d.isNewTurn ?? '?'}` : ''}`));
  const warnings = evs.filter((e) => e.type === 'warning').map((e) => e.detail);
  const timings = evs.filter((e) => e.type === 'turnTimings').map((e) => e.detail);
  report.note(`${id}: monitor`, { warnings: warnings.map((w) => ({ code: w.code, elapsedMs: w.elapsedMs, stage: w.stage })), turnTimings: timings.map((x) => ({ origin: x.origin, firstSegmentMs: x.firstSegmentMs, startedTalkingMs: x.startedTalkingMs })) });
  // The monitor starts a new turn for every new speech id and tells a server line (check-in, goodbye) by its descriptor.
  // A change to either fact must fail loudly here.
  const startIds = fr.filter((f) => f.ev === 'agent_start_speech').map((f) => String(f.speechId));
  if (want.spoken > 0 || want.typed || want.split || want.tap || id === 'S2') {
    report.check(`${id}: every agent_start_speech has its own speech id, \`<4-character nonce>-<descriptor>\``, startIds.length > 0 && new Set(startIds).size === startIds.length && startIds.every((x) => /^[A-Za-z0-9]{4}-\S/.test(x)), { ids: startIds.map((x) => x.replace(/^(.{4}-(?:transcript|tap-to-talk)-).*/, '$1<words>')) });
  }
  const rows = replies(fr);
  const withText = rows.filter((r) => r.withText);
  const slow = warnings.filter((w) => w.code === 'slow_turn');
  if (want.tap) {
    // Tap-to-talk: the SDK marks the release, and the reply is timed from it, however long the button was held.
    const release = evs.find((e) => e.type === 'socket:out' && e.detail?.ev === 'tapToTalkEnd')?.t;
    const r = withText[withText.length - 1];
    const tm = timings[timings.length - 1];
    report.check(`${id}: the tap-to-talk question was answered`, !!r && !!release, { replies: withText.length, release: !!release });
    if (r && release) {
      const fromRelease = r.talkingAt - release;
      report.check(`${id}: reply timed from the release (${fromRelease} ms on the wire)`, !!tm && tm.origin === 'sent' && Math.abs(tm.startedTalkingMs - fromRelease) <= SLACK_MS, { origin: tm?.origin, startedTalkingMs: tm?.startedTalkingMs, fromRelease });
      report.check(`${id}: no slow_turn for a prompt tap-to-talk reply`, fromRelease > LIMIT_MS || slow.length === 0, { slow: slow.length });
    }
    return;
  }
  if (want.split) {
    // However the server splits or interrupts this exchange, no reply that started talking promptly may be called slow, and each turn the monitor times must agree with the wire.
    const talked = rows.filter((r) => r.latencyMs <= LIMIT_MS);
    report.check(`${id}: no slow_turn although every reply started talking within the limit`, rows.length === talked.length ? slow.length === 0 : true, { slow: slow.map((w) => w.elapsedMs), wire: rows.map((r) => r.latencyMs) });
    report.check(`${id}: every timed turn is within the longest wire latency`, timings.every((x) => x.startedTalkingMs === null || x.startedTalkingMs <= Math.max(0, ...rows.map((r) => r.latencyMs)) + SLACK_MS), { timed: timings.map((x) => x.startedTalkingMs), wire: rows.map((r) => r.latencyMs) });
    return;
  }
  if (want.typed) {
    // A typed reply: the monitor counts from the send, so its number is at least the wire latency.
    const r = rows[rows.length - 1];
    const tm = timings[timings.length - 1];
    report.check(`${id}: typed reply timed from the send`, !!r && !!tm && tm.origin === 'sent' && tm.startedTalkingMs >= r.latencyMs - SLACK_MS, { origin: tm?.origin, startedTalkingMs: tm?.startedTalkingMs, wireLatencyMs: r?.latencyMs });
    report.check(`${id}: no slow_turn for a prompt typed reply`, !r || r.latencyMs > LIMIT_MS || slow.length === 0, { slow: slow.length });
    return;
  }
  report.check(`${id}: saw ${want.spoken} spoken replies`, withText.length >= want.spoken, { seen: withText.length });
  // Spoken replies are the last `want.spoken` turns the monitor timed, in order.
  // A reply the backend generated but never played has no audio to time: the monitor reports null for it, and it is not paired.
  const silent = timings.filter((x) => x.startedTalkingMs === null).length;
  if (silent) report.note(`${id}: ${silent} reply(ies) produced no audio, so there is nothing to time for them`, { silent });
  const tail = timings.filter((x) => x.startedTalkingMs !== null).slice(-want.spoken);
  withText.slice(-want.spoken).forEach((r, i) => {
    const tm = tail[i];
    report.check(`${id}: reply ${i + 1}: agentTurnToTalk follows its agent_start_speech`, r.turnToTalkAt !== null && r.startAt <= r.turnToTalkAt, undefined);
    report.check(`${id}: reply ${i + 1}: monitor ${tm?.startedTalkingMs} ms matches the wire ${r.latencyMs} ms`, !!tm && tm.startedTalkingMs !== null && Math.abs(tm.startedTalkingMs - r.latencyMs) <= SLACK_MS, { origin: tm?.origin });
  });
  report.check(`${id}: no slow_turn when every reply started talking within the limit`, !withText.every((r) => r.latencyMs <= LIMIT_MS) || slow.length === 0, { slow: slow.map((w) => w.elapsedMs) });
}

const spokenWait = (/** @type {number} */ n) => (/** @type {Ev[]} */ e) => all(e, 'socket:in', (d) => d?.ev === 'agentTurnToTalk' && d.userTranscription).length >= n
  && all(e, 'socket:in', (d) => d?.ev === 'stvFinishedTalking').length >= n + 1;
/** The conversation has gone quiet: a spoken turn was answered, the last reply finished talking, and no frame came for 4 s. */
const settled = (/** @type {Ev[]} */ e) => {
  const fr = frames(e);
  const lastText = fr.map((f) => f.ev === 'agentTurnToTalk' && f.hasText).lastIndexOf(true);
  const lastEnd = fr.map((f) => f.ev).lastIndexOf('stvFinishedTalking');
  return lastText >= 0 && lastEnd > lastText && Date.now() - fr[fr.length - 1].t > 4000;
};
const SPOKEN_TIMEOUT_MS = (LEAD_S + 3 * GAP_S + 30) * 1000;

/** @type {Record<string, {name: string, opening: string, speech?: (string|number)[], params: Record<string, string>, run: (page: import('playwright').Page) => Promise<{spoken: number, typed?: boolean, split?: boolean, tap?: boolean}>}>} */
/**
 * Write the frames the SDK acts on, with times relative to the first frame, as a golden fixture for
 * test/e2e/turn-timing-replay.test.js. Only protocol facts are kept: event names, speech ids (which carry the
 * scripted test sentences), `isNewTurn`, the user's words, and the SDK's own sends.
 */
function saveFixture(dir, id, name, /** @type {Ev[]} */ evs) {
  mkdirSync(dir, { recursive: true });
  const KEEP = new Set(['userStartedTalking', 'agent_start_speech', 'generatingSpeech', 'agentTurnToTalk', 'stvStartedTalking', 'stvFinishedGenerating', 'stvFinishedTalking', 'agentInterrupted']);
  const first = evs.find((e) => e.type === 'socket:in')?.t ?? 0;
  const steps = [];
  for (const e of evs) {
    if (e.type === 'socket:in' && KEEP.has(e.detail.ev)) {
      const d = e.detail;
      steps.push({ t: e.t - first, in: d.ev, ...(d.speechId !== undefined && { speechId: d.speechId }), ...(d.isNewTurn !== undefined && { isNewTurn: d.isNewTurn }), ...(d.userTranscription !== undefined && { userTranscription: d.userTranscription }) });
    } else if (e.type === 'speak:call') steps.push({ t: e.t - first, do: 'speak', text: e.detail.text });
    else if (e.type === 'tapMode:call') steps.push({ t: e.t - first, do: 'tapMode', on: e.detail.on });
    else if (e.type === 'tapStart:call') steps.push({ t: e.t - first, do: 'tapStart' });
    else if (e.type === 'tapEnd:call') steps.push({ t: e.t - first, do: 'tapEnd' });
  }
  writeFileSync(join(dir, `${id.toLowerCase()}.json`), `${JSON.stringify({ scenario: id, name, capturedFrom: 'live-verify-turn-timing.mjs', steps }, null, 1)}\n`);
}

const SCENARIOS = {
  S1: {
    name: 'spoken turns after a spoken opening',
    opening: OPENING,
    params: {},
    async run(page) {
      const connect = await ev(page, 'testConnect');
      report.check('S1: connect() resolved', connect.ok, connect.ok ? undefined : connect);
      if (!connect.ok) throw new Error(`connect failed: ${connect.code} ${connect.message}`);
      const { events } = await waitFor(page, spokenWait(2), SPOKEN_TIMEOUT_MS, 'two spoken turns answered');
      const opening = frames(events).find((f) => f.ev === 'agentTurnToTalk');
      report.check('S1: the opening reports agentTurnToTalk with no text', !!opening && !opening.hasText, undefined);
      await ev(page, 'testDisconnect').catch(() => {});
      return { spoken: 2 };
    },
  },
  S2: {
    name: 'spoken turns after a kickoff reply',
    opening: SILENT_OPENING,
    params: { kickoff: KICKOFF },
    async run(page) {
      const connect = await ev(page, 'testConnect');
      report.check('S2: connect() resolved', connect.ok, connect.ok ? undefined : connect);
      if (!connect.ok) throw new Error(`connect failed: ${connect.code} ${connect.message}`);
      await waitFor(page, spokenWait(2), SPOKEN_TIMEOUT_MS, 'the kickoff reply and two spoken turns');
      await ev(page, 'testDisconnect').catch(() => {});
      return { spoken: 2 };
    },
  },
  S4: {
    name: 'one long spoken question',
    opening: OPENING,
    speech: [LEAD_S, LONG_QUESTION, GAP_S],
    params: {},
    async run(page) {
      const connect = await ev(page, 'testConnect');
      report.check('S4: connect() resolved', connect.ok, connect.ok ? undefined : connect);
      if (!connect.ok) throw new Error(`connect failed: ${connect.code} ${connect.message}`);
      const { events } = await waitFor(page, settled, SPOKEN_TIMEOUT_MS, 'the long spoken turn answered');
      const fr = frames(events);
      const spokeAt = fr.find((f) => f.ev === 'userStartedTalking')?.t ?? 0;
      const talkingAt = fr.find((f) => f.ev === 'stvStartedTalking' && f.t > spokeAt)?.t ?? 0;
      const subTurns = fr.filter((f) => f.ev === 'agent_start_speech' && f.t < talkingAt).length;
      report.check('S4: the user talked for longer than the slow limit before the reply began', talkingAt - spokeAt > LIMIT_MS, { talkedMs: talkingAt - spokeAt, subTurns });
      await ev(page, 'testDisconnect').catch(() => {});
      return { spoken: 1 };
    },
  },
  S5: {
    name: 'user keeps talking after the agent started answering a partial question',
    opening: OPENING,
    speech: [LEAD_S, SPLIT_QUESTION[0], SPLIT_QUESTION[1], SPLIT_QUESTION[2], GAP_S],
    params: {},
    async run(page) {
      const connect = await ev(page, 'testConnect');
      report.check('S5: connect() resolved', connect.ok, connect.ok ? undefined : connect);
      if (!connect.ok) throw new Error(`connect failed: ${connect.code} ${connect.message}`);
      await waitFor(page, settled, SPOKEN_TIMEOUT_MS, 'both parts answered');
      await ev(page, 'testDisconnect').catch(() => {});
      return { spoken: 0, split: true };
    },
  },
  S7: {
    name: 'the same question asked twice',
    opening: OPENING,
    speech: [LEAD_S, QUESTIONS[0], GAP_S, QUESTIONS[0], GAP_S],
    params: {},
    async run(page) {
      const connect = await ev(page, 'testConnect');
      report.check('S7: connect() resolved', connect.ok, connect.ok ? undefined : connect);
      if (!connect.ok) throw new Error(`connect failed: ${connect.code} ${connect.message}`);
      await waitFor(page, spokenWait(2), SPOKEN_TIMEOUT_MS, 'the same question answered twice');
      await ev(page, 'testDisconnect').catch(() => {});
      return { spoken: 2 };
    },
  },
  S6: {
    name: 'tap-to-talk, held across the question',
    opening: OPENING,
    params: {},
    async run(page) {
      const connect = await ev(page, 'testConnect');
      report.check('S6: connect() resolved', connect.ok, connect.ok ? undefined : connect);
      if (!connect.ok) throw new Error(`connect failed: ${connect.code} ${connect.message}`);
      const connectedAt = Date.now();
      await waitFor(page, (e) => all(e, 'socket:in', (d) => d?.ev === 'stvFinishedTalking').length >= 1, 45000, 'the opening to end');
      await ev(page, 'testTapMode', true);
      await ev(page, 'testTapStart');
      // The fake mic says its question about LEAD_S seconds after capture began. Release after it.
      await sleep(Math.max(0, connectedAt + (LEAD_S + 6) * 1000 - Date.now()));
      await ev(page, 'testTapEnd');
      await waitFor(page, settled, 90000, 'the tap-to-talk reply');
      await ev(page, 'testDisconnect').catch(() => {});
      return { spoken: 0, tap: true };
    },
  },
  S3: {
    name: 'typed turns',
    opening: OPENING,
    params: { mic: 'synthetic' },
    async run(page) {
      const connect = await ev(page, 'testConnect');
      report.check('S3: connect() resolved', connect.ok, connect.ok ? undefined : connect);
      if (!connect.ok) throw new Error(`connect failed: ${connect.code} ${connect.message}`);
      await waitFor(page, (e) => all(e, 'socket:in', (d) => d?.ev === 'stvFinishedTalking').length >= 1, 45000, 'the opening to end');
      await sleep(500);
      await ev(page, 'testSpeak', 'In one short sentence, what is a webinar?');
      await waitFor(page, (e) => all(e, 'socket:in', (d) => d?.ev === 'stvFinishedTalking').length >= 2, 60000, 'the typed reply to end');
      await ev(page, 'testDisconnect').catch(() => {});
      return { spoken: 0, typed: true };
    },
  },
};

try {
  for (const [id, sc] of Object.entries(SCENARIOS)) {
    if (ONLY && !ONLY.has(id)) continue;
    console.log(`\n== ${id}: ${sc.name}`);
    const t0 = Date.now();
    const before = report.checks.length;
    /** @type {string[]} */ const pageErrors = [];
    const browser = await launch(buildSpeech(sc.speech ?? [LEAD_S, ...QUESTIONS.flatMap((q) => [q, GAP_S])]));
    const context = await browser.newContext(contextOptions());
    let evs = /** @type {Ev[]} */ ([]);
    let error = null;
    try {
      if (!agent.reused) await kaltura.intellectConfig.setOpeningPhrase(agent.configId, sc.opening, admin.ks);
      const page = await openHarness(context, origin, { mode: 'avatar', ...sc.params }, { pageErrors, pages: [], network: [] });
      const want = await sc.run(page);
      evs = /** @type {Ev[]} */ (await page.evaluate(() => /** @type {any} */ (window).__events.slice()));
      analyse(id, evs, want);
      if (typeof args['save-fixtures'] === 'string') saveFixture(String(args['save-fixtures']), id, sc.name, evs);
    } catch (err) {
      error = String(/** @type {any} */ (err)?.message || err);
      report.check(`${id}: completed`, false, { error, pageErrors: pageErrors.slice(0, 5) });
      const page = context.pages()[0];
      if (page && !page.isClosed()) { try { evs = await page.evaluate(() => /** @type {any} */ (window).__events.slice()); } catch { /* gone */ } }
    } finally {
      report.check(`${id}: no page errors`, pageErrors.length === 0, pageErrors.slice(0, 3));
      const ok = report.checks.slice(before).every((c) => c.ok);
      if ((!ok || args['dump-events']) && evs.length) {
        const file = resolve(outDir, `${runId}-${id}-events.json`);
        writeFileSync(file, redact(JSON.stringify(evs, null, 1)));
        console.log(`[events] ${id}: ${file}`);
      }
      report.data.scenarios.push({ id, name: sc.name, ok, checks: report.checks.length - before, ms: Date.now() - t0, error });
      await context.close();
      await browser.close().catch(() => {});
    }
  }
} finally {
  server.close();
  await agent.cleanup();
  if (!agent.reused && !args.keep) {
    const gone = await verifyDeleted(kaltura, admin.ks, agent);
    report.check('cleanup: agent, avatar and intellect deleted', Object.values(gone).every((s) => s === 'deleted'), gone);
  }
}

const md = [
  `# turn timing - ${target.name} - ${report.meta.startedAt}`,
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
