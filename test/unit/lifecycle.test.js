import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeFetch } from '../fakes/fetch.js';
import { Management } from '../../src/management/client.js';

/**
 * Lifecycle resource (wire, `/lifecycle/*`, agentic-hosted, `{offset,limit}`
 * pager) — create returns `status:"active"` immediately,
 * delete replies `{success:boolean}`, match's `eventData` must be
 * `{object?, changed_keys?}` (not a bare `object` field), list needs the
 * `{offset,limit}` pager (NOT Genie's `{pageIndex,pageSize}`).
 */

const ADMIN_KS = 'djJ8' + 'A'.repeat(40);

/** Build a Management whose agentic calls hit fakeFetch with the supplied routes. */
function harness(routes) {
  const ff = fakeFetch(routes);
  const mgmt = new Management({ partnerId: '123', fetch: ff });
  return { mgmt, ff };
}

const AGENT_SCOPE = [{ field: 'object.agent_id', operator: 'eq', value: 'agent-uuid-1' }];

const RULE = {
  id: '507f1f77bcf86cd799439011', partnerId: 123, name: 'Summarize after call', systemName: 'summarize_after_call',
  status: 'active', eventType: 'session_ended', objectType: 'thread', eventConditions: [],
  action: { actionType: 'triggerInsightSettingsKai', insightSettingsIds: ['507f1f77bcf86cd799439099'] },
  createdAt: '2026-08-30T00:00:00.000Z', updatedAt: '2026-08-30T00:00:00.000Z', createdBy: 'user-1',
};

test('lifecycle.create validates {name, systemName, eventType, objectType, action} BEFORE any network call, then posts lifecycle/create', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/create', respond: (req) => ({ status: 200, body: { ...RULE, ...req.body } }) },
  ]);
  await assert.rejects(() => mgmt.lifecycle.create(/** @type {any} */ (null), ADMIN_KS), (e) => e.code === 'bad_request');
  await assert.rejects(() => mgmt.lifecycle.create({ name: '' }, ADMIN_KS), (e) => e.code === 'bad_request');
  await assert.rejects(() => mgmt.lifecycle.create({ name: 'x', systemName: 's', eventType: 'session_ended', objectType: 'thread' }, ADMIN_KS), (e) => e.code === 'bad_request');
  assert.equal(ff.calls.length, 0, 'no transport before validation passes');

  const res = await mgmt.lifecycle.create(
    { name: 'Summarize after call', systemName: 'summarize_after_call', eventType: 'session_ended', objectType: 'thread', eventConditions: AGENT_SCOPE, action: RULE.action },
    ADMIN_KS,
  );
  assert.equal(res.systemName, 'summarize_after_call');
  assert.match(ff.calls[0].url, /lifecycle\/create$/);
  assert.deepEqual(ff.calls[0].body, {
    name: 'Summarize after call', systemName: 'summarize_after_call', eventType: 'session_ended', objectType: 'thread', eventConditions: AGENT_SCOPE, action: RULE.action,
  });
});

test('lifecycle.create passes eventConditions through when given', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/create', respond: (req) => ({ status: 200, body: { ...RULE, ...req.body } }) },
  ]);
  const conditions = [{ field: 'object.agent_id', operator: 'eq', value: 'uuid-1' }];
  await mgmt.lifecycle.create(
    { name: 'x', systemName: 's', eventType: 'session_ended', objectType: 'thread', eventConditions: conditions, action: RULE.action },
    ADMIN_KS,
  );
  assert.deepEqual(ff.calls[0].body.eventConditions, conditions);
});

const CREATE_BODY = { name: 'x', systemName: 's', eventType: 'session_ended', objectType: 'thread', action: RULE.action };

test('lifecycle.create rejects an unscoped thread rule with lifecycle_unscoped, before any network call', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/create', respond: (req) => ({ status: 200, body: { ...RULE, ...req.body } }) },
  ]);
  const unscoped = [
    CREATE_BODY,
    { ...CREATE_BODY, eventConditions: [] },
    { ...CREATE_BODY, eventConditions: [{ field: 'changed_keys', operator: 'has_all', value: ['SUMMARY'] }] },
    { ...CREATE_BODY, eventConditions: [{ field: 'object.user_id', operator: 'eq', value: 'u1' }] },
    { ...CREATE_BODY, eventConditions: [{ field: 'object.agent_id', operator: 'neq', value: 'a1' }] },
  ];
  for (const body of unscoped) {
    await assert.rejects(
      () => mgmt.lifecycle.create(/** @type {any} */ (body), ADMIN_KS),
      (e) => e.code === 'lifecycle_unscoped' && e.name === 'KalturaError' && /partnerWide/.test(e.detail) && /object\.agent_id/.test(e.detail),
    );
  }
  assert.equal(ff.calls.length, 0, 'the check fires before any HTTP call');
});

