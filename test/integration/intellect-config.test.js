import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Management, SILENT_OPENING } from '../../src/management/index.js';
import { CAPABILITIES } from '../../src/management/capabilities.js';
import { IntellectConfig, EDITABLE_FIELDS, MODEL_IDS, THINKING_LEVELS } from '../../src/management/intellect-config.js';
import { fakeFetch } from '../fakes/fetch.js';

/**
 * G1 integration (fetch-fake): assert the EXACT `v1/intellect/update` bodies
 * for the intellects + intellect-config surface.
 */
const ADMIN = { ks: 'djJ8' + Buffer.from('v2|1234567|x').toString('base64url'), kind: 'admin', entitlementEnforced: false };
const PID = 1234567;

/** A representative stored intellect (server read façade). */
function fullDto(over = {}) {
  return {
    id: 1481, type: 'internal', status: 2,
    base_directive: 'You are Ron…',
    prompts: [{ key: 'goal', headerTemplate: 'Goal', value: 'Help', type: 'custom' }],
    glossary: 'ARR: Annual Recurring Revenue',
    capabilities: { avatar: 'on', use_web_search: 'off' },
    tool_ids: [],
    secrets: { EXISTING: '***' },
    allow_client_variables: false,
    partner_id: PID, user_id: 'u', created_at: 'x', updated_at: 'y',
    ...over,
  };
}

function mkMgmt(routes) {
  const f = fakeFetch(routes);
  const m = new Management({ partnerId: PID, adminSecret: 'a'.repeat(32), fetch: f });
  return { m, f, cfg: new IntellectConfig(m._ctx, m.intellects) };
}

const updateEcho = { match: '/v1/intellect/update', respond: (req) => ({ body: req.body }) };
const getDto = (over) => ({ match: '/v1/intellect/get', respond: () => ({ body: fullDto(over) }) });

// ─────────────────────────── capabilities (full-replace dict) ───────────────────────────

test('intellects.setCapability read-merge-writes the full dict, preserving siblings + status', async () => {
  const { m, f } = mkMgmt([getDto(), updateEcho]);
  await m.intellects.setCapability(1481, 'use_web_search', 'on', ADMIN);
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.equal(sent.capabilities.use_web_search, 'on');
  assert.equal(sent.capabilities.avatar, 'on', 'sibling preserved');
  assert.equal(sent.status, 2);
  assert.equal(sent.base_directive, 'You are Ron…', 'unrelated field preserved');
  assert.ok(!('partner_id' in sent) && !('created_at' in sent), 'read-only keys stripped');
});

test("intellects.setCapability('set_vars_tool','on') sends the full dict with set_vars_tool on", async () => {
  const { m, f } = mkMgmt([getDto(), updateEcho]);
  await m.intellects.setCapability(1481, 'set_vars_tool', 'on', ADMIN);
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.equal(sent.capabilities.set_vars_tool, 'on');
  assert.equal(sent.capabilities.avatar, 'on', 'sibling preserved');
  assert.equal(f.calls.length, 2, 'one read, one write');
});

test('intellects.setCapability refuses re-enabling a stored disabled without force', async () => {
  const { m } = mkMgmt([getDto({ capabilities: { external_video: 'disabled' } }), updateEcho]);
  await assert.rejects(() => m.intellects.setCapability(1481, 'external_video', 'on', ADMIN), (e) => e.code === 'capability_vetoed');
});

test('intellects.setCapability with force overrides the stored disabled', async () => {
  const { m, f } = mkMgmt([getDto({ capabilities: { external_video: 'disabled' } }), updateEcho]);
  await m.intellects.setCapability(1481, 'external_video', 'on', ADMIN, { force: true });
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.equal(sent.capabilities.external_video, 'on');
});

test('intellects.setCapability rejects an unknown capability with NO network call', async () => {
  const { m, f } = mkMgmt([getDto(), updateEcho]);
  await assert.rejects(() => m.intellects.setCapability(1481, 'not_a_cap', 'on', ADMIN), (e) => e.code === 'unknown_capability');
  assert.equal(f.calls.length, 0, 'aborted before any fetch');
});

test('intellects.resolveCapabilities resolves every capability with partner_config layer', async () => {
  const { m } = mkMgmt([getDto({ capabilities: { use_web_search: 'on' } })]);
  const r = await m.intellects.resolveCapabilities(1481, ADMIN);
  assert.equal(Object.keys(r.capabilities).length, CAPABILITIES.length);
  assert.equal(r.capabilities.use_web_search.state, 'on');
  assert.equal(r.capabilities.use_web_search.resolvedFrom, 'partner_config');
});

// ─────────────────────────── client variables / prompts ───────────────────────────

test('intellects.setClientVariablesEnabled re-sends the whole config flipping only the flag', async () => {
  const { m, f } = mkMgmt([getDto(), updateEcho]);
  await m.intellects.setClientVariablesEnabled(1481, true, ADMIN);
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.equal(sent.allow_client_variables, true);
  assert.equal(sent.prompts.length, 1, 'prompts preserved');
  assert.equal(sent.type, 'internal');
});

test('intellects.setPrompts lints, aborts on an error finding with NO write', async () => {
  const { m, f } = mkMgmt([getDto(), updateEcho]);
  // empty {{}} is a lint ERROR
  await assert.rejects(
    () => m.intellects.setPrompts(1481, [{ key: 'k', headerTemplate: 'H', value: 'Hello {{}}', type: 'custom' }], ADMIN),
    (e) => e.code === 'prompt_lint_failed',
  );
  assert.ok(!f.calls.some((c) => c.url.includes('/v1/intellect/update')), 'no write on lint failure');
});

test('intellects.setPrompts: a templated block condition fails lint with NO write; lint:false skips it', async () => {
  const { m, f } = mkMgmt([getDto(), updateEcho]);
  const prompts = [{ key: 'k', headerTemplate: 'H', value: 'v', type: 'custom', condition: '{{ sys__avatar_enabled }}' }];
  await assert.rejects(() => m.intellects.setPrompts(1481, prompts, ADMIN), (e) => e.code === 'prompt_lint_failed' && e.body.findings.some((x) => x.code === 'bad_condition'));
  assert.ok(!f.calls.some((c) => c.url.includes('/v1/intellect/update')), 'no write on a bad condition');
  await m.intellects.setPrompts(1481, prompts, ADMIN, { lint: false });
  assert.ok(f.calls.some((c) => c.url.includes('/v1/intellect/update')), 'lint:false writes');
});

test("intellects.setPrompts: a suspect condition warns, and 'strict' turns the warning into a failure", async () => {
  const { m, f } = mkMgmt([getDto(), updateEcho]);
  const prompts = [{ key: 'k', headerTemplate: 'H', value: 'v', type: 'custom', condition: 'a AND b' }];
  const r = await m.intellects.setPrompts(1481, prompts, ADMIN);
  assert.ok(r.lint.findings.some((x) => x.code === 'suspect_condition'));
  f.calls.length = 0;
  await assert.rejects(() => m.intellects.setPrompts(1481, prompts, ADMIN, { lint: 'strict' }), (e) => e.code === 'prompt_lint_failed');
  assert.ok(!f.calls.some((c) => c.url.includes('/v1/intellect/update')));
});

