import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RepeatGuard, REPEAT_PAUSE_MS } from '../../src/experience/repeat-guard.js';

const run = (g, key = 'a') => g.count(key);

test('counts each call on its own', () => {
  const g = new RepeatGuard();
  assert.deepEqual([run(g), run(g, 'b'), run(g), run(g, 'b')], [1, 1, 2, 2]);
});

test('a request that follows sent text keeps the count; any other request starts it over', () => {
  const g = new RepeatGuard();
  run(g);
  g.sent(0); g.newRequest();
  assert.equal(run(g), 2);
  g.newRequest();
  assert.equal(run(g), 1, 'the send belonged to the request before');
});

test('a send made after a pause starts the count over', () => {
  const g = new RepeatGuard();
  run(g);
  g.sent(REPEAT_PAUSE_MS - 1);
  assert.equal(run(g), 2);
  g.sent(REPEAT_PAUSE_MS);
  assert.equal(run(g), 1);
});
