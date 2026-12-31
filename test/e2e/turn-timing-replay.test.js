/**
 * Turn timing against what the server really sent. Each fixture in test/fixtures/turn-timing/ is the socket
 * conversation recorded by `scripts/live-verify-turn-timing.mjs` on a live agent (a spoken opening and spoken turns,
 * a kickoff, a typed turn, a long question that reached the server in parts, speech that resumed after the agent began
 * answering, tap-to-talk, and the same question asked twice). The test replays it through a real `KalturaAvatarSession` on a fake socket and a clock it
 * controls, then checks `turnTimings` and `slow_turn` against the recorded frames, which are the ground truth.
 *
 * Refresh the fixtures after a backend change: `node scripts/live-verify-turn-timing.mjs --save-fixtures test/fixtures/turn-timing`.
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { KalturaAvatarSession } from '../../src/experience/index.js';
import { FakeSocket, scriptHappyPath } from '../fakes/socket.js';
import { FakeRTCPeerConnection, FakeVideoEl, FakeMediaStreamCtor, fakeGetUserMedia } from '../fakes/rtc.js';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/turn-timing');
const LIMIT_MS = 10000;
const CONV_KS = 'djJ8' + Buffer.from('v2|123|geniegpcid:1222').toString('base64url');
const fixtures = readdirSync(DIR).filter((f) => f.endsWith('.json')).sort().map((f) => ({ file: f, ...JSON.parse(readFileSync(join(DIR, f), 'utf8')) }));

async function connect() {
  FakeRTCPeerConnection.reset();
  const socket = new FakeSocket();
  const session = new KalturaAvatarSession({
    token: CONV_KS, srsBaseUrl: 'https://srs.example', turnServerUrl: 'turn.example.com',
    videoEl: new FakeVideoEl({ autoCanPlay: true }), socketFactory: () => socket, rtcConstructor: FakeRTCPeerConnection,
    fetch: async () => ({ ok: true, status: 201, text: async () => 'v=0\r\nanswer\r\n', headers: { get: () => 'https://srs/whep/resource/1' } }),
    getUserMedia: fakeGetUserMedia(), mediaStreamConstructor: FakeMediaStreamCtor, networkAware: false,
  });
  scriptHappyPath(socket);
  const warnings = [];
  const timings = [];
  session.on('warning', (w) => warnings.push(w));
  session.on('turnTimings', (t) => timings.push(t));
  await session.connect();
  return { session, socket, warnings, timings };
}

/** The payload each recorded frame carried, as far as the SDK reads it. */
function payload(step) {
  switch (step.in) {
    case 'agent_start_speech': return { turnId: 'T', speechId: step.speechId, isNewTurn: step.isNewTurn };
    case 'generatingSpeech': return { speechId: step.speechId, text: 'Reply.' };
    case 'agentTurnToTalk': return { userTranscription: step.userTranscription };
    case 'stvFinishedGenerating': return { speechId: step.speechId };
    case 'stvFinishedTalking': return { agentContent: '' };
    default: return {};
  }
}

/**
 * What the user waited, from the recorded frames alone. A reply is the last `agent_start_speech` before its
 * `stvStartedTalking` (a long question reaches the server in parts, and the reply answers the last one). The wait counts
 * from the SDK's own send (a typed text or a tap release) when one came after the previous reply and before this one,
 * otherwise from that start. The opening has no `agent_start_speech`, so it is not a reply here.
 */
function expectedWaits(steps) {
  const waits = [];
  let lastStart = null;
  let send = null;
  for (const s of steps) {
    if (s.do === 'speak' || s.do === 'tapEnd') send = s.t;
    else if (s.in === 'agent_start_speech') lastStart = s.t;
    else if (s.in === 'stvStartedTalking' && lastStart !== null) {
      waits.push({ ms: s.t - (send ?? lastStart), sent: send !== null });
      lastStart = null; send = null;
    }
  }
  return waits;
}

async function replay(fixture) {
  const { session, socket, warnings, timings } = await connect();
  let now = 1_000_000;
  const clock = mock.method(Date, 'now', () => now);   // connect() polls the clock, so it is frozen only now
  try {
    for (const step of fixture.steps) {
      now = 1_000_000 + step.t;
      if (step.in) socket.server(step.in, payload(step));
      else if (step.do === 'speak') await session.speak(step.text);
      else if (step.do === 'tapMode') session.setTapToTalkMode(step.on);
      else if (step.do === 'tapStart') session.startTapToTalk();
      else if (step.do === 'tapEnd') session.endTapToTalk();
    }
  } finally { clock.mock.restore(); }
  await session.disconnect();
  return { warnings, timings };
}