test('intellects.setPrompts accepts a Jinja filter prompt', async () => {
  const { m, f } = mkMgmt([getDto(), updateEcho]);
  const prompts = [{ key: 'name', headerTemplate: 'Your nickname is:', value: "{{ nick | default('Bananabot') }}", type: 'custom' }];
  const r = await m.intellects.setPrompts(1481, prompts, ADMIN);
  assert.ok(!r.lint.findings.some((x) => x.code === 'malformed_variable'));
  assert.equal(f.calls.filter((c) => c.url.includes('/v1/intellect/update')).length, 1);
});

test('intellects.setPrompts: toolVars names are not reported as unknown variables', async () => {
  const { m } = mkMgmt([getDto(), updateEcho]);
  const prompts = [{ key: 'k', headerTemplate: 'H', value: 'Plan {{plan}}', type: 'custom' }];
  const plain = await m.intellects.setPrompts(1481, prompts, ADMIN);
  assert.ok(plain.lint.findings.some((x) => x.code === 'unknown_variable'));
  await assert.rejects(() => m.intellects.setPrompts(1481, prompts, ADMIN, { lint: 'strict' }), (e) => e.code === 'prompt_lint_failed');
  const r = await m.intellects.setPrompts(1481, prompts, ADMIN, { toolVars: ['plan'], lint: 'strict' });
  assert.deepEqual(r.lint.findings, []);
});

test('intellects.add / update / create / patch refuse a templated prompt condition BEFORE any write', async () => {
  const { m, cfg, f } = mkMgmt([getDto(), updateEcho, { match: '/v1/intellect/add', respond: () => ({ body: { id: 99 } }) }]);
  const prompts = [{ key: 'k', headerTemplate: 'H', value: 'v', type: 'custom', condition: '{% if x %}1{% endif %}' }];
  const badRequest = (e) => e.code === 'bad_request' && /prompts\[0\]\.condition/.test(e.detail);
  await assert.rejects(() => m.intellects.add({ type: 'internal', status: 2, prompts }, ADMIN), badRequest);
  await assert.rejects(() => m.intellects.update({ id: 1481, type: 'internal', status: 2, prompts }, ADMIN), badRequest);
  await assert.rejects(() => m.intellects.create({ prompts }, ADMIN), badRequest);
  await assert.rejects(() => cfg.patch(1481, { prompts }, ADMIN), badRequest);
  assert.equal(f.calls.filter((c) => /\/v1\/intellect\/(add|update)$/.test(c.url)).length, 0, 'no write reached the server');
});

test('intellects.add / patch accept an unset (null) or bare prompt condition', async () => {
  const { m, cfg, f } = mkMgmt([getDto(), updateEcho, { match: '/v1/intellect/add', respond: () => ({ body: { id: 99 } }) }]);
  const prompts = [
    { key: 'a', headerTemplate: 'H', value: 'v', type: 'custom', condition: null },
    { key: 'b', headerTemplate: 'H', value: 'v', type: 'custom', condition: 'not sys__avatar_enabled' },
  ];
  await m.intellects.add({ type: 'internal', status: 2, prompts }, ADMIN);
  await cfg.patch(1481, { prompts }, ADMIN);
  assert.ok(f.calls.some((c) => c.url.includes('/v1/intellect/add')));
  assert.ok(f.calls.some((c) => c.url.includes('/v1/intellect/update')));
});

test('intellects.previewPrompt: conditionalKeys lists rendered blocks with a condition, skippedKeys the empty ones', async () => {
  const { m } = mkMgmt([getDto()]);
  const p = await m.intellects.previewPrompt(1481, ADMIN, {
    draftPrompts: [
      { key: 'plain', headerTemplate: 'P', value: 'v', type: 'custom' },
      { key: 'nulled', headerTemplate: 'N', value: 'v', type: 'custom', condition: null },
      { key: 'gated', headerTemplate: 'G', value: 'v', type: 'custom', condition: 'sys__avatar_enabled' },
      { key: 'empty', headerTemplate: 'E', value: '  ', type: 'custom', condition: 'sys__avatar_enabled' },
    ],
    draftBaseDirective: 'You are Ron.',
    draftGlossary: '',
    requestVars: {},
  });
  assert.deepEqual(p.conditionalKeys, ['gated']);
  assert.deepEqual(p.skippedKeys, ['empty']);
});

test('intellects.setPrompts publishes a clean prompt list (full-replace)', async () => {
  const { m, f } = mkMgmt([getDto(), updateEcho]);
  const prompts = [{ key: 'goal', headerTemplate: 'Goal', value: 'Be concise', type: 'custom' }];
  const r = await m.intellects.setPrompts(1481, prompts, ADMIN, { baseDirective: 'You are X', glossary: 'ARR: x' });
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.prompts, prompts);
  assert.equal(sent.base_directive, 'You are X');
  assert.equal(sent.glossary, 'ARR: x');
  assert.ok(r.lint.ok);
});

