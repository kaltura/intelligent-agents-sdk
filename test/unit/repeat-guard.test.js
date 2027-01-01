import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RepeatGuard, REPEAT_PAUSE_MS, inUserGesture } from '../../src/experience/repeat-guard.js';
import { withUserGesture } from '../fakes/gesture.js';

test('counts each call on its own', () => {
  const g = new RepeatGuard();
  assert.deepEqual([g.run('a'), g.run('b'), g.run('a'), g.run('b')], [1, 1, 2, 2]);
});

const id = (nonce, words) => `${nonce}-transcript-${words}`;
const waiting = (g) => g._appTexts.map((text) => text.words);

test('a reply whose words end with app text keeps the count; any other new request starts it over', () => {
  const g = new RepeatGuard();
  g.run('a');
  g.textSent(false, 0, 'Done.'); g.replyStarted(true, id('r1', 'Done.'));
  assert.equal(g.run('a'), 2);
  g.textSent(false, 0, 'Done.'); g.replyStarted(true, 'r2-tap-to-talk-Next slide. done');
  assert.equal(g.run('a'), 3, 'punctuation, case and earlier words do not count');
  g.replyStarted(true, id('r3', 'Done.'));
  assert.equal(g.run('a'), 1, 'that text was answered already, so this is the user');
  g.textSent(false, 0, 'Done.'); g.replyStarted(true, id('r4', 'Done. Next slide.'));
  assert.equal(g.run('a'), 1, 'the app text is not the newest input');
  assert.deepEqual(waiting(g), [], 'and what the user says ends the wait for older replies');
});

test('a continuation never starts the count over', () => {
  const g = new RepeatGuard();
  g.run('a');
  g.replyStarted(false, id('r1', 'Next slide.'));
  g.replyStarted(false, undefined);
  assert.equal(g.run('a'), 2);
});

test('a new request with no words in its id is not the app', () => {
  for (const speechId of ['r1-html-element-click-Next', undefined, null, 42]) {
    const g = new RepeatGuard();
    g.run('a'); g.textSent(false, 0, 'Done.');
    g.replyStarted(true, speechId);
    assert.equal(g.run('a'), 1, String(speechId));
  }
  const g = new RepeatGuard();
  g.run('a');
  g.replyStarted(true, undefined); g.run('a'); g.replyStarted(true, undefined);
  assert.equal(g.run('a'), 1, 'two replies with no id are two replies');
});

test('a start frame that comes twice is one reply, and a line the server starts on its own answers nobody', () => {
  const g = new RepeatGuard();
  g.replyStarted(true, id('v1', 'Next slide.'));
  g.run('a');
  g.textSent(false, 0, 'Next slide.');
  g.replyStarted(false, id('v1', 'Next slide.'));   // the reply in flight again, with the words the app just sent
  assert.deepEqual(waiting(g), ['nextslide'], 'still waiting');
  g.replyStarted(true, 'c1-wake-up'); g.replyStarted(true, 'c2-hangup-message'); g.replyStarted(true, 'c3-approved-permissions');
  assert.deepEqual([g._runs.size, waiting(g)], [1, ['nextslide']]);
  g.replyStarted(true, id('a1', 'Next slide.'));
  assert.equal(g.run('a'), 2);
});

test('every app text waits for its own reply', () => {
  const g = new RepeatGuard();
  g.run('a');
  g.textSent(false, 0, 'One.'); g.textSent(false, 0, 'Two.');
  g.replyStarted(true, id('r1', 'One.')); g.replyStarted(true, id('r2', 'Two.'));
  assert.equal(g.run('a'), 2, 'two texts, two replies');
  g.textSent(false, 0, 'Same.'); g.textSent(false, 0, 'Same.');
  g.replyStarted(true, id('r3', 'Same.')); g.replyStarted(true, id('r4', 'Same.'));
  assert.equal(g.run('a'), 3, 'the same text twice');
  g.textSent(false, 0, 'One.'); g.textSent(false, 0, 'Two.');
  g.replyStarted(true, id('r5', 'Two.'));
  assert.equal(g.run('a'), 4, 'the second text replaced the first');
  g.replyStarted(true, id('r6', 'One.'));
  assert.equal(g.run('a'), 1, 'and answered it, so this is the user');
});

