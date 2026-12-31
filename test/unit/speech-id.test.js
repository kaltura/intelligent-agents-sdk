import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isServerLine, isUninterruptibleSpeechId, isOpeningSpeechId } from '../../src/experience/speech-id.js';

test('the server\'s own lines are recognised by their whole descriptor', () => {
  for (const id of ['8DvE-approved-permissions', 'abcd-wake-up', 'Zz09-hangup-message']) assert.equal(isServerLine(id), true, id);
  assert.equal(isUninterruptibleSpeechId('abcd-wake-up'), true);
  assert.equal(isUninterruptibleSpeechId('abcd-hangup-message'), true);
  assert.equal(isUninterruptibleSpeechId('abcd-approved-permissions'), false, 'the opening can be interrupted');
  assert.equal(isOpeningSpeechId('abcd-approved-permissions'), true);
  assert.equal(isOpeningSpeechId('abcd-wake-up'), false);
});

test('the user\'s own words that end like a server line are not one', () => {
  for (const id of ['abcd-transcript-wake-up', 'abcd-transcript-say hangup-message', 'abcd-tap-to-talk-approved-permissions', 'abcd-transcript-the-wake-up']) {
    assert.equal(isServerLine(id), false, id);
    assert.equal(isUninterruptibleSpeechId(id), false, id);
    assert.equal(isOpeningSpeechId(id), false, id);
  }
});

test('anything that is not a nonce plus a descriptor is not a server line', () => {
  for (const id of ['', 'wake-up', '-wake-up', 'abcd-wake-upx', 'abcd wake-up', 'ab-cd-wake-up', undefined, null, 42, {}]) assert.equal(isServerLine(id), false, String(id));
});
