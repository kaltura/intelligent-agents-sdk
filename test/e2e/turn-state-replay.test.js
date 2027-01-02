/**
 * Per-turn state against what the server really sent. Each fixture in test/fixtures/turn-state/ is the socket
 * conversation recorded by `scripts/live-verify-turn-state.mjs` on a live agent that owns three client tools: typed and
 * spoken commands repeated, a command said again over the answer and before it, a spoken request that arrived in parts,
 * a second send that replaced a reply, twelve commands in a row, a `Presenter` and a `SiteNavigator`. The test replays
 * it through a real `KalturaAvatarSession` on a fake socket and a clock it controls, with the same plugins wired, and
 * checks what the app was handed against the recorded frames, which are the ground truth.
 *
 * Refresh after a backend change: `node scripts/live-verify-turn-state.mjs --save-fixtures test/fixtures/turn-state`.
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { Presenter } from '../../src/experience/presenter.js';
import { SiteNavigator } from '../../src/experience/site-nav.js';
import { canonicalJson } from '../../src/core/stream.js';
import { scriptHappyPath } from '../fakes/socket.js';
import { newAvatarSession } from '../fakes/avatar-session.js';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/turn-state');
const fixtures = readdirSync(DIR).filter((f) => f.endsWith('.json')).sort().map((f) => ({ file: f, ...JSON.parse(readFileSync(join(DIR, f), 'utf8')) }));
const MANIFEST = { version: 1, lang: 'en', generatedAt: '2026-01-01T00:00:00.000Z', pages: [{ path: '/alpha/', title: 'Alpha', sections: [] }, { path: '/beta/', title: 'Beta', sections: [] }] };
/** Scenarios where the user made clearly separate requests: how many the SDK must see, whatever the server's flag says. */
const SEPARATE = { A: 3, B: 3, C: 2, F: 12, G: 3, H: 3, T: 4, U: 2 };

/** A call's identity, as the SDK keys its dedupe: name and arguments with sorted keys. @param {string} text */
function callKey(text) {
  const i = text.indexOf(' ');
  const name = i < 0 ? text : text.slice(0, i);
  return `${name}:${canonicalJson(JSON.parse(i < 0 ? '{}' : text.slice(i + 1)))}`;
}

function payload(step) {
  switch (step.in) {
    case 'agent_start_speech': return { turnId: 'T', speechId: step.speechId, isNewTurn: step.isNewTurn };
    case 'agent_end_turn': return { speechId: step.speechId, turnId: 'T' };
    case 'generatingSpeech': return { speechId: step.speechId, text: 'Reply.' };
    case 'agentTurnToTalk': return { userTranscription: step.userTranscription };
    case 'stvFinishedGenerating': return { speechId: step.speechId };
    case 'stvFinishedTalking': return { agentContent: '' };
    case 'agent_raw_text': return { speechId: step.speechId, delta: JSON.stringify({ type: 'tool', content: step.tool }) };
    default: return {};
  }
}

async function replay(fixture) {
  const { session, socket } = newAvatarSession();
  scriptHappyPath(socket);
  await session.connect();
  const names = Object.values(fixture.tools);
  const dispatched = Object.fromEntries(names.map((n) => [n, 0]));
  for (const n of names) session.onToolCall(n, () => { dispatched[n]++; });
  const slides = [];
  const pages = [];
  const dropped = [];
  const plugins = [];
  if (fixture.scenario === 'G') plugins.push(new Presenter({ session, slides: Array.from({ length: 9 }, (_, i) => ({ title: `Slide ${i + 1}` })), toolCallName: fixture.tools.goto, oneNavPerTurn: true, dupSuppressMs: 0, onSlideChange: (n) => slides.push(n) }));
  if (fixture.scenario === 'H') plugins.push(new SiteNavigator({ session, manifest: MANIFEST, toolCallName: fixture.tools.nav, updateHash: false, currentPath: () => '/start/', navigate: (u) => pages.push(u), scrollTo: () => {}, point: () => {}, onNavigate: (i) => { if (i?.dropped) dropped.push(i.reason); }, warn: () => {} }));
  const starts = [];
  session.on('turnStart', (p) => starts.push(p));
  let now = 5_000_000;
  const clock = mock.method(Date, 'now', () => now);   // connect() polls the clock, so it is frozen only now
  try {
    for (const step of fixture.steps) {
      now = 5_000_000 + step.t;
      if (step.in) socket.server(step.in, payload(step));
      else if (step.do === 'speak') await session.speak(step.text);
    }
  } finally { clock.mock.restore(); }
  for (const p of plugins) p.destroy();
  await session.disconnect();
  return { dispatched, slides, pages, dropped, starts };
}