test('fixtures: the seven recorded conversations are present and well formed', () => {
  assert.deepEqual(fixtures.map((f) => f.scenario), ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7']);
  for (const f of fixtures) {
    assert.ok(f.steps.length > 8, f.file);
    assert.ok(f.steps.every((s, i) => i === 0 || s.t >= f.steps[i - 1].t), `${f.file}: steps are in time order`);
    assert.ok(f.steps.every((s) => typeof s.t === 'number' && (s.in || s.do)), f.file);
  }
});

test('fixtures: the wire order the monitor depends on is the recorded one', () => {
  for (const f of fixtures) {
    const opening = f.steps.find((s) => s.in === 'agentTurnToTalk');
    assert.equal(opening.userTranscription, '', `${f.file}: the opening reports agentTurnToTalk with no words`);
    assert.ok(!f.steps.slice(0, 5).some((s) => s.in === 'agent_start_speech'), `${f.file}: the opening has no agent_start_speech`);
    const starts = f.steps.filter((s) => s.in === 'agent_start_speech');
    assert.ok(starts.length > 0 && new Set(starts.map((x) => x.speechId)).size === starts.length && starts.every((x) => /^[A-Za-z0-9]{4}-\S/.test(x.speechId)), `${f.file}: every start has its own speech id, <4-character nonce>-<descriptor>`);
    for (const s of f.steps.filter((x) => x.in === 'agentTurnToTalk' && x.userTranscription)) {
      const start = [...f.steps].reverse().find((x) => x.in === 'agent_start_speech' && x.t <= s.t);
      assert.ok(start && start.t <= s.t, `${f.file}: a spoken reply starts before agentTurnToTalk closes the user's turn`);
    }
  }
});

for (const fixture of fixtures) {
  test(`replay ${fixture.scenario}: ${fixture.name}`, async () => {
    const { warnings, timings } = await replay(fixture);
    const waits = expectedWaits(fixture.steps);
    assert.ok(waits.length > 0, 'the fixture holds at least one reply');
    assert.deepEqual(warnings.filter((w) => w.code === 'slow_turn').map((w) => w.elapsedMs), waits.filter((w) => w.ms > LIMIT_MS).map((w) => w.ms), 'slow_turn matches what the user waited');
    assert.equal(warnings.filter((w) => w.code === 'speech_not_started').length, 0, 'no silence warning');
    assert.deepEqual(timings.map((t) => t.startedTalkingMs), waits.map((w) => w.ms), 'each reply is timed as the user waited');
    assert.deepEqual(timings.map((t) => t.origin), waits.map((w) => (w.sent ? 'sent' : 'turn_start')));
  });
}

test('fixtures: the repeated question reaches the server as isNewTurn false with the same words and a new speech id', () => {
  const starts = fixtures.find((f) => f.scenario === 'S7').steps.filter((x) => x.in === 'agent_start_speech');
  assert.equal(starts.length, 2);
  assert.equal(starts[1].isNewTurn, false);
  assert.equal(starts[0].speechId.slice(4), starts[1].speechId.slice(4));
  assert.notEqual(starts[0].speechId, starts[1].speechId);
});

test('replay: a reply that really is slow is flagged, from its own start', async () => {
  // Stretch the first reply to the user by 12 s: the wait is then over the limit and must be reported from its own start.
  const f = JSON.parse(JSON.stringify(fixtures.find((x) => x.scenario === 'S1')));
  const talking = f.steps.findIndex((s, i) => s.in === 'stvStartedTalking' && f.steps.slice(0, i).some((x) => x.in === 'agent_start_speech'));
  for (let i = f.steps.findIndex((s) => s.in === 'generatingSpeech' && /-transcript-/.test(s.speechId)); i < f.steps.length; i++) f.steps[i].t += 12000;
  const { warnings } = await replay(f);
  const [w] = warnings.filter((x) => x.code === 'slow_turn');
  assert.ok(talking > 0 && w, 'a slow_turn is raised');
  assert.equal(w.elapsedMs, expectedWaits(f.steps)[0].ms);
});