test('text with no letters or digits is answered by the next reply', () => {
  for (const text of ['👍', '...', '  ', '']) {
    const g = new RepeatGuard();
    g.run('a');
    g.textSent(false, 0, text); g.replyStarted(true, id('r1', text));
    assert.equal(g.run('a'), 2, JSON.stringify(text));
    g.replyStarted(true, id('r2', text));
    assert.equal(g.run('a'), 1, 'only the next one');
  }
  const g = new RepeatGuard();
  g.run('a');
  g.textSent(false, 0, 'Done.'); g.textSent(false, 0, '👍');
  g.replyStarted(true, id('r1', 'Done.')); g.replyStarted(true, id('r2', '👍'));
  assert.equal(g.run('a'), 2, 'after a text with words');
});

test('text that is not a string does not throw', () => {
  const g = new RepeatGuard();
  g.textSent(false, 0, /** @type {any} */ (42)); g.textSent(false, 0, /** @type {any} */ (null));
  assert.deepEqual(waiting(g), ['42', '']);
});

test('only the newest 32 app texts wait, and a session with no microphone keeps none', () => {
  const g = new RepeatGuard();
  for (let i = 0; i < 50; i++) g.textSent(false, 0, `Text ${i}.`);
  assert.deepEqual(waiting(g), Array.from({ length: 32 }, (_, i) => `text${18 + i}`));
  const chat = new RepeatGuard();
  chat.textSent(false, 0);
  assert.deepEqual(waiting(chat), []);
});

test('text the user sent starts over, at once and for the request it starts', () => {
  const g = new RepeatGuard();
  g.run('a'); g.textSent(false, 0, 'Done.');
  g.textSent(true, 0, 'Next slide.');
  assert.deepEqual([g._runs.size, waiting(g)], [0, []]);
  g.run('a');
  g.replyStarted(true, id('r1', 'Next slide.'));
  assert.equal(g.run('a'), 1);
});

test('app text after a pause starts the count over, and the texts before it still wait for their replies', () => {
  const g = new RepeatGuard();
  g.run('a');
  g.textSent(false, REPEAT_PAUSE_MS - 1, 'One.');
  assert.equal(g.run('a'), 2);
  g.textSent(false, REPEAT_PAUSE_MS, 'Two.');
  assert.deepEqual([g._runs.size, waiting(g)], [0, ['one', 'two']]);
  g.run('a');
  g.replyStarted(true, id('r1', 'One.')); g.replyStarted(true, id('r2', 'Two.'));
  assert.equal(g.run('a'), 2, 'two texts sent back to back after a pause are both the app\'s');
});

test('app text waits 30 s for its reply, and no longer', () => {
  let now = 1000;
  const g = new RepeatGuard(() => now);
  g.run('a');
  g.textSent(false, 0, 'Done.'); now += REPEAT_PAUSE_MS - 1;
  g.replyStarted(true, id('r1', 'Done.'));
  assert.equal(g.run('a'), 2, 'a slow reply');
  g.textSent(false, 0, 'Done.'); now += REPEAT_PAUSE_MS;
  g.replyStarted(true, id('r2', 'Done.'));
  assert.equal(g.run('a'), 1, 'never answered: these words are now the user\'s');
  g.textSent(false, 0, '👍'); now += REPEAT_PAUSE_MS;
  g.replyStarted(true, id('r3', 'Next slide.'));
  assert.equal(g.run('a'), 1, 'the same for text with no words');
});

test('startOver forgets the counts and the app texts waiting for a reply', () => {
  const g = new RepeatGuard();
  g.run('a'); g.textSent(false, 0, 'Done.');
  g.startOver();
  assert.deepEqual([g._runs.size, waiting(g)], [0, []]);
});

test('it remembers 32 calls, and forgets the one that ran longest ago', () => {
  const g = new RepeatGuard();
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