test('lifecycle.create accepts object.agent_id with operator in', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/create', respond: (req) => ({ status: 200, body: { ...RULE, ...req.body } }) },
  ]);
  const conditions = [{ field: 'object.agent_id', operator: 'in', value: ['a1', 'a2'] }];
  await mgmt.lifecycle.create({ ...CREATE_BODY, eventConditions: conditions }, ADMIN_KS);
  assert.deepEqual(ff.calls[0].body.eventConditions, conditions);
});

test('lifecycle.create with partnerWide:true accepts an unscoped thread rule and does not send the option', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/create', respond: (req) => ({ status: 200, body: { ...RULE, ...req.body } }) },
  ]);
  await mgmt.lifecycle.create(CREATE_BODY, ADMIN_KS, { partnerWide: true });
  assert.equal(ff.calls.length, 1);
  assert.equal('partnerWide' in ff.calls[0].body, false);
  assert.equal('eventConditions' in ff.calls[0].body, false);
});

test('lifecycle.create does not check a non-thread objectType', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/create', respond: (req) => ({ status: 200, body: { ...RULE, ...req.body } }) },
  ]);
  await mgmt.lifecycle.create({ ...CREATE_BODY, objectType: 'other' }, ADMIN_KS);
  assert.equal(ff.calls.length, 1);
});

test('lifecycle.create passes a createBadges action through unchanged, even a boolean badge with no score', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/create', respond: (req) => ({ status: 200, body: { id: 'r-badge', ...req.body } }) },
  ]);
  const conditions = [
    { field: 'object.agent_id', operator: 'eq', value: 'agent-1' },
    { field: 'changed_keys', operator: 'has_any', value: ['quiz_passed', 'points'] },
  ];
  const action = {
    actionType: 'createBadges',
    badges: [{ badgeId: 'quiz_passed', type: 'boolean', score: 1 }, { badgeId: 'points', type: 'numeric', scoreAction: 'delta' }],
  };
  await mgmt.lifecycle.create({ ...CREATE_BODY, eventType: 'analysis_updated', eventConditions: conditions, action }, ADMIN_KS);
  assert.deepEqual(ff.calls[0].body.action, action);

  const noScore = { actionType: 'createBadges', badges: [{ badgeId: 'q2', type: 'boolean' }] };
  await mgmt.lifecycle.create({ ...CREATE_BODY, eventType: 'analysis_updated', eventConditions: conditions, action: noScore }, ADMIN_KS);
  assert.deepEqual(ff.calls[1].body.action, noScore, 'no client pre-flight for badge shape');
});

test('lifecycle.get fetches by id; requires a non-empty string id', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/get', respond: (req) => ({ status: 200, body: { ...RULE, id: req.body.id } }) },
  ]);
  await assert.rejects(() => mgmt.lifecycle.get('', ADMIN_KS), (e) => e.code === 'bad_request');
  assert.equal(ff.calls.length, 0);

  const res = await mgmt.lifecycle.get(RULE.id, ADMIN_KS);
  assert.equal(res.id, RULE.id);
  assert.equal(ff.calls[0].body.id, RULE.id);
});

test('lifecycle.get on a missing rule throws lifecycle_rule_not_found', async () => {
  const { mgmt } = harness([
    { match: 'lifecycle/get', respond: () => ({ status: 200, body: { objectType: 'KalturaAPIException', code: 'LIFECYCLE_RULE_NOT_FOUND', message: 'Rule 000000000000000000000000 not found' } }) },
  ]);
  await assert.rejects(() => mgmt.lifecycle.get('000000000000000000000000', ADMIN_KS), { code: 'lifecycle_rule_not_found', title: 'LIFECYCLE_RULE_NOT_FOUND', status: 200 });
});