/**
 * What the app must have been handed, requests being the SDK's own grouping: each request's distinct calls once. For a
 * tool the app handles one per request (a slide move, a navigation), the first call of each request and, for the rest, a drop.
 */
function expectedCalls(fixture, starts) {
  const byReply = new Map();
  for (const s of fixture.steps) if (s.in === 'agent_raw_text') byReply.set(s.speechId, [...(byReply.get(s.speechId) ?? []), s.tool]);
  const groups = [];
  for (const st of starts) {
    if (st.isNewTurn === true || groups.length === 0) groups.push(new Set());
    for (const text of byReply.get(st.speechId) ?? []) groups[groups.length - 1].add(callKey(text));
  }
  const total = {};
  const withCall = {};
  const extra = {};
  for (const g of groups) {
    const perTool = {};
    for (const key of g) { const name = key.split(':')[0]; total[name] = (total[name] ?? 0) + 1; perTool[name] = (perTool[name] ?? 0) + 1; }
    for (const [name, n] of Object.entries(perTool)) { withCall[name] = (withCall[name] ?? 0) + 1; extra[name] = (extra[name] ?? 0) + n - 1; }
  }
  return { requests: groups.length, total, withCall, extra };
}

test('fixtures: the recorded conversations are present and carry the frames the SDK acts on', () => {
  assert.deepEqual(fixtures.map((f) => f.scenario), ['A', 'B', 'C', 'D', 'E1', 'E2', 'E3', 'F', 'G', 'H', 'L2', 'L4', 'T', 'U']);
  for (const f of fixtures) {
    assert.ok(f.steps.every((s, i) => i === 0 || s.t >= f.steps[i - 1].t), `${f.file}: steps are in time order`);
    assert.ok(f.steps.some((s) => s.in === 'agent_start_speech') && f.steps.some((s) => s.tool), `${f.file}: replies and tool calls are recorded`);
    assert.ok(Object.values(f.tools).every((n) => /_[a-z0-9]{4}$/.test(n)), `${f.file}: tool names`);
  }
});

test('slow continuous speech: parts arrive over 7 s apart and are still one request, however the server flags them', async () => {
  for (const sc of ['L2', 'L4']) {
    const fixture = fixtures.find((f) => f.scenario === sc);
    const starts = fixture.steps.filter((x) => x.in === 'agent_start_speech');
    assert.ok(starts.length >= 2, `${sc}: the server answered in parts`);
    const out = await replay(fixture);
    assert.equal(out.starts.filter((x) => x.isNewTurn).length, starts.filter((x, i) => i === 0 || x.isNewTurn === true).length, `${sc}: the SDK adds no split of its own`);
    const lastReplyFrame = (id) => Math.max(...fixture.steps.filter((x) => x.speechId === id).map((x) => x.t));
    const quiet = starts.slice(1).map((x, i) => x.t - lastReplyFrame(starts[i].speechId));
    assert.ok(Math.max(...quiet) > 6000, `${sc}: the longest quiet before a part (${Math.max(...quiet)} ms) is longer than the old 6 s window`);
  }
});

