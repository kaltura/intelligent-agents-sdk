import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildUserPropertiesForms, FORM_FIELD_TYPES, EDITABLE_FIELDS, SKILL_MODES, MODEL_IDS, THINKING_LEVELS, SUMMARY_CONTENT_TYPES, CALL_STAGES,
} from '../../src/management/intellect-config.js';
import * as mgmt from '../../src/management/index.js';
import { ARG_TYPES } from '../../src/management/tools.js';

/**
 * PURE unit tests for {@link buildUserPropertiesForms} and the exported enums. No network.
 */

// ───────────────────────── exported enums ─────────────────────────

test('EDITABLE_FIELDS is the frozen 20-key customer-writable surface', () => {
  assert.ok(Object.isFrozen(EDITABLE_FIELDS));
  assert.equal(EDITABLE_FIELDS.length, 20);
  assert.deepEqual([...EDITABLE_FIELDS].sort(), [
    'allow_client_variables', 'avatar_summary_config', 'base_directive', 'capabilities', 'description',
    'force_language', 'glossary', 'initialized_variables', 'knowledge_ids', 'mcp_servers', 'model_configuration', 'name',
    'opening_phrase', 'prompts', 'secrets', 'skill_ids', 'status', 'tags', 'thread_start_tools',
    'tool_ids',
  ]);
  assert.ok(!EDITABLE_FIELDS.includes('type'), 'type is immutable, not editable');
});

test('SKILL_MODES / THINKING_LEVELS / SUMMARY_CONTENT_TYPES / CALL_STAGES are frozen with exact values', () => {
  for (const e of [SKILL_MODES, THINKING_LEVELS, SUMMARY_CONTENT_TYPES, CALL_STAGES, MODEL_IDS]) assert.ok(Object.isFrozen(e));
  assert.deepEqual([...SKILL_MODES], ['adhoc', 'adhoc-save', 'preloaded']);
  assert.deepEqual([...THINKING_LEVELS], ['none', 'minimal', 'low', 'medium', 'high']);
  assert.deepEqual([...SUMMARY_CONTENT_TYPES], ['text', 'html', 'html_with_js']);
  assert.deepEqual([...CALL_STAGES], ['start', 'middle', 'end']);
});

test('MODEL_IDS lists the known model ids (Claude Sonnet 5, Sonnet 4, Haiku us+eu, provider-neutral Claude, Gemini)', () => {
  assert.deepEqual([...MODEL_IDS], [
    'us.anthropic.claude-sonnet-5',
    'eu.anthropic.claude-sonnet-5',
    'us.anthropic.claude-sonnet-4-20250514-v1:0',
    'eu.anthropic.claude-sonnet-4-20250514-v1:0',
    'us.anthropic.claude-haiku-4-5-20251001-v1:0',
    'eu.anthropic.claude-haiku-4-5-20251001-v1:0',
    'claude-sonnet-5',
    'claude-haiku-4-5',
    'claude-haiku-5-5',
    'gemini-3-flash-preview',
    'gemini-2.5-flash',
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
    'gemini-3.6-flash',
    'gemini-3.7-flash',
    'gemini-3.8-flash',
  ]);
  assert.equal(new Set(MODEL_IDS).size, MODEL_IDS.length, 'no duplicates');
});

test('the management entry point re-exports every enum', () => {
  assert.equal(mgmt.EDITABLE_FIELDS, EDITABLE_FIELDS);
  assert.equal(mgmt.SKILL_MODES, SKILL_MODES);
  assert.equal(mgmt.MODEL_IDS, MODEL_IDS);
  assert.equal(mgmt.THINKING_LEVELS, THINKING_LEVELS);
  assert.equal(mgmt.SUMMARY_CONTENT_TYPES, SUMMARY_CONTENT_TYPES);
  assert.equal(mgmt.CALL_STAGES, CALL_STAGES);
});

// ───────────────────────── buildUserPropertiesForms ─────────────────────────

const bad = (re) => (e) => e.code === 'bad_request' && re.test(e.detail);
const oneForm = (extra) => () => buildUserPropertiesForms([{ properties: [{ key: 'x' }], ...extra }]);
const oneField = (extra) => () => buildUserPropertiesForms([{ properties: [{ key: 'x', ...extra }] }]);