test('lifecycle.list uses the {offset,limit} pager (NOT Genie pageIndex/pageSize), passes actionTypeIn, eventCondition and orderBy through', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/list', respond: () => ({ status: 200, body: { totalCount: 1, objects: [RULE] } }) },
  ]);
  const filter = { statusEqual: 'active', actionTypeIn: ['createBadges'], eventCondition: { fieldEqual: 'object.agent_id', operatorEqual: 'eq', value: 'agent-1' } };
  const page = await mgmt.lifecycle.list(ADMIN_KS, { filter, orderBy: '-createdAt' });
  assert.equal(page.length, 1);
  assert.equal(page[0].id, RULE.id);
  assert.deepEqual(ff.calls[0].body.filter, filter);
  assert.equal(ff.calls[0].body.orderBy, '-createdAt');
  assert.ok('offset' in ff.calls[0].body.pager && 'limit' in ff.calls[0].body.pager, 'offset/limit pager, not pageIndex/pageSize');
});

test('lifecycle.update validates BEFORE any network call, then posts a patch to lifecycle/update', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/update', respond: (req) => ({ status: 200, body: { ...RULE, ...req.body } }) },
  ]);
  await assert.rejects(() => mgmt.lifecycle.update('', { name: 'x' }, ADMIN_KS), (e) => e.code === 'bad_request');
  await assert.rejects(() => mgmt.lifecycle.update(RULE.id, /** @type {any} */ (null), ADMIN_KS), (e) => e.code === 'bad_request');
  await assert.rejects(() => mgmt.lifecycle.update(RULE.id, {}, ADMIN_KS), (e) => e.code === 'bad_request');
  assert.equal(ff.calls.length, 0, 'no transport before validation passes');

  const res = await mgmt.lifecycle.update(RULE.id, { status: 'inactive' }, ADMIN_KS);
  assert.equal(res.status, 'inactive');
  assert.deepEqual(ff.calls[0].body, { id: RULE.id, status: 'inactive' });
});

test('lifecycle.update rejects eventConditions without an agent scope, before any network call', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/update', respond: (req) => ({ status: 200, body: { ...RULE, ...req.body } }) },
  ]);
  await assert.rejects(() => mgmt.lifecycle.update(RULE.id, { eventConditions: [] }, ADMIN_KS), (e) => e.code === 'lifecycle_unscoped');
  await assert.rejects(
    () => mgmt.lifecycle.update(RULE.id, { eventConditions: [{ field: 'changed_keys', operator: 'has_all', value: ['SUMMARY'] }] }, ADMIN_KS),
    (e) => e.code === 'lifecycle_unscoped',
  );
  await assert.rejects(
    () => mgmt.lifecycle.update(RULE.id, { objectType: 'thread', eventConditions: [] }, ADMIN_KS),
    (e) => e.code === 'lifecycle_unscoped',
  );
  assert.equal(ff.calls.length, 0, 'the check fires before any HTTP call');
});

test('lifecycle.update accepts agent-scoped conditions (eq and in), partnerWide:true, patches without eventConditions, and non-thread objectType', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/get', respond: () => ({ status: 200, body: RULE }) },
    { match: 'lifecycle/update', respond: (req) => ({ status: 200, body: { ...RULE, ...req.body } }) },
  ]);
  await mgmt.lifecycle.update(RULE.id, { eventConditions: AGENT_SCOPE }, ADMIN_KS);
  await mgmt.lifecycle.update(RULE.id, { eventConditions: [{ field: 'object.agent_id', operator: 'in', value: ['a1'] }] }, ADMIN_KS);
  await mgmt.lifecycle.update(RULE.id, { eventConditions: [] }, ADMIN_KS, { partnerWide: true });
  await mgmt.lifecycle.update(RULE.id, { name: 'renamed' }, ADMIN_KS);
  await mgmt.lifecycle.update(RULE.id, { objectType: 'other', eventConditions: [] }, ADMIN_KS);
  assert.equal(ff.calls.length, 8, 'five writes, and a read for each thread patch with conditions');
  assert.ok(ff.calls.every((c) => !('partnerWide' in c.body)));
});