test('intellects.previewPrompt renders the author layer client-side', async () => {
  const { m } = mkMgmt([getDto()]);
  const p = await m.intellects.previewPrompt(1481, ADMIN, { requestVars: {} });
  assert.match(p.text, /## Goal/);
  assert.equal(p._meta.renderer, 'client-side-replica');
  assert.equal('warnings' in p, false, 'no reserved-var references in this DTO → no warnings');
});

// previewPrompt() must surface unresolvable reserved-variable
// references as warnings instead of failing silently.

test('intellects.previewPrompt: flags an unresolvable sys__user_obj.* reference in a draft prompt', async () => {
  const { m } = mkMgmt([getDto()]);
  const p = await m.intellects.previewPrompt(1481, ADMIN, {
    draftPrompts: [{ key: 'greet', headerTemplate: 'Greeting', value: 'Hi {{sys__user_obj.first_name}}', type: 'custom' }],
    draftBaseDirective: 'You are Ron.',
    draftGlossary: '',
    requestVars: {},
  });
  assert.equal(p.warnings.length, 1);
  assert.equal(p.warnings[0].code, 'reserved_user_attr_unresolved');
  assert.match(p.warnings[0].message, /sys__user_obj\.first_name/);
});

test('intellects.previewPrompt: no warnings when every reserved variable resolves', async () => {
  const { m } = mkMgmt([getDto()]);
  const p = await m.intellects.previewPrompt(1481, ADMIN, {
    draftPrompts: [{ key: 'greet', headerTemplate: 'Greeting', value: 'Hi {{sys__user_id}}', type: 'custom' }],
    draftBaseDirective: 'You are Ron.',
    draftGlossary: '',
    requestVars: { sys__user_id: 'learner-123' },
  });
  assert.equal('warnings' in p, false);
  assert.match(p.text, /Hi learner-123/);
});

test('intellects.snapshot → diffSnapshots detects modified + reorder', async () => {
  const { m } = mkMgmt([getDto()]);
  const a = await m.intellects.snapshot(1481, ADMIN, { label: 'before' });
  const b = JSON.parse(JSON.stringify(a));
  b.fields.prompts = [{ key: 'goal', headerTemplate: 'Goal', value: 'CHANGED', type: 'custom' }, { key: 'task', headerTemplate: 'T', value: 'v', type: 'custom' }];
  const d = m.intellects.diffSnapshots(a, b);
  assert.deepEqual(d.prompts.added, ['task']);
  assert.deepEqual(d.prompts.modified, ['goal']);
  assert.equal(d._meta.storage, 'client-side');
});

test('intellects.restore writes back the snapshot author layer (skips secrets), including capabilities via a second write', async () => {
  const { m, f } = mkMgmt([getDto(), updateEcho]);
  const snap = await m.intellects.snapshot(1481, ADMIN);
  f.calls.length = 0;
  const r = await m.intellects.restore(snap, ADMIN);
  assert.ok(r.written.includes('prompts'));
  assert.ok(r.written.includes('capabilities'));
  assert.ok(!('secrets' in r.written), 'secrets never in the written list');
  // setPrompts's own write has no capabilities option, so restoring both fields
  // (the default) is TWO /v1/intellect/update calls, not one — regression guard
  // for the bug where `written` claimed capabilities were restored but nothing
  // was ever actually sent.
  const updates = f.calls.filter((c) => c.url.includes('/v1/intellect/update'));
  assert.equal(updates.length, 2, 'prompts and capabilities are separate writes');
  assert.equal(updates[0].body.base_directive, 'You are Ron…');
  assert.deepEqual(updates[1].body.capabilities, { avatar: 'on', use_web_search: 'off' }, 'capabilities actually sent, not silently dropped');
  assert.deepEqual(r.capabilities, { avatar: 'on', use_web_search: 'off' });
});

test('intellects.restore({fields:["capabilities"]}) skips setPrompts entirely and still restores capabilities', async () => {
  const { m, f } = mkMgmt([getDto(), updateEcho]);
  const snap = await m.intellects.snapshot(1481, ADMIN);
  f.calls.length = 0;
  const r = await m.intellects.restore(snap, ADMIN, { fields: ['capabilities'] });
  assert.deepEqual(r.written, ['capabilities']);
  const updates = f.calls.filter((c) => c.url.includes('/v1/intellect/update'));
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].body.capabilities, { avatar: 'on', use_web_search: 'off' });
});

// ─────────────────────────── create defaults ───────────────────────────

test('intellects.create applies defaults + echoes resolved type; rejects url/protocol (external/BYO-LLM is unwired)', async () => {
  const { m, f } = mkMgmt([{ match: '/v1/intellect/add', respond: () => ({ body: { id: 99 } }) }]);
  const r = await m.intellects.create({}, ADMIN);
  assert.equal(r.type, 'internal');
  assert.equal(r.status, 2);
  assert.equal(r.configId, 99);
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/add')).body;
  assert.equal(sent.type, 'internal');
  assert.equal(sent.status, 2);
  // url/protocol (the external BYO-LLM type) has no converse-time delegation → rejected.
  await assert.rejects(() => m.intellects.create({ url: 'https://x' }, ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => m.intellects.create({ protocol: 'openai-compatible' }, ADMIN), (e) => e.code === 'bad_request');
});

// ─────────────────────────── intellect-config facade ───────────────────────────

test('intellectConfig.patch rejects an unknown (non-editable) key BEFORE any update', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  await assert.rejects(() => cfg.patch(1481, { not_a_field: { x: 1 } }, ADMIN), (e) => e.code === 'bad_request' && /not an editable/.test(e.detail) && /model_configuration/.test(e.detail));
  assert.ok(!f.calls.some((c) => c.url.includes('/v1/intellect/update')), 'no write for an unknown key');
});

test('intellectConfig.patch accepts every EDITABLE_FIELDS key and still rejects a type change', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  const patch = {};
  for (const k of EDITABLE_FIELDS) patch[k] = k === 'capabilities' || k === 'secrets' ? {} : null;
  patch.status = 2; patch.name = 'n'; patch.prompts = []; patch.capabilities = { avatar: 'on' };
  await cfg.patch(1481, patch, ADMIN);
  assert.ok(f.calls.some((c) => c.url.includes('/v1/intellect/update')));
  f.calls.length = 0;
  await assert.rejects(() => cfg.patch(1481, { type: 'external' }, ADMIN), (e) => e.code === 'bad_request' && /immutable/i.test(e.detail));
  assert.ok(!f.calls.some((c) => c.url.includes('/v1/intellect/update')));
});

test('intellectConfig.setCapabilities delegates the full-replace merge (no duplicated logic)', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  await cfg.setCapabilities(1481, { include_sources: 'on' }, ADMIN);
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.equal(sent.capabilities.include_sources, 'on');
  assert.equal(sent.capabilities.avatar, 'on', 'sibling preserved via mergeCapabilityWrite');
});

test('intellectConfig.setToolIds writes the tool_ids reference list directly (plain array, no merge)', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  const r = await cfg.setToolIds(1481, ['tool-1', 'tool-2'], ADMIN);
  assert.equal(r.applied, true);
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.tool_ids, ['tool-1', 'tool-2']);
});

test('intellectConfig.setToolIds rejects a non-string-array BEFORE any network', async () => {
  const { cfg, f } = mkMgmt([getDto()]);
  await assert.rejects(() => cfg.setToolIds(1481, [1, 2], ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => cfg.setToolIds(1481, ['ok', ''], ADMIN), (e) => e.code === 'bad_request');
  assert.equal(f.calls.length, 0);
});

test('intellectConfig.setToolIds and setThreadStartTools accept the {id, condition} read-back shape and check the condition', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho, getDto(), updateEcho]);
  const refs = [{ id: 'tool-1', condition: null }, { id: 'tool-2', condition: 'sys__avatar_enabled' }, 'tool-3'];
  await cfg.setToolIds(1481, refs, ADMIN);
  await cfg.setThreadStartTools(1481, refs, ADMIN);
  const sent = f.calls.filter((c) => c.url.includes('/v1/intellect/update')).map((c) => c.body);
  assert.deepEqual(sent[0].tool_ids, refs);
  assert.deepEqual(sent[1].thread_start_tools, refs);
  const n = f.calls.length;
  await assert.rejects(() => cfg.setToolIds(1481, [{ id: 'a', condition: '{{ x }}' }], ADMIN), (e) => e.code === 'bad_request' && /condition/.test(e.detail));
  await assert.rejects(() => cfg.setToolIds(1481, [{ id: 'a', mode: 'x' }], ADMIN), (e) => e.code === 'bad_request' && /mode/.test(e.detail));
  await assert.rejects(() => cfg.setToolIds(1481, [{ condition: 'x' }], ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => cfg.setThreadStartTools(1481, ['a', { id: 'a' }], ADMIN), (e) => e.code === 'bad_request' && /unique/i.test(e.detail));
  assert.equal(f.calls.length, n, 'rejected before any network call');
});