test('fixtures: what the server really sent, which the old per-turn gate could not handle', () => {
  const flags = (sc) => fixtures.find((f) => f.scenario === sc).steps.filter((s) => s.in === 'agent_start_speech').map((s) => s.isNewTurn);
  assert.ok(flags('A').filter((x) => x === false).length >= 2, 'typed "Next slide." three times: the server reports false for the repeats');
  assert.ok(flags('F').filter((x) => x === false).length >= 8, 'twelve in a row: false almost every time');
  assert.ok(flags('H').every((x) => x === false), 'Alpha, Beta, Alpha: false every time');
  assert.ok(flags('T').length === 4 && flags('T').every((x) => x === false), 'spoken four times, each over the answer before: false every time');
  assert.equal(fixtures.find((f) => f.scenario === 'T').steps.filter((s) => s.in === 'agentInterrupted').length, 3, 'the user spoke over three answers');
  const joined = fixtures.find((f) => f.scenario === 'U').steps.filter((s) => s.in === 'agent_start_speech');
  assert.deepEqual(joined.map((s) => [s.speechId.split('-transcript-')[1], s.isNewTurn]), [['Next slide.', false], ['Next slide. Next slide.', false]], 'said again before the answer: the server joins the repeat onto the words and says false');
  const replaced = fixtures.find((f) => f.scenario === 'E2').steps;
  const ends = replaced.filter((s) => s.in === 'agent_end_turn').length;
  assert.equal(replaced.filter((s) => s.in === 'agent_start_speech').length - ends, 1, 'a reply that a second send replaced never ends');
});

for (const fixture of fixtures) {
  test(`replay ${fixture.scenario}: ${fixture.name}`, async () => {
    const out = await replay(fixture);
    const { requests, total, withCall, extra } = expectedCalls(fixture, out.starts);
    if (SEPARATE[fixture.scenario] !== undefined) assert.equal(requests, SEPARATE[fixture.scenario], 'the SDK sees each of the user\'s requests as one, whatever the server says');
    for (const [key, name] of Object.entries(fixture.tools)) assert.equal(out.dispatched[name], total[name] ?? 0, `${key}: every request's distinct calls are dispatched once`);
    assert.deepEqual(out.starts.map((s) => s.serverIsNewTurn), fixture.steps.filter((s) => s.in === 'agent_start_speech').map((s) => s.isNewTurn), 'the frame value is passed through unchanged');
    if (fixture.scenario === 'F') assert.equal(out.starts.length, 12);
    if (fixture.scenario === 'G') {
      // The first call of a request decides (oneNavPerTurn). A first call to the slide already shown moves nothing.
      const byReply = new Map();
      for (const st of fixture.steps) if (st.in === 'agent_raw_text' && st.tool.startsWith(`${fixture.tools.goto} `)) byReply.set(st.speechId, [...(byReply.get(st.speechId) ?? []), JSON.parse(st.tool.slice(st.tool.indexOf(' ') + 1)).slide_num]);
      let shown = 1; let firstCallMoves = 0; let newRequest = true; let firstOfRequest = null;
      for (const st of out.starts) {
        if (st.isNewTurn === true) { newRequest = true; firstOfRequest = null; }
        const calls = byReply.get(st.speechId) ?? [];
        if (calls.length && firstOfRequest === null) { firstOfRequest = calls[0]; if (firstOfRequest !== shown) { firstCallMoves++; shown = firstOfRequest; } }
        void newRequest;
      }
      assert.ok(out.slides.length >= firstCallMoves && out.slides.length <= (total[fixture.tools.goto] ?? 0), `Presenter moves for every request whose first call changes the slide (${firstCallMoves} at least, ${out.slides.length} moves)`);
    }
    if (fixture.scenario === 'H') {
      assert.equal(out.pages.length, withCall[fixture.tools.nav] ?? 0, 'SiteNavigator navigates once for every request');
      assert.equal(out.dropped.length, extra[fixture.tools.nav] ?? 0, 'a drop as once_per_turn happens only for a second call inside one request');
      assert.ok(out.dropped.every((r) => r === 'once_per_turn'));
    }
  });
}