test('an agent condition with an empty, blank or wrong-typed value does not count as scope (create and update)', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/create', respond: (req) => ({ status: 200, body: { ...RULE, ...req.body } }) },
    { match: 'lifecycle/update', respond: (req) => ({ status: 200, body: { ...RULE, ...req.body } }) },
  ]);
  const badValues = [
    { operator: 'eq', value: '' },
    { operator: 'eq', value: '   ' },
    { operator: 'eq', value: 123 },
    { operator: 'eq', value: ['a1'] },
    { operator: 'eq', value: null },
    { operator: 'in', value: [] },
    { operator: 'in', value: ['a1', ''] },
    { operator: 'in', value: [1] },
    { operator: 'in', value: 'a1' },
  ];
  for (const bad of badValues) {
    const eventConditions = [{ field: 'object.agent_id', ...bad }];
    await assert.rejects(
      () => mgmt.lifecycle.create(/** @type {any} */ ({ ...CREATE_BODY, eventConditions }), ADMIN_KS),
      (e) => e.code === 'lifecycle_unscoped',
      `create ${JSON.stringify(bad)}`,
    );
    await assert.rejects(
      () => mgmt.lifecycle.update(RULE.id, { eventConditions }, ADMIN_KS),
      (e) => e.code === 'lifecycle_unscoped',
      `update ${JSON.stringify(bad)}`,
    );
  }
  assert.equal(ff.calls.length, 0, 'the check fires before any HTTP call');
  await mgmt.lifecycle.create({ ...CREATE_BODY, eventConditions: [{ field: 'object.agent_id', operator: 'eq', value: '   ' }] }, ADMIN_KS, { partnerWide: true });
  assert.equal(ff.calls.length, 1, 'partnerWide skips the value check too');
});

const EMAIL_BODY = {
  ...CREATE_BODY, eventType: 'analysis_updated',
  action: { actionType: 'sendInsightEmail', recipients: ['u1'], presetType: 'conversationInsightExample' },
};
const KEYS_COND = { field: 'changed_keys', operator: 'has_all', value: ['SUMMARY', 'TOPIC'] };

test('lifecycle.create rejects a sendInsightEmail rule on analysis_updated without a changed_keys condition, before any network call', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/create', respond: (req) => ({ status: 200, body: { ...RULE, ...req.body } }) },
  ]);
  const unfiltered = [
    [AGENT_SCOPE[0]],
    [AGENT_SCOPE[0], { field: 'changed_keys', operator: 'has_all', value: [] }],
    [AGENT_SCOPE[0], { field: 'changed_keys', operator: 'has_all', value: ['SUMMARY', ''] }],
    [AGENT_SCOPE[0], { field: 'changed_keys', operator: 'not_empty', value: ['SUMMARY'] }],
    [AGENT_SCOPE[0], { field: 'changed_keys', operator: 'has_any', value: 'SUMMARY' }],
    [AGENT_SCOPE[0], { field: 'object.user_id', operator: 'eq', value: 'u1' }],
  ];
  for (const eventConditions of unfiltered) {
    await assert.rejects(
      () => mgmt.lifecycle.create(/** @type {any} */ ({ ...EMAIL_BODY, eventConditions }), ADMIN_KS),
      (e) => e.code === 'lifecycle_email_unfiltered' && e.name === 'KalturaError' && /emailOnEveryUpdate/.test(e.detail) && /changed_keys/.test(e.detail),
      JSON.stringify(eventConditions),
    );
  }
  assert.equal(ff.calls.length, 0, 'the check fires before any HTTP call');
});

test('lifecycle.create accepts an email rule with changed_keys (has_all or has_any), emailOnEveryUpdate:true, a session_ended email rule, and other actions on analysis_updated', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/create', respond: (req) => ({ status: 200, body: { ...RULE, ...req.body } }) },
  ]);
  await mgmt.lifecycle.create({ ...EMAIL_BODY, eventConditions: [AGENT_SCOPE[0], KEYS_COND] }, ADMIN_KS);
  await mgmt.lifecycle.create({ ...EMAIL_BODY, eventConditions: [AGENT_SCOPE[0], { ...KEYS_COND, operator: 'has_any' }] }, ADMIN_KS);
  await mgmt.lifecycle.create({ ...EMAIL_BODY, eventConditions: AGENT_SCOPE }, ADMIN_KS, { emailOnEveryUpdate: true });
  await mgmt.lifecycle.create({ ...EMAIL_BODY, eventType: 'session_ended', eventConditions: AGENT_SCOPE }, ADMIN_KS);
  await mgmt.lifecycle.create({ ...EMAIL_BODY, action: RULE.action, eventConditions: AGENT_SCOPE }, ADMIN_KS);
  assert.equal(ff.calls.length, 5);
  assert.equal('emailOnEveryUpdate' in ff.calls[2].body, false, 'the option is not sent');
});