test('intellectConfig.setSkillIds writes the skill_ids reference list directly (plain array, no merge)', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  const r = await cfg.setSkillIds(1481, [{ id: 'skill-1', mode: 'adhoc' }, { id: 'skill-2', mode: 'preloaded' }], ADMIN);
  assert.equal(r.applied, true);
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.skill_ids, [{ id: 'skill-1', mode: 'adhoc' }, { id: 'skill-2', mode: 'preloaded' }]);
  assert.ok(!f.calls.some((c) => c.url.includes('/partner-config')), 'writes via the intellect DTO, never partner-config');
});

test('intellectConfig.setSkillIds accepts [] to detach every skill', async () => {
  const { cfg, f } = mkMgmt([getDto({ skill_ids: [{ id: 'skill-1', mode: 'adhoc' }] }), updateEcho]);
  const r = await cfg.setSkillIds(1481, [], ADMIN);
  assert.equal(r.applied, true);
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.skill_ids, []);
});

test('intellectConfig.setSkillIds rejects a bad mode, a missing id, or a non-array BEFORE any network', async () => {
  const { cfg, f } = mkMgmt([getDto()]);
  await assert.rejects(() => cfg.setSkillIds(1481, /** @type {any} */ ('nope'), ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => cfg.setSkillIds(1481, [{ id: 'skill-1', mode: 'always_on' }], ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => cfg.setSkillIds(1481, [{ mode: 'adhoc' }], ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => cfg.setSkillIds(1481, [{ id: '', mode: 'adhoc' }], ADMIN), (e) => e.code === 'bad_request');
  assert.equal(f.calls.length, 0);
});

test('intellectConfig.setSecrets re-sends prior secrets as the mask sentinel + rejects literal mask', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  await cfg.setSecrets(1481, { NEW_KEY: 'sk_live_x' }, ADMIN);
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.equal(sent.secrets.EXISTING, '***', 'prior secret kept via mask sentinel');
  assert.equal(sent.secrets.NEW_KEY, 'sk_live_x');
  await assert.rejects(() => cfg.setSecrets(1481, { X: '***' }, ADMIN), (e) => e.code === 'bad_request');
});

test('intellectConfig.setSecrets rejects a value starting with enc:', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  await assert.rejects(
    () => cfg.setSecrets(1481, { X: 'enc:abc' }, ADMIN),
    (e) => e.code === 'bad_request' && /cannot start with "enc:"/.test(e.detail),
  );
  assert.equal(f.calls.length, 0);
});

test('intellectConfig.listSecretNames returns names only (never values)', async () => {
  const { cfg } = mkMgmt([getDto({ secrets: { A: '***', B: '***' } })]);
  const r = await cfg.listSecretNames(1481, ADMIN);
  assert.deepEqual(r.names, ['A', 'B']);
  assert.ok(!JSON.stringify(r).includes('sk_'), 'no values present');
});

const storedForm = (over) => ({ id: 3, title: 'Demo', secondary_title: 'Sub', purpose: null, properties: [{ key: 'email', type: 'email' }], ...over });
const stored = (...forms) => getDto({ initialized_variables: { company: 'Acme', user_properties_forms: forms } });
const varsSent = (f) => f.calls.find((c) => c.url.includes('/v1/intellect/update')).body.initialized_variables;
const formsSent = (f) => varsSent(f).user_properties_forms;

test('intellectConfig.setUserPropertiesForms writes initialized_variables and keeps the other variables', async () => {
  const { cfg, f } = mkMgmt([getDto({ initialized_variables: { company: 'Acme' } }), updateEcho]);
  await cfg.setUserPropertiesForms(1481, [{ title: 'Demo', properties: [{ key: 'email', type: 'email' }] }], ADMIN);
  assert.deepEqual(varsSent(f), { company: 'Acme', user_properties_forms: [{ title: 'Demo', properties: [{ key: 'email', type: 'email' }] }] });
  assert.equal(f.calls.length, 2, 'one read, one write');
});

test('intellectConfig.setUserPropertiesForms works when initialized_variables is null', async () => {
  const { cfg, f } = mkMgmt([getDto({ initialized_variables: null }), updateEcho]);
  await cfg.setUserPropertiesForms(1481, { properties: [{ key: 'email' }] }, ADMIN);
  assert.deepEqual(varsSent(f), { user_properties_forms: [{ properties: [{ key: 'email', type: 'text' }] }] });
});

test('intellectConfig.clearUserPropertiesForms removes the forms and keeps the other variables', async () => {
  const { cfg, f } = mkMgmt([stored(storedForm()), updateEcho]);
  await cfg.clearUserPropertiesForms(1481, ADMIN);
  assert.deepEqual(varsSent(f), { company: 'Acme' });
});

test('intellectConfig.setUserPropertiesForms keeps the stored id of the form with the same title', async () => {
  const { cfg, f } = mkMgmt([stored(storedForm(), storedForm({ id: 9, title: 'Other' })), updateEcho]);
  await cfg.setUserPropertiesForms(1481, [{ title: 'Demo', properties: [{ key: 'phone', type: 'phone' }] }], ADMIN);
  assert.equal(formsSent(f)[0].id, 3);
});

test('intellectConfig.setUserPropertiesForms matches a form without a title by its field keys', async () => {
  const { cfg, f } = mkMgmt([stored(storedForm({ properties: [{ key: 'a' }, { key: 'b' }] }), storedForm({ id: 9 })), updateEcho]);
  await cfg.setUserPropertiesForms(1481, [{ properties: [{ key: 'b' }, { key: 'a', required: true }] }], ADMIN);
  assert.equal(formsSent(f)[0].id, 3);
});

test('intellectConfig.setUserPropertiesForms sends an explicit id unchanged and does not reuse it', async () => {
  const { cfg, f } = mkMgmt([stored(storedForm()), updateEcho]);
  await cfg.setUserPropertiesForms(1481, [
    { id: 3, title: 'New', properties: [{ key: 'a' }] },
    { title: 'Demo', properties: [{ key: 'b' }] },
  ], ADMIN);
  assert.equal(formsSent(f)[0].id, 3);
  assert.ok(!('id' in formsSent(f)[1]));
});

test('intellectConfig.setUserPropertiesForms does not guess an id when the match is not one to one', async () => {
  const two = mkMgmt([stored(storedForm({ id: 3 }), storedForm({ id: 4 })), updateEcho]);
  await two.cfg.setUserPropertiesForms(1481, [{ title: 'Demo', properties: [{ key: 'a' }] }], ADMIN);
  assert.ok(!('id' in formsSent(two.f)[0]));

  const same = mkMgmt([stored(storedForm()), updateEcho]);
  await same.cfg.setUserPropertiesForms(1481, [
    { title: 'Demo', properties: [{ key: 'a' }] },
    { title: 'Demo', properties: [{ key: 'b' }] },
  ], ADMIN);
  assert.ok(formsSent(same.f).every((x) => !('id' in x)));
});

test('intellectConfig.setUserPropertiesForms ignores a stored id that is not a non-negative integer', async () => {
  const { cfg, f } = mkMgmt([stored(storedForm({ id: null })), updateEcho]);
  await cfg.setUserPropertiesForms(1481, [{ title: 'Demo', properties: [{ key: 'a' }] }], ADMIN);
  assert.ok(!('id' in formsSent(f)[0]));
});

test('intellectConfig.setUserPropertiesForms validates before any network call', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  await assert.rejects(() => cfg.setUserPropertiesForms(1481, [{ title: 5, properties: [{ key: 'a' }] }], ADMIN), (e) => e.code === 'bad_request');
  assert.equal(f.calls.length, 0);
});

