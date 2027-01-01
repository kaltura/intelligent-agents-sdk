import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RepeatGuard, REPEAT_PAUSE_MS, APP_REPLY_MS, inUserGesture } from '../../src/experience/repeat-guard.js';
import { withUserGesture } from '../fakes/gesture.js';

function rig() {
  let t = 1000;
  const g = new RepeatGuard({ now: () => t });
  return { g, advance: (ms) => { t += ms; } };
}

test('counts each call on its own', () => {
  const { g } = rig();
  assert.deepEqual([g.run('a'), g.run('b'), g.run('a'), g.run('b')], [1, 1, 2, 2]);
  assert.equal(new RepeatGuard().run('a'), 1, 'the default clock works');
});

test('a new request that answers app text keeps the count; any other new request starts it over', () => {
  const { g } = rig();
  g.run('a');
  g.textSent(false, 0); g.replyStarted(true);
  assert.equal(g.run('a'), 2);
  g.replyStarted(true);
  assert.equal(g.run('a'), 1, 'the send belonged to the reply before');
});

test('app text is answered by the first reply that starts, new request or not', () => {
  const { g } = rig();
  g.run('a');
  g.textSent(false, 0);
  g.replyStarted(false);                 // the text replaced a reply in flight
  assert.equal(g.run('a'), 2, 'a continuation never starts the count over');
  g.replyStarted(true);                  // the user speaks next
  assert.equal(g.run('a'), 1);
});

test('app text that got no reply in time does not claim a later request', () => {
  const late = rig();
  late.g.run('a'); late.g.textSent(false, 0);
  late.advance(APP_REPLY_MS);
  late.g.replyStarted(true);
  assert.equal(late.g.run('a'), 1, 'the user spoke');
  const soon = rig();
  soon.g.run('a'); soon.g.textSent(false, 0);
  soon.advance(APP_REPLY_MS - 1);
  soon.g.replyStarted(true);
  assert.equal(soon.g.run('a'), 2);
});

test('text the user sent starts the count over, at once and for the request it starts', () => {
  const { g } = rig();
  g.run('a'); g.textSent(false, 0);
  g.textSent(true, 0);
  assert.equal(g.run('a'), 1);
  g.replyStarted(true);
  assert.equal(g.run('a'), 1);
});

test('app text after a pause starts the count over', () => {
  const { g } = rig();
  g.run('a');
  g.textSent(false, REPEAT_PAUSE_MS - 1);
  assert.equal(g.run('a'), 2);
  g.textSent(false, REPEAT_PAUSE_MS);
  assert.equal(g.run('a'), 1);
});

test('startOver forgets the counts and the app text waiting for its reply', () => {
  const { g } = rig();
  g.run('a'); g.textSent(false, 0);
  g.startOver();
  g.run('a');
  g.replyStarted(true);
  assert.equal(g.run('a'), 1, 'the request was not taken for the answer to the app text');
});

test('it remembers 32 calls, and forgets the one that ran longest ago', () => {
  const { g } = rig();
  g.run('kept');
  for (let i = 0; i < 31; i++) g.run(`c${i}`);
  assert.equal(g.run('kept'), 2);      // it ran again, so it is now the newest
  for (let i = 31; i < 62; i++) g.run(`c${i}`);
  assert.equal(g._runs.size, 32);
  assert.equal(g.run('kept'), 3, 'kept: 31 newer calls do not push it out');
  assert.equal(g.run('c0'), 1, 'forgotten');
  for (let i = 100; i < 600; i++) g.run(`c${i}`);
  assert.equal(g._runs.size, 32);
});

test('inUserGesture follows the browser, and is false where the browser cannot say', async () => {
  assert.equal(inUserGesture(), false);
  assert.equal(await withUserGesture(true, () => inUserGesture()), true);
  assert.equal(await withUserGesture(false, () => inUserGesture()), false);
  assert.equal(inUserGesture(), false);
});