test('buildUserPropertiesForms builds the list wire shape with every form and field key', () => {
  const [a] = buildUserPropertiesForms([{
    id: 0, title: 'T', secondaryTitle: 'S', purpose: 'Ask when the user wants a demo.',
    properties: [{ key: 'email', type: 'email', label: 'Work email', required: true, placeholder: 'you@example.com', section: 'Contact' }],
  }]);
  assert.deepEqual(a, {
    id: 0, title: 'T', secondary_title: 'S', purpose: 'Ask when the user wants a demo.',
    properties: [{ key: 'email', type: 'email', label: 'Work email', required: true, placeholder: 'you@example.com', section: 'Contact' }],
  });
});

test('buildUserPropertiesForms wraps a single form, defaults the type to text and takes secondary_title', () => {
  const a = buildUserPropertiesForms({ secondary_title: 'S2', properties: [{ key: 'name' }] });
  assert.deepEqual(a, [{ secondary_title: 'S2', properties: [{ key: 'name', type: 'text' }] }]);
});

test('buildUserPropertiesForms leaves out null optional fields, so a read-back list is accepted', () => {
  const [a] = buildUserPropertiesForms([{
    id: null, title: null, secondaryTitle: undefined, secondary_title: null, purpose: null,
    properties: [{ key: 'x', type: 'date', label: null, required: null, placeholder: null, section: null }],
  }]);
  assert.deepEqual(a, { properties: [{ key: 'x', type: 'date' }] });
});

test('buildUserPropertiesForms: no form, no field or no key → bad_request', () => {
  assert.throws(() => buildUserPropertiesForms([]), bad(/non-empty list/));
  assert.throws(() => buildUserPropertiesForms([null]), bad(/\[0\] must be an object/));
  assert.throws(() => buildUserPropertiesForms([{ properties: [] }]), bad(/properties must be a non-empty array/));
  assert.throws(oneField({ key: ' ' }), bad(/\.key must be a non-empty string/));
});

test('buildUserPropertiesForms refuses callStage and unknown keys', () => {
  assert.throws(oneForm({ callStage: 'start' }), bad(/callStage is not supported\. Say when to ask in purpose/));
  assert.throws(oneForm({ call_stage: 'start' }), bad(/callStage is not supported/));
  assert.throws(oneForm({ stage: 'start' }), bad(/unknown key "stage"/));
  assert.throws(oneField({ options: [] }), bad(/properties\[0\]: unknown key "options"/));
});

test('buildUserPropertiesForms drops an unknown key that carries no setting', () => {
  const [form] = buildUserPropertiesForms([{ extra: null, properties: [{ key: 'a', min_length: null, read_only: false }] }]);
  assert.deepEqual(form, { properties: [{ key: 'a', type: 'text' }] });
});

test('buildUserPropertiesForms refuses a field type outside FORM_FIELD_TYPES and a non-boolean required', () => {
  for (const type of ['str', 'int', 'bool', 'list']) assert.throws(oneField({ type }), bad(/type must be one of text, email, number, phone, date, checkbox/));
  assert.throws(oneField({ required: 'yes' }), bad(/required must be true or false/));
});

test('FORM_FIELD_TYPES is the six form field types; ARG_TYPES stays separate', () => {
  assert.ok(Object.isFrozen(FORM_FIELD_TYPES));
  assert.deepEqual([...FORM_FIELD_TYPES], ['text', 'email', 'number', 'phone', 'date', 'checkbox']);
  assert.equal(ARG_TYPES.length, 6);
  assert.equal(mgmt.FORM_FIELD_TYPES, FORM_FIELD_TYPES);
});

test('buildUserPropertiesForms checks text types and lengths', () => {
  assert.throws(oneForm({ title: 42 }), bad(/user_properties_forms\[0\]\.title must be a string, got 42/));
  assert.throws(oneForm({ secondaryTitle: 42 }), bad(/\.secondaryTitle must be a string/));
  assert.throws(oneForm({ secondary_title: [] }), bad(/\.secondary_title must be a string/));
  assert.throws(oneForm({ purpose: 'a'.repeat(1001) }), bad(/\.purpose must be at most 1000 characters, got 1001/));
  for (const k of ['label', 'placeholder', 'section']) assert.throws(oneField({ [k]: 'a'.repeat(201) }), bad(new RegExp(`\\.${k} must be at most 200`)));
  assert.doesNotThrow(oneForm({ purpose: 'a'.repeat(1000) }));
});

test('buildUserPropertiesForms refuses a bad or repeated id', () => {
  for (const id of [-1, 1.5, '3', NaN]) assert.throws(oneForm({ id }), bad(/\.id must be a non-negative integer/));
  const form = { id: 4, properties: [{ key: 'x' }] };
  assert.throws(() => buildUserPropertiesForms([form, form]), bad(/\[1\]\.id 4 is used by another form/));
});