test('intellectConfig.patch writes initialized_variables', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  await cfg.patch(1481, { initialized_variables: { company: 'Acme' } }, ADMIN);
  assert.deepEqual(varsSent(f), { company: 'Acme' });
});

test('intellectConfig.setMetadata patches only the supplied row fields', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  await cfg.setMetadata(1481, { name: 'New Name', tags: ['qa'] }, ADMIN);
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.equal(sent.name, 'New Name');
  assert.deepEqual(sent.tags, ['qa']);
});

test('intellectConfig.setKnowledgeIds writes ungated via the update DTO (no partner-config probe)', async () => {
  // knowledge_ids is in the v1/intellect/update DTO allow-list and writes
  // with NO partner-config/update and NO 403. setKnowledgeIds must NOT probe any gate.
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  const r = await cfg.setKnowledgeIds(1481, [7], ADMIN);
  assert.equal(r.applied, true);
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.knowledge_ids, [7]);
  assert.ok(!f.calls.some((c) => c.url.includes('/partner-config')), 'writes via the intellect DTO, never partner-config');
});

test('intellectConfig.setKnowledgeIds rejects >1 id BEFORE any network', async () => {
  const { cfg, f } = mkMgmt([getDto()]);
  await assert.rejects(() => cfg.setKnowledgeIds(1481, [1, 2], ADMIN), (e) => e.code === 'bad_request');
  assert.equal(f.calls.length, 0);
});

test('intellectConfig.describe returns every EDITABLE_FIELDS key (null when the server did not echo it) and no readOnly', async () => {
  const { cfg } = mkMgmt([getDto({ opening_phrase: 'Hi {{ user_name }}' })]);
  const d = await cfg.describe(1481, ADMIN);
  assert.equal(d.type, 'internal');
  assert.deepEqual(Object.keys(d), ['type', 'editable', 'capabilityNames', '_meta']);
  assert.equal('readOnly' in d, false);
  assert.deepEqual(Object.keys(d.editable).sort(), [...EDITABLE_FIELDS].sort());
  assert.equal(Object.keys(d.editable).length, 20);
  assert.deepEqual(d.editable.secrets, { names: ['EXISTING'] }, 'secrets editable shows NAMES only');
  assert.equal(d.editable.opening_phrase, 'Hi {{ user_name }}');
  assert.equal(d.editable.model_configuration, null, 'absent on the DTO → null');
  assert.equal(d.capabilityNames.length, CAPABILITIES.length);
  assert.ok(d.capabilityNames.includes('think_process'));
  assert.ok(d.capabilityNames.includes('set_vars_tool'));
});

// ─────────────────────────── new customer-writable fields ───────────────────────────

test('intellectConfig.setThreadStartTools writes the ordered id list; [] clears; patch({thread_start_tools:null}) also clears', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  const r = await cfg.setThreadStartTools(1481, ['tool-a', 'tool-b'], ADMIN);
  assert.equal(r.applied, true);
  assert.equal(r._meta.source, 'genie/intellect.thread_start_tools');
  let sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.thread_start_tools, ['tool-a', 'tool-b']);
  assert.equal(sent.base_directive, 'You are Ron…', 'siblings preserved');
  f.calls.length = 0;
  await cfg.setThreadStartTools(1481, [], ADMIN);
  sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.thread_start_tools, []);
  f.calls.length = 0;
  await cfg.patch(1481, { thread_start_tools: null }, ADMIN);
  sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.equal(sent.thread_start_tools, null);
});

test('intellectConfig.setThreadStartTools rejects non-array (incl. null), empty ids, non-strings, duplicates BEFORE any network', async () => {
  const { cfg, f } = mkMgmt([getDto()]);
  await assert.rejects(() => cfg.setThreadStartTools(1481, /** @type {any} */ ('tool-a'), ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => cfg.setThreadStartTools(1481, /** @type {any} */ (null), ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => cfg.setThreadStartTools(1481, ['tool-a', ''], ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => cfg.setThreadStartTools(1481, /** @type {any} */ ([1]), ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => cfg.setThreadStartTools(1481, ['tool-a', 'tool-a'], ADMIN), (e) => e.code === 'bad_request' && /unique/i.test(e.detail));
  assert.equal(f.calls.length, 0);
});

test('intellectConfig.setModelConfiguration writes a validated object; null resets to backend defaults', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  const config = { model_id: 'gemini-2.5-flash', max_output_tokens: 512, thinking_level: 'low', temperature: 0.3 };
  const r = await cfg.setModelConfiguration(1481, config, ADMIN);
  assert.equal(r.applied, true);
  assert.equal(r._meta.source, 'genie/intellect.model_configuration');
  let sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.model_configuration, config);
  f.calls.length = 0;
  await cfg.setModelConfiguration(1481, { model_id: MODEL_IDS[0] }, ADMIN);
  sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.model_configuration, { model_id: MODEL_IDS[0] }, 'partial object allowed');
  f.calls.length = 0;
  await cfg.setModelConfiguration(1481, null, ADMIN);
  sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.equal(sent.model_configuration, null);
  f.calls.length = 0;
  const modern = { model_id: 'us.anthropic.claude-sonnet-5', thinking_level: 'medium', include_thoughts: true };
  await cfg.setModelConfiguration(1481, modern, ADMIN);
  sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.model_configuration, modern, 'sonnet-5 id, medium level and include_thoughts sent verbatim');
});

test('intellectConfig.setModelConfiguration sends every MODEL_IDS entry verbatim', async () => {
  for (const model_id of MODEL_IDS) {
    const { cfg, f } = mkMgmt([getDto(), updateEcho]);
    await cfg.setModelConfiguration(1481, { model_id }, ADMIN);
    const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
    assert.deepEqual(sent.model_configuration, { model_id });
  }
});