test('lifecycle.update applies the email check to the action in the patch, else to the stored one', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/get', respond: () => ({ status: 200, body: RULE }) },
    { match: 'lifecycle/update', respond: (req) => ({ status: 200, body: { ...RULE, ...req.body } }) },
  ]);
  await assert.rejects(
    () => mgmt.lifecycle.update(RULE.id, { action: EMAIL_BODY.action, eventConditions: AGENT_SCOPE }, ADMIN_KS),
    (e) => e.code === 'lifecycle_email_unfiltered',
  );
  await assert.rejects(
    () => mgmt.lifecycle.update(RULE.id, { eventType: 'analysis_updated', action: EMAIL_BODY.action, eventConditions: AGENT_SCOPE }, ADMIN_KS),
    (e) => e.code === 'lifecycle_email_unfiltered',
  );
  assert.equal(ff.calls.length, 0, 'the check fires before any HTTP call');

  await mgmt.lifecycle.update(RULE.id, { action: EMAIL_BODY.action, eventConditions: [...AGENT_SCOPE, KEYS_COND] }, ADMIN_KS);
  await mgmt.lifecycle.update(RULE.id, { action: EMAIL_BODY.action, eventConditions: AGENT_SCOPE }, ADMIN_KS, { emailOnEveryUpdate: true });
  await mgmt.lifecycle.update(RULE.id, { eventType: 'session_ended', action: EMAIL_BODY.action, eventConditions: AGENT_SCOPE }, ADMIN_KS);
  await mgmt.lifecycle.update(RULE.id, { action: EMAIL_BODY.action }, ADMIN_KS);
  await mgmt.lifecycle.update(RULE.id, { eventConditions: AGENT_SCOPE }, ADMIN_KS);
  assert.equal(ff.calls.length, 6, 'five writes and one read');
  assert.equal('emailOnEveryUpdate' in ff.calls[1].body, false, 'the option is not sent');
});

const WEBHOOK_TYPES = ['sendWebhook', 'sendConversationWebhook'];
const webhookAction = (actionType) => ({ actionType, webhook: { appId: 'app', target: { url: 'https://hook.invalid/x' } } });

test('lifecycle.create and update refuse a webhook rule on analysis_updated without changed_keys, before any network call', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/create', respond: (req) => ({ status: 200, body: { ...RULE, ...req.body } }) },
    { match: 'lifecycle/update', respond: (req) => ({ status: 200, body: { ...RULE, ...req.body } }) },
  ]);
  const refused = (e) => e.code === 'lifecycle_webhook_unfiltered' && e.name === 'KalturaError' && /webhookOnEveryUpdate/.test(e.detail) && /changed_keys/.test(e.detail);
  for (const actionType of WEBHOOK_TYPES) {
    const action = webhookAction(actionType);
    await assert.rejects(() => mgmt.lifecycle.create({ ...EMAIL_BODY, action, eventConditions: AGENT_SCOPE }, ADMIN_KS), refused, actionType);
    await assert.rejects(() => mgmt.lifecycle.create({ ...EMAIL_BODY, action, eventConditions: AGENT_SCOPE }, ADMIN_KS, { emailOnEveryUpdate: true }), refused, 'the email opt-out does not cover webhooks');
    await assert.rejects(() => mgmt.lifecycle.update(RULE.id, { eventType: 'analysis_updated', action, eventConditions: AGENT_SCOPE }, ADMIN_KS), refused, actionType);
  }
  assert.equal(ff.calls.length, 0, 'the check fires before any HTTP call');

  for (const actionType of WEBHOOK_TYPES) {
    const action = webhookAction(actionType);
    await mgmt.lifecycle.create({ ...EMAIL_BODY, action, eventConditions: [AGENT_SCOPE[0], KEYS_COND] }, ADMIN_KS);
    await mgmt.lifecycle.create({ ...EMAIL_BODY, action, eventConditions: AGENT_SCOPE }, ADMIN_KS, { webhookOnEveryUpdate: true });
    await mgmt.lifecycle.create({ ...EMAIL_BODY, action, eventType: 'session_ended', eventConditions: AGENT_SCOPE }, ADMIN_KS);
    await mgmt.lifecycle.update(RULE.id, { action, eventConditions: AGENT_SCOPE }, ADMIN_KS, { webhookOnEveryUpdate: true });
    await mgmt.lifecycle.update(RULE.id, { eventType: 'session_ended', action, eventConditions: AGENT_SCOPE }, ADMIN_KS);
  }
  assert.equal(ff.calls.length, 10);
  assert.ok(ff.calls.every((c) => !('webhookOnEveryUpdate' in c.body)), 'the option is not sent');
});