test('intellectConfig.setModelConfiguration writes back the object a read returns: nulls left out, labels and type kept', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  const readBack = { model_id: null, provider: null, max_output_tokens: null, thinking_level: 'low', temperature: 0.2, labels: null, include_thoughts: false };
  await cfg.setModelConfiguration(1481, /** @type {any} */ (readBack), ADMIN);
  let sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.model_configuration, { thinking_level: 'low', temperature: 0.2, include_thoughts: false });
  f.calls.length = 0;
  await cfg.setModelConfiguration(1481, /** @type {any} */ ({ type: 'llm', labels: { tier: 'a' }, model_id: 'claude-haiku-5-5' }), ADMIN);
  sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.model_configuration, { type: 'llm', labels: { tier: 'a' }, model_id: 'claude-haiku-5-5' });
});

test('intellectConfig.setModelConfiguration sends a model id that is not in MODEL_IDS', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  await cfg.setModelConfiguration(1481, { model_id: 'my-custom-model' }, ADMIN);
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.model_configuration, { model_id: 'my-custom-model' });
});

test('intellectConfig.setModelConfiguration accepts every THINKING_LEVELS value and a boolean include_thoughts', async () => {
  for (const thinking_level of THINKING_LEVELS) {
    const { cfg, f } = mkMgmt([getDto(), updateEcho]);
    await cfg.setModelConfiguration(1481, { thinking_level, include_thoughts: false }, ADMIN);
    const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
    assert.deepEqual(sent.model_configuration, { thinking_level, include_thoughts: false });
  }
});

test('intellectConfig.setModelConfiguration rejects bad values BEFORE any network', async () => {
  const { cfg, f } = mkMgmt([getDto()]);
  const bad = (config, re) => assert.rejects(() => cfg.setModelConfiguration(1481, /** @type {any} */ (config), ADMIN), (e) => e.code === 'bad_request' && (!re || re.test(e.detail)));
  await bad('gemini-2.5-flash');
  await bad([]);
  await bad({ model_id: '' }, /model_id must be a non-empty string/);
  await bad({ model_id: '   ' }, /model_id must be a non-empty string/);
  await bad({ model_id: 42 }, /model_id must be a non-empty string/);
  await bad({ max_output_tokens: 0 }, /max_output_tokens/);
  await bad({ max_output_tokens: 1.5 }, /max_output_tokens/);
  await bad({ thinking_level: 'xhigh' }, /thinking_level must be one of none\/minimal\/low\/medium\/high/);
  await bad({ include_thoughts: 'yes' }, /include_thoughts must be true or false/);
  await bad({ include_thoughts: 1 }, /include_thoughts must be true or false/);
  await bad({ temperature: 1.5 }, /temperature/);
  await bad({ temperature: -0.1 }, /temperature/);
  await bad({ temperature: NaN }, /temperature/);
  await bad({ temperature: '0.5' }, /temperature/);
  await bad({ top_p: 0.9 }, /unknown key/i);
  await bad({ provider: 'bogus' }, /provider must be one of vertex\/bedrock/);
  await bad({ provider: 'Vertex' }, /provider must be one of vertex\/bedrock/);
  await bad({ provider: '' }, /provider must be one of vertex\/bedrock/);
  await bad({ provider: 1 }, /provider must be one of vertex\/bedrock/);
  await bad({ provider: ['vertex'] }, /provider must be one of vertex\/bedrock/);
  await bad({ model_id: 'gemini-2.5-flash', provider: 'bogus' }, /provider/);
  await bad({ providers: 'vertex' }, /unknown key "providers"/i);
  assert.equal(f.calls.length, 0);
});

test('intellectConfig.setModelConfiguration accepts provider vertex or bedrock and sends it with the other keys', async () => {
  for (const provider of ['vertex', 'bedrock']) {
    const { cfg, f } = mkMgmt([getDto(), updateEcho]);
    const config = { model_id: 'gemini-2.5-flash', provider, temperature: 0.3 };
    const r = await cfg.setModelConfiguration(1481, config, ADMIN);
    assert.equal(r.applied, true);
    const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
    assert.deepEqual(sent.model_configuration, config);
    assert.equal(r.result.model_configuration.provider, provider, 'the update response echoes provider');
  }
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  await cfg.setModelConfiguration(1481, { provider: 'bedrock' }, ADMIN);
  assert.deepEqual(f.calls.find((c) => c.url.includes('/v1/intellect/update')).body.model_configuration, { provider: 'bedrock' }, 'provider alone is a valid config');
});

test('intellectConfig.setOpeningPhrase writes the Jinja2 phrase; null clears; "" is rejected with a hint', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  const r = await cfg.setOpeningPhrase(1481, 'Hello {{ user_name }}, how can I help you today?', ADMIN);
  assert.equal(r.applied, true);
  assert.equal(r._meta.source, 'genie/intellect.opening_phrase');
  let sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.equal(sent.opening_phrase, 'Hello {{ user_name }}, how can I help you today?');
  f.calls.length = 0;
  await cfg.setOpeningPhrase(1481, null, ADMIN);
  sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.equal(sent.opening_phrase, null);
  f.calls.length = 0;
  await assert.rejects(() => cfg.setOpeningPhrase(1481, '', ADMIN), (e) => e.code === 'bad_request' && /Pass null/.test(e.detail));
  await assert.rejects(() => cfg.setOpeningPhrase(1481, '   ', ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => cfg.setOpeningPhrase(1481, /** @type {any} */ (42), ADMIN), (e) => e.code === 'bad_request');
  assert.equal(f.calls.length, 0);
});

test('intellectConfig.setOpeningPhrase accepts SILENT_OPENING and writes it verbatim', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  const r = await cfg.setOpeningPhrase(1481, SILENT_OPENING, ADMIN);
  assert.equal(r.applied, true);
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.equal(sent.opening_phrase, '-');
});

// Developer example: a personalized opening. The phrase is a Jinja2 template the
// server renders once per session over the client's `requestVars` (once
// `intellects.setClientVariablesEnabled(configId, true, ks)` is on) and the
// reserved `sys__*` variables. A missing variable renders as empty text, so the
// optional one is guarded with `{% if %}`. The SDK stores the template verbatim;
// nothing is rendered client-side. Guide: docs/START-THE-CONVERSATION.md § Personalize the opening.
test('intellectConfig.setOpeningPhrase stores a guarded Jinja2 conditional verbatim (personalized opening example)', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  const template = '{% if user_name %}Welcome back, {{ user_name }}. Shall we pick up where we left off?{% else %}Hello there! What brings you here today?{% endif %}';
  const r = await cfg.setOpeningPhrase(1481, template, ADMIN);
  assert.equal(r.applied, true);
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.equal(sent.opening_phrase, template, 'the template goes to the server untouched; rendering happens there, per session');
  assert.equal(Object.hasOwn(sent, 'openingPhrase'), false, 'the avatar field name never appears on the intellect write');
});

test('intellectConfig.setAvatarSummaryConfig writes a validated object; null clears', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  const config = {
    prompt: 'Summarize the call for a sales rep.',
    analysis: { overview: 'One paragraph overview', sentiment: 'One word sentiment' },
    template: '{{ overview }} / {{ sentiment }}',
    content_type: 'text',
  };
  const r = await cfg.setAvatarSummaryConfig(1481, config, ADMIN);
  assert.equal(r.applied, true);
  assert.equal(r._meta.source, 'genie/intellect.avatar_summary_config');
  let sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.avatar_summary_config, config);
  f.calls.length = 0;
  // template over the default `summary` key when analysis is unset
  await cfg.setAvatarSummaryConfig(1481, { template: '<p>{{ summary }}</p>', content_type: 'html' }, ADMIN);
  sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.avatar_summary_config, { template: '<p>{{ summary }}</p>', content_type: 'html' });
  f.calls.length = 0;
  await cfg.setAvatarSummaryConfig(1481, null, ADMIN);
  sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.equal(sent.avatar_summary_config, null);
});

test('intellectConfig.setAvatarSummaryConfig sends a template with a variable that is not an analysis key, and warns', async () => {
  const warnings = [];
  const f = fakeFetch([getDto(), updateEcho]);
  const m = new Management({ partnerId: PID, adminSecret: 'a'.repeat(32), fetch: f, logger: (level, msg) => warnings.push([level, msg]) });
  const cfg = m.intellectConfig;
  const template = '{{ summary }} VISITOR={{ visitor_name }} {{ visitor_name | upper }}';
  await cfg.setAvatarSummaryConfig(1481, { template }, ADMIN);
  assert.equal(f.calls.find((c) => c.url.includes('/v1/intellect/update')).body.avatar_summary_config.template, template);
  const own = warnings.filter(([, msg]) => /setAvatarSummaryConfig/.test(msg));
  assert.equal(own.length, 1);
  assert.equal(own[0][0], 'warn');
  assert.match(own[0][1], /"visitor_name", not an analysis key \(summary\).*whole summary/);
  warnings.length = 0;
  await cfg.setAvatarSummaryConfig(1481, { analysis: { overview: 'x' }, template: '{{ overview }}' }, ADMIN);
  assert.deepEqual(warnings.filter(([, msg]) => /setAvatarSummaryConfig/.test(msg)), []);
});

test('intellectConfig.setAvatarSummaryConfig rejects bad shapes BEFORE any network', async () => {
  const { cfg, f } = mkMgmt([getDto()]);
  const bad = (config, re) => assert.rejects(() => cfg.setAvatarSummaryConfig(1481, /** @type {any} */ (config), ADMIN), (e) => e.code === 'bad_request' && (!re || re.test(e.detail)));
  await bad('text');
  await bad({ prompt: '' }, /prompt/);
  await bad({ content_type: 'markdown' }, /content_type/);
  await bad({ analysis: {} }, /analysis/);
  await bad({ analysis: { overview: '' } }, /analysis/);
  await bad({ analysis: ['overview'] }, /analysis/);
  await bad({ template: '' }, /template/);
  await bad({ extra: 1 }, /unknown key/i);
  assert.equal(f.calls.length, 0);
});

test('intellectConfig.setAvatarSummaryConfig template check reads the identifier before any Jinja2 filter and stays linear on adversarial input', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  const analysis = { overview: 'x', items: 'y' };
  const template = '{{ overview | upper }} {{items|join(", ")}}';
  await cfg.setAvatarSummaryConfig(1481, { analysis, template }, ADMIN);
  assert.equal(f.calls.filter((c) => c.url.includes('/v1/intellect/update')).length, 1);
  const evil = `{{{{A${'0'.repeat(100_000)}`;
  const t0 = Date.now();
  await cfg.setAvatarSummaryConfig(1481, { analysis, template: evil }, ADMIN);
  assert.ok(Date.now() - t0 < 1000, 'template scan must not be polynomial in the template length');
});

test('intellectConfig.setSkillIds passes adhoc-save + condition through and rejects a bad condition or unknown entry key', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  const skills = [{ id: 'skill-1', mode: 'adhoc-save', condition: 'sys__avatar_enabled' }];
  await cfg.setSkillIds(1481, skills, ADMIN);
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.skill_ids, skills);
  await cfg.setSkillIds(1481, [{ id: 'skill-1', mode: 'adhoc', condition: null }], ADMIN); // the server echoes an unset condition as null
  f.calls.length = 0;
  await assert.rejects(() => cfg.setSkillIds(1481, [{ id: 'skill-1', mode: 'adhoc', condition: '' }], ADMIN), (e) => e.code === 'bad_request' && /condition/.test(e.detail));
  await assert.rejects(() => cfg.setSkillIds(1481, [{ id: 'skill-1', mode: 'adhoc', condition: 5 }], ADMIN), (e) => e.code === 'bad_request');
  for (const templated of ['{{ sys__avatar_enabled }}', '{{ not sys__avatar_enabled }}', '{% if x %}1{% endif %}']) {
    await assert.rejects(() => cfg.setSkillIds(1481, [{ id: 'skill-1', mode: 'adhoc', condition: templated }], ADMIN), (e) => e.code === 'bad_request' && /bare expression/.test(e.detail), templated);
  }
  await assert.rejects(() => cfg.setSkillIds(1481, [{ id: 'skill-1', mode: 'adhoc', when: 'x' }], ADMIN), (e) => e.code === 'bad_request' && /when/.test(e.detail));
  assert.equal(f.calls.length, 0);
});

test('intellectConfig.patch accepts force_language directly (display name or "" to clear)', async () => {
  const { cfg, f } = mkMgmt([getDto(), updateEcho]);
  await cfg.patch(1481, { force_language: 'Spanish' }, ADMIN);
  let sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.equal(sent.force_language, 'Spanish');
  f.calls.length = 0;
  await cfg.patch(1481, { force_language: '' }, ADMIN);
  sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.equal(sent.force_language, '');
});

test('patch + setters require an admin KS (scope guard)', async () => {
  const { cfg } = mkMgmt([getDto()]);
  const conv = { ks: 'djJ8conv', kind: 'conversation' };
  await assert.rejects(() => cfg.patch(1481, { glossary: 'x' }, conv), (e) => e.code === 'wrong_token_scope');
});