test('lifecycle.update with no eventType reads the stored rule before refusing a webhook patch', async () => {
  let stored = 'session_ended';
  const { mgmt, ff } = harness([
    { match: 'lifecycle/get', respond: () => ({ status: 200, body: { ...RULE, eventType: stored } }) },
    { match: 'lifecycle/update', respond: (req) => ({ status: 200, body: { ...RULE, ...req.body } }) },
  ]);
  const patch = { action: webhookAction('sendConversationWebhook'), eventConditions: AGENT_SCOPE };
  await mgmt.lifecycle.update(RULE.id, patch, ADMIN_KS);
  assert.equal(ff.calls.length, 2, 'one read, one write');
  stored = 'analysis_updated';
  await assert.rejects(() => mgmt.lifecycle.update(RULE.id, patch, ADMIN_KS), (e) => e.code === 'lifecycle_webhook_unfiltered');
  assert.equal(ff.calls.length, 3, 'no write');
});

test('lifecycle.update with eventConditions and no action checks the stored rule', async () => {
  let stored = { ...RULE, eventType: 'analysis_updated', action: webhookAction('sendWebhook') };
  const { mgmt, ff } = harness([
    { match: 'lifecycle/get', respond: () => ({ status: 200, body: stored }) },
    { match: 'lifecycle/update', respond: (req) => ({ status: 200, body: { ...RULE, ...req.body } }) },
  ]);
  const writes = () => ff.calls.filter((c) => 'eventConditions' in (c.body || {})).length;
  await assert.rejects(() => mgmt.lifecycle.update(RULE.id, { eventConditions: AGENT_SCOPE }, ADMIN_KS), (e) => e.code === 'lifecycle_webhook_unfiltered');
  stored = { ...stored, action: EMAIL_BODY.action };
  await assert.rejects(() => mgmt.lifecycle.update(RULE.id, { eventConditions: AGENT_SCOPE }, ADMIN_KS), (e) => e.code === 'lifecycle_email_unfiltered');
  assert.equal(writes(), 0, 'no write');
  await mgmt.lifecycle.update(RULE.id, { eventConditions: AGENT_SCOPE }, ADMIN_KS, { emailOnEveryUpdate: true });
  await mgmt.lifecycle.update(RULE.id, { eventConditions: AGENT_SCOPE, eventType: 'session_ended' }, ADMIN_KS);
  const before = ff.calls.length;
  await mgmt.lifecycle.update(RULE.id, { eventConditions: [...AGENT_SCOPE, KEYS_COND] }, ADMIN_KS);
  assert.equal(ff.calls.length, before + 1, 'conditions that name a key need no read');
});

test('lifecycle.delete requires confirmPermanent, then deletes by id, returning {removed, success, _meta} (no in-use scan)', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/delete', respond: () => ({ status: 200, body: { success: true } }) },
  ]);
  await assert.rejects(() => mgmt.lifecycle.delete(RULE.id, ADMIN_KS, /** @type {any} */ ({})), (e) => e.code === 'confirmation_required');
  assert.equal(ff.calls.length, 0, 'no write before confirmation');

  const res = await mgmt.lifecycle.delete(RULE.id, ADMIN_KS, { confirmPermanent: true });
  assert.equal(res.removed, RULE.id);
  assert.equal(res.success, true);
  assert.match(res._meta.generatedAt, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  assert.equal(res._meta.scope, `lifecycle:${RULE.id}`);
  assert.match(ff.calls.at(-1).url, /lifecycle\/delete$/);
});

test('lifecycle.match rejects a bare {object} shape outside eventData BEFORE any network call, requires eventData object', async () => {
  const { mgmt, ff } = harness([]);
  await assert.rejects(() => mgmt.lifecycle.match('thread', 'session_ended', /** @type {any} */ (null), ADMIN_KS), (e) => e.code === 'bad_request');
  await assert.rejects(() => mgmt.lifecycle.match('thread', 'session_ended', /** @type {any} */ ('not-an-object'), ADMIN_KS), (e) => e.code === 'bad_request');
  assert.equal(ff.calls.length, 0);
});