test('intellectConfig.setMcpServers validates the name→{url} map BEFORE any network, then patches mcp_servers', async () => {
  const { m, f } = mkMgmt([getDto(), updateEcho]);
  await assert.rejects(() => m.intellectConfig.setMcpServers(1481, /** @type {any} */ (null), ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => m.intellectConfig.setMcpServers(1481, /** @type {any} */ ([{ url: 'https://x' }]), ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => m.intellectConfig.setMcpServers(1481, { docs: /** @type {any} */ ('https://x') }, ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => m.intellectConfig.setMcpServers(1481, { docs: { url: 'not a url' } }, ADMIN), (e) => e.code === 'invalid_url');
  await assert.rejects(() => m.intellectConfig.setMcpServers(1481, { docs: { url: 'ftp://x.example' } }, ADMIN), (e) => e.code === 'invalid_url');
  assert.equal(f.calls.length, 0, 'no transport before validation passes');

  const res = await m.intellectConfig.setMcpServers(1481, { docs: { url: 'https://mcp.example.com/sse' } }, ADMIN);
  assert.equal(res.applied, true);
  assert.match(res._meta.generatedAt, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.mcp_servers, { docs: { url: 'https://mcp.example.com/sse' } });
});

test('intellectConfig.setMcpServers accepts {} to clear the server map', async () => {
  const { m, f } = mkMgmt([getDto({ mcp_servers: { docs: { url: 'https://old.example' } } }), updateEcho]);
  const res = await m.intellectConfig.setMcpServers(1481, {}, ADMIN);
  assert.equal(res.applied, true);
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.mcp_servers, {});
});

test('intellectConfig.setMcpServers translates headers/allowedTools/allowedPrompts/allowedResources camelCase→snake_case', async () => {
  const { m, f } = mkMgmt([getDto(), updateEcho]);
  const res = await m.intellectConfig.setMcpServers(1481, {
    docs: {
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer {{secrets.MCP_TOKEN}}' },
      allowedTools: ['search', 'fetch'],
      allowedPrompts: ['summarize'],
      allowedResources: ['file://readme'],
    },
  }, ADMIN);
  assert.equal(res.applied, true);
  const sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.mcp_servers, {
    docs: {
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer {{secrets.MCP_TOKEN}}' },
      allowed_tools: ['search', 'fetch'],
      allowed_prompts: ['summarize'],
      allowed_resources: ['file://readme'],
    },
  });
});

test('intellectConfig.setMcpServers passes transport through untouched, and omits it when not set', async () => {
  const { m, f } = mkMgmt([getDto(), updateEcho, getDto(), updateEcho]);
  await m.intellectConfig.setMcpServers(1481, { docs: { url: 'https://mcp.example.com/mcp', transport: 'sse' } }, ADMIN);
  let sent = f.calls.find((c) => c.url.includes('/v1/intellect/update')).body;
  assert.deepEqual(sent.mcp_servers, { docs: { url: 'https://mcp.example.com/mcp', transport: 'sse' } });

  await m.intellectConfig.setMcpServers(1481, { docs: { url: 'https://mcp.example.com/mcp' } }, ADMIN);
  sent = f.calls.filter((c) => c.url.includes('/v1/intellect/update')).at(-1).body;
  assert.ok(!('transport' in sent.mcp_servers.docs), 'transport omitted when not set — the backend defaults to streamable_http');
});

test('intellectConfig.setMcpServers rejects a bad headers/allowedTools/allowedPrompts/allowedResources/transport shape BEFORE any network', async () => {
  const { m, f } = mkMgmt([getDto(), updateEcho]);
  await assert.rejects(() => m.intellectConfig.setMcpServers(1481, { docs: { url: 'https://x', headers: 'nope' } }, ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => m.intellectConfig.setMcpServers(1481, { docs: { url: 'https://x', headers: { A: 1 } } }, ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => m.intellectConfig.setMcpServers(1481, { docs: { url: 'https://x', allowedTools: 'search' } }, ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => m.intellectConfig.setMcpServers(1481, { docs: { url: 'https://x', allowedTools: [''] } }, ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => m.intellectConfig.setMcpServers(1481, { docs: { url: 'https://x', allowedPrompts: [1] } }, ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => m.intellectConfig.setMcpServers(1481, { docs: { url: 'https://x', allowedResources: [null] } }, ADMIN), (e) => e.code === 'bad_request');
  await assert.rejects(() => m.intellectConfig.setMcpServers(1481, { docs: { url: 'https://x', transport: 'websocket' } }, ADMIN), (e) => e.code === 'bad_request');
  assert.equal(f.calls.length, 0, 'no transport before validation passes');
});

test('intellectConfig.setMcpServers rejects a server name outside [a-zA-Z0-9_-] BEFORE any network', async () => {
  const { m, f } = mkMgmt([getDto(), updateEcho]);
  for (const name of ['my server', 'jira.prod', 'a/b', '']) {
    await assert.rejects(() => m.intellectConfig.setMcpServers(1481, { [name]: { url: 'https://x' } }, ADMIN), (e) => e.code === 'bad_request');
  }
  assert.equal(f.calls.length, 0, 'no transport before validation passes');
});

test('intellectConfig.describe reports hasHeaders presence instead of a raw headers echo, when no server was configured', async () => {
  const { cfg } = mkMgmt([getDto({
    mcp_servers: {
      docs: {
        type: 'mcp', url: 'https://mcp.example.com/mcp', transport: 'streamable_http',
        headers: null, allowed_tools: null, allowed_prompts: null, allowed_resources: null,
      },
    },
  })]);
  const d = await cfg.describe(1481, ADMIN);
  assert.deepEqual(d.editable.mcp_servers, {
    docs: {
      url: 'https://mcp.example.com/mcp', transport: 'streamable_http', hasHeaders: false, allowedTools: null, allowedPrompts: null, allowedResources: null,
    },
  }, 'no headers/allowed_* were ever set on this server, so describe() reports empty presence for all four');
});

test('intellectConfig.describe passes allowedTools/allowedPrompts/allowedResources through as the backend\'s real stored arrays, while still collapsing headers to hasHeaders', async () => {
  const { cfg } = mkMgmt([getDto({
    mcp_servers: {
      docs: {
        type: 'mcp', url: 'https://mcp.example.com/mcp', transport: 'streamable_http',
        headers: { Authorization: 'Bearer {{secrets.DOCS_TOKEN}}' },
        allowed_tools: ['search', 'fetch'], allowed_prompts: ['summarize'], allowed_resources: ['file://readme'],
      },
    },
  })]);
  const d = await cfg.describe(1481, ADMIN);
  assert.deepEqual(d.editable.mcp_servers, {
    docs: {
      url: 'https://mcp.example.com/mcp', transport: 'streamable_http', hasHeaders: true,
      allowedTools: ['search', 'fetch'], allowedPrompts: ['summarize'], allowedResources: ['file://readme'],
    },
  }, 'allowedTools/allowedPrompts/allowedResources are not a secret and round-trip for real; only headers is redacted');
});

test('intellectConfig.describe reports transport:\'sse\' when the backend echoes it', async () => {
  const { cfg } = mkMgmt([getDto({
    mcp_servers: {
      legacy: {
        type: 'mcp', url: 'https://old-mcp.example.com/sse', transport: 'sse',
        headers: null, allowed_tools: null, allowed_prompts: null, allowed_resources: null,
      },
    },
  })]);
  const d = await cfg.describe(1481, ADMIN);
  assert.equal(d.editable.mcp_servers.legacy.transport, 'sse');
});

test('intellectConfig.describe defaults mcp_servers to {} when the intellect has none configured', async () => {
  const { cfg } = mkMgmt([getDto()]);
  const d = await cfg.describe(1481, ADMIN);
  assert.deepEqual(d.editable.mcp_servers, {});
});