test('lifecycle.match posts {objectType, eventType, eventData} and returns matchedRules[] (grouped preset + custom rule)', async () => {
  const { mgmt, ff } = harness([
    {
      match: 'lifecycle/match',
      respond: () => ({
        status: 200,
        body: {
          matchedRules: [
            {
              isGrouped: true, groupKey: '_default_all_kai_triggers',
              rules: [
                { id: 'preset__summary_on_session_ended', systemName: 'summary_on_session_ended', action: { actionType: 'systemInternalSummary' } },
                RULE,
              ],
            },
          ],
        },
      }),
    },
  ]);
  const res = await mgmt.lifecycle.match('thread', 'session_ended', { object: { agent_id: 'a1', thread_id: 't1', user_id: 'u1', origin: 0 }, changed_keys: ['SESSIONSUMMARY'] }, ADMIN_KS);
  assert.equal(res.matchedRules.length, 1);
  assert.equal(res.matchedRules[0].isGrouped, true);
  assert.equal(res.matchedRules[0].rules.some((r) => r.id.startsWith('preset__')), true);
  assert.deepEqual(ff.calls[0].body, {
    objectType: 'thread', eventType: 'session_ended', eventData: { object: { agent_id: 'a1', thread_id: 't1', user_id: 'u1', origin: 0 }, changed_keys: ['SESSIONSUMMARY'] },
  });
});

test('lifecycle.listObjects/listEvents/describeFields are one-call READ passthroughs', async () => {
  const { mgmt, ff } = harness([
    { match: 'lifecycle/listObjects', respond: () => ({ status: 200, body: { objects: [{ objectType: 'thread', description: 'A conversation thread' }] } }) },
    { match: 'lifecycle/listEvents', respond: (req) => ({ status: 200, body: { objectType: req.body.objectType, events: [{ eventType: 'session_ended', description: 'Fired when a session ends' }] } }) },
    { match: 'lifecycle/describeFields', respond: (req) => ({ status: 200, body: { objectType: req.body.objectType, eventType: req.body.eventType, fields: [{ path: 'object.status', type: 'number', description: 'status' }] } }) },
  ]);
  const objects = await mgmt.lifecycle.listObjects(ADMIN_KS);
  assert.deepEqual(objects.objects[0].objectType, 'thread');

  const events = await mgmt.lifecycle.listEvents('thread', ADMIN_KS);
  assert.equal(events.objectType, 'thread');
  assert.equal(ff.calls.find((c) => c.url.includes('lifecycle/listEvents')).body.objectType, 'thread');

  const fields = await mgmt.lifecycle.describeFields('thread', 'session_ended', ADMIN_KS);
  assert.equal(fields.eventType, 'session_ended');
  assert.deepEqual(ff.calls.find((c) => c.url.includes('lifecycle/describeFields')).body, { objectType: 'thread', eventType: 'session_ended' });
});

test('every lifecycle wire method asserts admin scope (rejects a conversation token)', async () => {
  const { mgmt } = harness([]);
  const convToken = { ks: 'djJ8conv', kind: 'conversation' };
  await assert.rejects(async () => mgmt.lifecycle.create({ name: 'x', systemName: 's', eventType: 'session_ended', objectType: 'thread', action: {} }, convToken), (e) => e.code === 'wrong_token_scope');
  await assert.rejects(async () => mgmt.lifecycle.get(RULE.id, convToken), (e) => e.code === 'wrong_token_scope');
  await assert.rejects(async () => mgmt.lifecycle.list(convToken), (e) => e.code === 'wrong_token_scope');
  await assert.rejects(async () => mgmt.lifecycle.update(RULE.id, { status: 'inactive' }, convToken), (e) => e.code === 'wrong_token_scope');
  await assert.rejects(async () => mgmt.lifecycle.delete(RULE.id, convToken, { confirmPermanent: true }), (e) => e.code === 'wrong_token_scope');
  await assert.rejects(async () => mgmt.lifecycle.match('thread', 'session_ended', {}, convToken), (e) => e.code === 'wrong_token_scope');
  await assert.rejects(async () => mgmt.lifecycle.listObjects(convToken), (e) => e.code === 'wrong_token_scope');
  await assert.rejects(async () => mgmt.lifecycle.listEvents('thread', convToken), (e) => e.code === 'wrong_token_scope');
  await assert.rejects(async () => mgmt.lifecycle.describeFields('thread', 'session_ended', convToken), (e) => e.code === 'wrong_token_scope');
});
