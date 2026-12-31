/**
 * IntellectConfig — the unified, validated facade over the writable `config`
 * surface of an internal intellect. Mounted at `mgmt.intellectConfig`.
 * Genie host, ADMIN token throughout.
 *
 * This facade is the ONE-STOP, merge-safe surface: every editable field gets a
 * typed setter that routes through a single read-merge-write primitive, plus
 * `describe()` (the editable/read-only map for a UI). For the two richest fields
 * there are ALSO dedicated sub-resources with extra operations the facade does
 * not duplicate — prefer those when you need their depth:
 *   - tool_ids → `mgmt.tools` is the SEPARATE, partner-level Tool entity CRUD
 *               (`api`/`csv`/`code`/`client`/`var` builders, `validate`, `add`/`get`/`list`/
 *               `update`/`delete`). This facade's `setToolIds` only writes the
 *               INTELLECT-side reference list — create/edit the tool bodies
 *               themselves via `mgmt.tools`.
 *   - skill_ids → `mgmt.skills` is the SEPARATE, partner-level Skill entity
 *               CRUD (`add`/`get`/`list`/`update`/`delete`, see
 *               docs/api/management-operations.md § Skills). This facade's `setSkillIds` only writes the INTELLECT-side
 *               reference list (`{id, mode, condition?}` entries, `mode` one of
 *               {@link SKILL_MODES}) — create/edit the skill bodies themselves
 *               via `mgmt.skills`.
 *   - secrets → `mgmt.intellects.secrets` (`set`/`replaceAll`/`delete`/`listNames`/`has`/`validate`).
 *               The facade's `setSecrets`/`listSecretNames` cover the common cases.
 *
 * The shared primitive is {@link IntellectConfig#patch}: it reads the current
 * intellect, STRIPS server-managed read-only keys, overlays the caller's
 * resolved patch, RE-ASSERTS the `{id, type, status}` triple, and writes the
 * whole thing back via `v1/intellect/update`. patch() and every field setter
 * (`setCapabilities`/`setToolIds`/`setSecrets`/…) route through the SAME
 * exported `stripServerManaged` primitive (in intellect-body.js, re-exported
 * from intellects.js) that `Intellects#_rmwBody` and `Knowledge#setEnabled`
 * (conversations.js) use — the merge logic lives in exactly one place.
 *
 * WHY re-send the whole config? Genie's `v1/intellect/update` changes only
 * the TOP-LEVEL fields you send, but
 * DICT-valued fields (`capabilities`, `secrets`, `initialized_variables`) are
 * FULL-REPLACE sub-dicts: a partial dict drops the siblings it omits. So the
 * setters read-merge-write those dicts (capabilities via
 * {@link mergeCapabilityWrite}; secrets via the mask-and-keep guard; the form
 * setters keep the other initialized variables) and the rest is re-sent intact. `tool_ids`/`skill_ids`
 * are plain arrays (not dicts), so `setToolIds`/`setSkillIds` write them
 * directly with no merge step, same as `setKnowledgeIds`.
 *
 * The writable surface is exactly {@link EDITABLE_FIELDS}. `patch()` rejects any
 * other key with a typed `bad_request` before the network call, and `type` is
 * immutable.
 */
import { KalturaError } from '../core/errors.js';
import { meta } from '../core/ids.js';
import { requireInt } from './intellect-body.js';
import { assertCondition, assertPromptConditions, conditionProblem, conditionWarnings } from './condition.js';
import { validateCapabilities, assertCapability, assertCapabilityState, mergeCapabilityWrite, CAPABILITIES } from './capabilities.js';
import { clientToolReadiness, toolRefId, unusedApiArgs } from './tools.js';
import { MASK, maskExisting, validateSecretRefs } from './secrets.js';
import { lintPrompts } from './prompt-lint.js';
import { auditReport, isNotFound } from './audit-report.js';

/** Names of the tools every agent already has (see {@link CAPABILITIES}). A linked tool with one of these names gets a `tool_name_builtin` warning. */
const BUILTIN_TOOL_NAMES = Object.freeze(['async_search_knowledge_base', 'search_entries', 'search_web']);

/**
 * Field types a structured-data form property may use.
 * @type {ReadonlyArray<'text'|'email'|'number'|'phone'|'date'|'checkbox'>}
 */
export const FORM_FIELD_TYPES = Object.freeze(['text', 'email', 'number', 'phone', 'date', 'checkbox']);

/**
 * The old form call stages. Forms take no call stage: say when to ask in the form's `purpose`.
 * @deprecated Use the `purpose` field of a form. {@link buildUserPropertiesForms} refuses `callStage`.
 * @type {ReadonlyArray<'start'|'middle'|'end'>}
 */
export const CALL_STAGES = Object.freeze(['start', 'middle', 'end']);

const FORM_KEYS = Object.freeze(['id', 'title', 'secondaryTitle', 'secondary_title', 'purpose', 'properties']);
const FORM_PROPERTY_KEYS = Object.freeze(['key', 'type', 'label', 'required', 'placeholder', 'section']);
const MAX_FORM_TEXT = 200;
const MAX_FORM_PURPOSE = 1000;

/**
 * One field of a structured-data form.
 * @typedef {object} UserPropertiesFormField
 * @property {string} key  The name the value is saved under, for example `full_name`.
 * @property {'text'|'email'|'number'|'phone'|'date'|'checkbox'} [type]  The input to show. Default `text`.
 * @property {string} [label]  Text shown to the user, up to 200 characters. Default: the key in words.
 * @property {boolean} [required]  The user cannot submit the form while the field is empty.
 * @property {string} [placeholder]  Hint inside the empty input, up to 200 characters.
 * @property {string} [section]  Fields with the same section title are shown together. Up to 200 characters.
 */

/**
 * One structured-data form, as stored in `initialized_variables.user_properties_forms`.
 * @typedef {object} UserPropertiesForm
 * @property {number} [id]  Set by the server. A read returns it.
 * @property {string} [title]  Heading. The server has a default.
 * @property {string} [secondary_title]  Line under the heading. The server has a default.
 * @property {string} [purpose]  What the form is for and when to ask, up to 1000 characters. The agent uses it to choose when to show the form.
 * @property {UserPropertiesFormField[]} properties  At least one field.
 */

/**
 * Every top-level intellect field a partner admin KS can write through
 * `v1/intellect/update`. This is the whole writable surface: `patch()` rejects
 * any other key before the network call. `knowledge_ids`, `tool_ids`,
 * `skill_ids` and `thread_start_tools` are plain reference lists (the tool,
 * skill and knowledge BODIES live on their own resources).
 * @type {readonly string[]}
 */
export const EDITABLE_FIELDS = Object.freeze([
  'prompts', 'base_directive', 'glossary', 'capabilities', 'tool_ids',
  'secrets', 'initialized_variables', 'mcp_servers', 'allow_client_variables',
  'knowledge_ids', 'skill_ids', 'thread_start_tools', 'avatar_summary_config',
  'force_language', 'opening_phrase', 'model_configuration',
  'name', 'description', 'tags', 'status',
]);
const EDITABLE_SET = new Set(EDITABLE_FIELDS);

/**
 * The closed set of native `Skill` attach modes (`skill_ids[].mode`).
 * `preloaded` puts the skill's instructions in the system prompt on every turn.
 * `adhoc` exposes the skill as a tool the brain loads on demand and does not
 * remember. `adhoc-save` is `adhoc` plus auto-load on later turns once used.
 * @type {ReadonlyArray<'adhoc'|'adhoc-save'|'preloaded'>}
 */
export const SKILL_MODES = Object.freeze(['adhoc', 'adhoc-save', 'preloaded']);

/**
 * Known `model_configuration.model_id` values. `us.`/`eu.` prefixes pick the
 * Claude region; the unprefixed `claude-*` names are provider-neutral; Gemini
 * ids are global. On the default production environment, one live turn
 * answered for `claude-sonnet-5`, `claude-haiku-4-5`,
 * `claude-haiku-5-5`, `us.anthropic.claude-sonnet-5`, `us.anthropic.claude-haiku-4-5-20251001-v1:0`
 * and `gemini-3.1-flash-lite` to `gemini-3.8-flash`. These failed in the
 * live turn we ran: `gemini-3-flash-preview`, `gemini-2.5-flash`,
 * `us.anthropic.claude-sonnet-4-20250514-v1:0` and every `eu.` id. The failure
 * was a server error, so retry before you rule one out.
 * `setModelConfiguration` sends any non-empty string, so you can
 * send an id that is not listed here. Check an id with one live turn.
 * @type {readonly string[]}
 */
export const MODEL_IDS = Object.freeze([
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

/**
 * The `model_configuration.thinking_level` values. Not every model uses it:
 * check the effect with one live turn. Unset means thinking off (except when
 * `avatar_show_content` is on, where the default is `low`).
 * @type {ReadonlyArray<'none'|'minimal'|'low'|'medium'|'high'>}
 */
export const THINKING_LEVELS = Object.freeze(['none', 'minimal', 'low', 'medium', 'high']);

/**
 * The closed set of `avatar_summary_config.content_type` values: how the client
 * should render the end-of-session summary. `text` is Markdown.
 * @type {ReadonlyArray<'text'|'html'|'html_with_js'>}
 */
export const SUMMARY_CONTENT_TYPES = Object.freeze(['text', 'html', 'html_with_js']);

// `labels` and `type` come back on a read and pass through unchanged.
const MODEL_CONFIGURATION_KEYS = Object.freeze(['model_id', 'max_output_tokens', 'thinking_level', 'include_thoughts', 'temperature', 'provider', 'labels', 'type']);
const MODEL_PROVIDERS = Object.freeze(['vertex', 'bedrock']);
const AVATAR_SUMMARY_CONFIG_KEYS = Object.freeze(['prompt', 'analysis', 'template', 'content_type']);
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*/;

/**
 * The leading identifier of every `{{ ... }}` expression in a template,
 * in order (`{{ items | join(", ") }}` yields `items`). Plain index scan, so the
 * cost is linear in the template length whatever the input looks like.
 * @param {string} template @returns {string[]}
 */
function templateVars(template) {
  const out = [];
  let pos = 0;
  for (;;) {
    const open = template.indexOf('{{', pos);
    if (open === -1) break;
    if (template[open + 2] === '{') { pos = open + 1; continue; }
    const close = template.indexOf('}}', open + 2);
    if (close === -1) break;
    const m = IDENTIFIER_RE.exec(template.slice(open + 2, close).trimStart());
    if (m) out.push(m[0]);
    pos = close + 2;
  }
  return out;
}

/** @param {string} detail @param {string} [code] */
function bad(detail, code = 'bad_request') {
  return new KalturaError({ type: 'about:blank', title: code.replace(/_/g, ' '), code, detail });
}

/**
 * Check a `tool_ids` / `thread_start_tools` write: an array of tool ids, each a
 * string or `{id, condition?}`. Entries pass through unchanged.
 * @param {unknown} entries @param {string} where
 * @returns {Array<string|{id:string, condition?:string|null}>}
 */
function toolRefs(entries, where) {
  if (!Array.isArray(entries)) throw bad(`${where} needs an array of Tool ids.`);
  entries.forEach((e, i) => {
    if (typeof e === 'string' ? e : toolRefId(e)) {
      if (typeof e === 'object') {
        const extra = Object.keys(e).find((k) => k !== 'id' && k !== 'condition');
        if (extra) throw bad(`${where}: unknown entry key "${extra}" at [${i}]. Allowed: id, condition.`);
        if (e.condition != null) assertCondition(e.condition, `${where}: [${i}].condition`);
      }
      return;
    }
    throw bad(`${where} needs each entry to be a non-empty Tool id string or {id, condition?} (bad entry at [${i}]).`);
  });
  return /** @type {any} */ (entries);
}

export class IntellectConfig {
  /**
   * @param {import('./client.js').Ctx} ctx
   * @param {import('./intellects.js').Intellects} intellects The raw Intellects resource (for delegation of brain config + capability setters).
   * @param {{tools?:import('./tools.js').Tools, skills?:import('./skills.js').Skills}} [siblings] The resources {@link IntellectConfig#audit} reads to check tool and skill ids.
   */
  constructor(ctx, intellects, siblings = {}) {
    this._ = ctx;
    /** @type {import('./intellects.js').Intellects} */
    this._intellects = intellects;
    this._siblings = siblings;
  }

  /**
   * Check one intellect's saved config for mistakes. READ only, it changes
   * nothing. Reads the intellect, then each tool and skill it lists, by id. A
   * shared skill cannot be read by id, so an id that `skills.get` does not find
   * is looked up in `skills.list`. Then it runs {@link auditIntellectConfig},
   * which lists the finding codes.
   * @param {number} configId @param {string} ks (admin)
   * @param {{config?:Record<string, any>, tools?:any[], skills?:any[]}} [opts] `config` is the intellect you already read with `intellects.get`. `tools` and `skills` are the entities you already read for it (the ones that exist). Each saves its reads.
   * @returns {Promise<import('./audit-report.js').AuditReport>}
   */
  async audit(configId, ks, opts = {}) {
    this._.assertAdmin(ks, 'intellectConfig.audit');
    requireInt(configId, 'intellectConfig.audit configId');
    const config = opts.config ?? await this._intellects.get(configId, ks);
    const { tools, skills } = this._siblings;
    /** @param {{get:(id:string, ks:string)=>Promise<any>}|undefined} resource @param {unknown[]} ids @param {(id:string)=>Promise<any>} [fallback] Tried for an id that `get` does not find. */
    const fetchAll = async (resource, ids, fallback) => {
      if (!resource) return null;
      const found = [];
      for (const id of new Set(ids.map(String))) {
        try { found.push(await resource.get(id, ks)); } catch (e) {
          if (!isNotFound(e)) throw e;
          const other = await fallback?.(id);
          if (other) found.push(other);
        }
      }
      return found;
    };
    /** @type {any[]|undefined} */
    let listed;
    // A shared skill (partner_id 0) is attachable and listed, but `get` answers not_found.
    const fromList = async (/** @type {string} */ id) => {
      listed ??= await skills.list(ks).all();
      return listed.find((s) => String(s.id) === id);
    };
    const toolIds = [...(config?.tool_ids ?? []), ...(config?.thread_start_tools ?? [])].map(toolRefId).filter(Boolean);
    const skillIds = (config?.skill_ids ?? []).map((/** @type {any} */ s) => s?.id ?? s);
    const toolList = opts.tools ?? await fetchAll(tools, toolIds);
    const skillList = opts.skills ?? await fetchAll(skills, skillIds, fromList);
    const findings = auditIntellectConfig(config, { tools: toolList, skills: skillList });
    return auditReport(findings, { intellects: 1, tools: toolList?.length ?? 0, skills: skillList?.length ?? 0 });
  }

  /**
   * THE shared write primitive. Reads the intellect, strips server-managed
   * read-only keys, applies `patchOrFn` (a partial config object OR a
   * `(current) => partial` function), re-asserts `{id, type, status}`, and
   * writes the whole body via `v1/intellect/update`. WRITE — idempotent.
   *
   * `patchOrFn` may set any {@link EDITABLE_FIELDS} top-level key. Any other
   * key in the patch is REJECTED with a typed `bad_request` BEFORE any write.
   * `external` intellects are rejected (they have no editable brain config).
   *
   * @param {number} configId
   * @param {Record<string,unknown>|((cur:Record<string,unknown>)=>Record<string,unknown>)} patchOrFn
   * @param {string} ks (admin)
   * @returns {Promise<{result:any, sent:Record<string,unknown>, _meta:object}>}
   */
  async patch(configId, patchOrFn, ks) {
    this._.assertAdmin(ks, 'intellectConfig.patch');
    requireInt(configId, 'intellectConfig.patch configId');
    if (typeof patchOrFn !== 'function' && (!patchOrFn || typeof patchOrFn !== 'object' || Array.isArray(patchOrFn))) {
      throw bad('intellectConfig.patch needs a partial config object or a (current)=>partial function.');
    }
    // Single-sourced read-merge-write: reuse the SAME strip+re-assert primitive the raw
    // Intellects resource uses (Intellects#_rmwBody) so the merge discipline lives in ONE
    // place — reject external, strip id/partner_id/user_id/created_at/updated_at,
    // re-assert {id,type,status}. No duplicated merge logic here.
    const { cur, body: base } = await this._intellects._rmwBody(configId, ks, 'intellectConfig.patch');
    const resolved = typeof patchOrFn === 'function' ? patchOrFn({ ...cur }) : patchOrFn;
    if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) {
      throw bad('intellectConfig.patch: the patch function must return a partial config object.');
    }
    assertPromptConditions(resolved.prompts, 'intellectConfig.patch');
    // Allowlist: only EDITABLE_FIELDS (plus the immutable `type`, checked below) may be sent.
    for (const k of Object.keys(resolved)) {
      if (k !== 'type' && !EDITABLE_SET.has(k)) {
        throw bad(`intellectConfig.patch: "${k}" is not an editable intellect field. Editable: ${EDITABLE_FIELDS.join(', ')}.`);
      }
    }
    // `type` is immutable (not in EDITABLE_FIELDS) — reject a differing value up-front
    // instead of silently overwriting it with `base.type` below, so a caller that mistakenly
    // tries to change it gets a typed error, not a no-op.
    if ('type' in resolved && resolved.type !== base.type) {
      throw bad(`intellectConfig.patch: "type" is immutable (got ${JSON.stringify(resolved.type)}, current is ${JSON.stringify(base.type)}) — an intellect's type cannot be changed via update.`);
    }
    const body = { ...base, ...resolved, id: configId, type: base.type, status: resolved.status ?? base.status };
    const result = (await this._.genie('v1/intellect/update', body, ks)).data;
    return { result, sent: body, _meta: meta({ partnerId: this._.partnerId, source: 'genie/intellect.update', scope: `configId:${configId}`, readModifyWrite: true }) };
  }

  // ─────────────────────────── Capabilities (full-replace dict) ───────────────────────────

  /**
   * Set MANY capabilities at once (read-merge-write the full-replace dict).
   * WRITE — idempotent. Delegates to the validated {@link mergeCapabilityWrite}
   * exactly as `intellects.setCapabilities` does (no duplicated merge logic).
   * @param {number} configId @param {Record<string,'on'|'off'|'disabled'>} dict @param {string} ks (admin)
   */
  async setCapabilities(configId, dict, ks) {
    validateCapabilities(dict, 'intellectConfig.setCapabilities');
    // `cur` is `patch()`'s generic whole-intellect-body param (Record<string,unknown>) —
    // `cur.capabilities` is genuinely unknown to TS here; mergeCapabilityWrite itself
    // validates the value at runtime regardless of this cast.
    return this.patch(configId, (cur) => ({ capabilities: mergeCapabilityWrite(/** @type {Record<string,'on'|'off'|'disabled'>|undefined} */ (cur.capabilities), dict) }), ks);
  }

  /**
   * Set ONE capability by name (read-merge-write). WRITE — idempotent. Mirrors
   * `intellects.setCapability`'s validation; the DISABLED-re-enable convenience
   * guard lives on `intellects.setCapability` — use that when you need to
   * override THAT guard specifically.
   * @param {number} configId @param {string} name @param {'on'|'off'|'disabled'} state @param {string} ks (admin)
   */
  async setCapability(configId, name, state, ks) {
    assertCapability(name, 'intellectConfig.setCapability');
    assertCapabilityState(state, `intellectConfig.setCapability.${name}`);
    // See setCapabilities' comment above — same `cur.capabilities` cast.
    return this.patch(configId, (cur) => ({ capabilities: mergeCapabilityWrite(/** @type {Record<string,'on'|'off'|'disabled'>|undefined} */ (cur.capabilities), { [name]: state }) }), ks);
  }

  // ─────────────────────────── Tool linkage (tool_ids) ───────────────────────────

  /**
   * Set the intellect's `tool_ids` — the list of standalone Tool entities (see
   * `mgmt.tools`) this intellect may call. WRITE — idempotent. `tool_ids` is a
   * direct, ungated reference-list write (like `knowledge_ids`). The SDK applies
   * no length cap. This only edits the reference list, to
   * create/edit a tool BODY, use `mgmt.tools.add`/`update`/`delete` first, then
   * pass its `id` here. Pass `[]` to detach every tool.
   * Each entry is a tool id, or `{id, condition}` to attach the tool only while
   * the {@link assertCondition condition} holds (the shape `get` reads back, so
   * a read-modify-write round trip is accepted as is).
   * @param {number} configId @param {Array<string|{id:string, condition?:string|null}>} toolIds @param {string} ks (admin)
   * @returns {Promise<{applied:boolean, result?:any, sent?:object, _meta:object}>}
   */
  async setToolIds(configId, toolIds, ks) {
    this._.assertAdmin(ks, 'intellectConfig.setToolIds');
    requireInt(configId, 'intellectConfig.setToolIds configId');
    const { result, sent } = await this.patch(configId, { tool_ids: toolRefs(toolIds, 'intellectConfig.setToolIds') }, ks);
    return { applied: true, result, sent, _meta: meta({ partnerId: this._.partnerId, source: 'genie/intellect.tool_ids', scope: `configId:${configId}` }) };
  }

  // ─────────────────────────── Skill linkage (skill_ids) ───────────────────────────

  /**
   * Set the intellect's `skill_ids` — the list of standalone Skill entities
   * (see `mgmt.skills`) this intellect may draw on, each with an attach `mode`
   * (see {@link SKILL_MODES}). WRITE — idempotent, UNGATED (direct
   * reference-list write like `tool_ids`/`knowledge_ids`). This only edits the
   * reference list — create/edit a Skill body via `mgmt.skills.add` first,
   * then pass its `id` here. Pass `[]` to detach every skill. The `id` may
   * also be a shared skill from `mgmt.skills.list` (`partner_id: 0`). An
   * optional `condition` is a BARE expression over thread variables (for
   * example `sys__avatar_enabled` or `not sys__avatar_enabled`); the skill is
   * active only when it is truthy. Do not wrap it in `{{ }}`: the server then
   * returns an empty reply, so the SDK rejects `{{`, `{%` and `{#` with
   * `bad_request` before the write.
   * @param {number} configId @param {Array<{id:string, mode:'adhoc'|'adhoc-save'|'preloaded', condition?:string}>} skillIds @param {string} ks (admin)
   * @returns {Promise<{applied:boolean, result?:any, sent?:object, _meta:object}>}
   */
  async setSkillIds(configId, skillIds, ks) {
    this._.assertAdmin(ks, 'intellectConfig.setSkillIds');
    requireInt(configId, 'intellectConfig.setSkillIds configId');
    if (!Array.isArray(skillIds)) throw bad('intellectConfig.setSkillIds needs an array of {id, mode, condition?} entries.');
    for (const entry of skillIds) {
      if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id) {
        throw bad('intellectConfig.setSkillIds: each entry needs a non-empty string id (the Skill entity\'s uuid).');
      }
      if (!SKILL_MODES.includes(entry.mode)) {
        throw bad(`intellectConfig.setSkillIds: entry.mode must be one of ${SKILL_MODES.join('/')}, got ${JSON.stringify(entry.mode)}.`);
      }
      if (entry.condition != null) assertCondition(entry.condition, 'intellectConfig.setSkillIds: entry.condition');
      for (const k of Object.keys(entry)) {
        if (k !== 'id' && k !== 'mode' && k !== 'condition') {
          throw bad(`intellectConfig.setSkillIds: unknown entry key "${k}". Allowed: id, mode, condition.`);
        }
      }
    }
    const { result, sent } = await this.patch(configId, { skill_ids: skillIds }, ks);
    return { applied: true, result, sent, _meta: meta({ partnerId: this._.partnerId, source: 'genie/intellect.skill_ids', scope: `configId:${configId}` }) };
  }

  // ─────────────────────────── Start-up tools (thread_start_tools) ───────────────────────────

  /**
   * Set `thread_start_tools`: tool ids the backend runs in order when a new
   * thread starts, before the first user turn (chat and avatar paths alike).
   * Only `api` and `code` tools run; other types are skipped. An `api` tool with
   * `wait_for_response:false` runs without waiting; the others are waited for.
   * The result is not given to the model, a failing tool does not fail the
   * conversation, and the call never appears as a `tool` segment. Unknown ids are
   * accepted, so check them against `mgmt.tools.list` yourself. A `condition` on
   * `sys__avatar_enabled` or `sys__avatar_share_screen_enabled` is evaluated before
   * those are set: `sys__avatar_enabled` never passes and `not sys__avatar_enabled`
   * always passes. WRITE, idempotent. Pass `[]` to clear.
   * Entries take the same forms as {@link IntellectConfig#setToolIds}.
   * @param {number} configId @param {Array<string|{id:string, condition?:string|null}>} toolIds @param {string} ks (admin)
   * @returns {Promise<{applied:boolean, result?:any, sent?:object, _meta:object}>}
   */
  async setThreadStartTools(configId, toolIds, ks) {
    this._.assertAdmin(ks, 'intellectConfig.setThreadStartTools');
    requireInt(configId, 'intellectConfig.setThreadStartTools configId');
    const refs = toolRefs(toolIds, 'intellectConfig.setThreadStartTools');
    if (new Set(refs.map(toolRefId)).size !== refs.length) {
      throw bad('intellectConfig.setThreadStartTools: tool ids must be unique.');
    }
    const { result, sent } = await this.patch(configId, { thread_start_tools: refs }, ks);
    return { applied: true, result, sent, _meta: meta({ partnerId: this._.partnerId, source: 'genie/intellect.thread_start_tools', scope: `configId:${configId}` }) };
  }

  // ─────────────────────────── Model configuration ───────────────────────────

  /**
   * Set `model_configuration` (the chat model and its sampling limits). Every
   * key is optional; `null` restores the backend defaults. Validated
   * client-side: `model_id` a non-empty string (known ids: {@link MODEL_IDS}),
   * `thinking_level` in {@link THINKING_LEVELS} (not every model uses it),
   * `include_thoughts` a boolean, `max_output_tokens` a positive integer,
   * `temperature` a number in [0, 1] (replies can still differ at `0`, so do not rely on it for
   * repeatable output), `provider` `'vertex'` or `'bedrock'` (the
   * cloud that serves the model). Unknown keys are rejected. You can write back
   * the object you read: `labels` and `type` are passed through, and keys set
   * to `null` are left out.
   * With the `avatar_show_content` capability on, unset `thinking_level`
   * defaults to `low` and unset `max_output_tokens` to 4096.
   * WRITE, idempotent.
   * @param {number} configId
   * @param {{model_id?:string, max_output_tokens?:number, thinking_level?:'none'|'minimal'|'low'|'medium'|'high', include_thoughts?:boolean, temperature?:number, provider?:'vertex'|'bedrock'}|null} config
   * @param {string} ks (admin)
   * @returns {Promise<{applied:boolean, result?:any, sent?:object, _meta:object}>}
   */
  async setModelConfiguration(configId, config, ks) {
    this._.assertAdmin(ks, 'intellectConfig.setModelConfiguration');
    requireInt(configId, 'intellectConfig.setModelConfiguration configId');
    if (config !== null) {
      if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw bad('intellectConfig.setModelConfiguration needs a { model_id?, max_output_tokens?, thinking_level?, include_thoughts?, temperature?, provider? } object or null.');
      }
      for (const k of Object.keys(config)) {
        if (!MODEL_CONFIGURATION_KEYS.includes(k)) {
          throw bad(`intellectConfig.setModelConfiguration: unknown key "${k}". Allowed: ${MODEL_CONFIGURATION_KEYS.join(', ')}.`);
        }
      }
      config = Object.fromEntries(Object.entries(config).filter(([, v]) => v !== null));
      if (config.model_id !== undefined && (typeof config.model_id !== 'string' || !config.model_id.trim())) {
        throw bad(`intellectConfig.setModelConfiguration: model_id must be a non-empty string, got ${JSON.stringify(config.model_id)}. Known ids are in MODEL_IDS.`);
      }
      if (config.max_output_tokens !== undefined && (!Number.isInteger(config.max_output_tokens) || config.max_output_tokens <= 0)) {
        throw bad(`intellectConfig.setModelConfiguration: max_output_tokens must be a positive integer, got ${JSON.stringify(config.max_output_tokens)}.`);
      }
      if (config.thinking_level !== undefined && !THINKING_LEVELS.includes(config.thinking_level)) {
        throw bad(`intellectConfig.setModelConfiguration: thinking_level must be one of ${THINKING_LEVELS.join('/')}, got ${JSON.stringify(config.thinking_level)}.`);
      }
      if (config.include_thoughts !== undefined && typeof config.include_thoughts !== 'boolean') {
        throw bad(`intellectConfig.setModelConfiguration: include_thoughts must be true or false, got ${JSON.stringify(config.include_thoughts)}.`);
      }
      if (config.provider !== undefined && !MODEL_PROVIDERS.includes(config.provider)) {
        throw bad(`intellectConfig.setModelConfiguration: provider must be one of ${MODEL_PROVIDERS.join('/')}, got ${JSON.stringify(config.provider)}.`);
      }
      if (config.temperature !== undefined && (typeof config.temperature !== 'number' || Number.isNaN(config.temperature) || config.temperature < 0 || config.temperature > 1)) {
        throw bad(`intellectConfig.setModelConfiguration: temperature must be a number between 0 and 1, got ${JSON.stringify(config.temperature)}.`);
      }
    }
    const { result, sent } = await this.patch(configId, { model_configuration: config }, ks);
    return { applied: true, result, sent, _meta: meta({ partnerId: this._.partnerId, source: 'genie/intellect.model_configuration', scope: `configId:${configId}` }) };
  }

  // ─────────────────────────── Opening phrase ───────────────────────────

  /**
   * Set `opening_phrase`: the line the avatar speaks as the first turn of every
   * session on this intellect. The intellect owns the opening line; `provision()`
   * writes it here and leaves the avatar's `openingPhrase` unset.
   *
   * The phrase is a template rendered per session. It can read client
   * variables (`KalturaAvatarSession({ requestVars })`, once
   * `intellects.setClientVariablesEnabled(configId, true, ks)` is on) and the
   * `sys__*` variables (e.g. `sys__is_new_thread`). A missing variable renders
   * empty, so guard with `{% if var %}…{% else %}…{% endif %}`. Example:
   * `{% if user_name %}Hello {{ user_name }}, welcome back.{% else %}Hello there!{% endif %}`.
   * A template that cannot be rendered means the session fails to start.
   *
   * The rendered text reaches the client as the opening turn's `speechChunk` /
   * `transcript` and is stored on the thread as an `opening` message. Pass
   * `SILENT_OPENING` for a silent opening turn (see
   * docs/START-THE-CONVERSATION.md § Choose an opening). `null` clears the phrase.
   * See docs/START-THE-CONVERSATION.md § Personalize the opening. WRITE, idempotent.
   * @param {number} configId @param {string|null} phrase @param {string} ks (admin)
   * @returns {Promise<{applied:boolean, result?:any, sent?:object, _meta:object}>}
   */
  async setOpeningPhrase(configId, phrase, ks) {
    this._.assertAdmin(ks, 'intellectConfig.setOpeningPhrase');
    requireInt(configId, 'intellectConfig.setOpeningPhrase configId');
    if (phrase !== null && (typeof phrase !== 'string' || !phrase.trim())) {
      throw bad('intellectConfig.setOpeningPhrase needs a non-empty string (a Jinja2 template, see docs/START-THE-CONVERSATION.md § Personalize the opening) or null to clear it. Pass null, not "".');
    }
    const { result, sent } = await this.patch(configId, { opening_phrase: phrase }, ks);
    return { applied: true, result, sent, _meta: meta({ partnerId: this._.partnerId, source: 'genie/intellect.opening_phrase', scope: `configId:${configId}` }) };
  }

  // ─────────────────────────── Avatar session summary ───────────────────────────

  /**
   * Set `avatar_summary_config`: how the backend builds the end-of-session
   * summary for avatar sessions. Every key is optional; `null` restores the
   * defaults (`analysis: { summary }`, `template: '{{ summary }}'`,
   * `content_type: 'text'`). `prompt` adds rules for the summary model;
   * `analysis` maps output keys to descriptions; `template` is a template over the
   * `analysis` keys; `content_type` is one of {@link SUMMARY_CONTENT_TYPES}.
   * A `{{ key }}` in `template` is an `analysis` key (or `summary` when
   * `analysis` is unset), or a variable that every session provides, such as a
   * request variable. For any other name the SDK logs a warning and sends the
   * template: in a session without that variable the whole summary fails. A
   * template the server rejects returns 400 `bad_request`. The summary reaches the client as a `summary` message
   * and is skipped when the thread has no human messages. WRITE, idempotent.
   * @param {number} configId
   * @param {{prompt?:string, analysis?:Record<string,string>, template?:string, content_type?:'text'|'html'|'html_with_js'}|null} config
   * @param {string} ks (admin)
   * @returns {Promise<{applied:boolean, result?:any, sent?:object, _meta:object}>}
   */
  async setAvatarSummaryConfig(configId, config, ks) {
    this._.assertAdmin(ks, 'intellectConfig.setAvatarSummaryConfig');
    requireInt(configId, 'intellectConfig.setAvatarSummaryConfig configId');
    if (config !== null) {
      if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw bad('intellectConfig.setAvatarSummaryConfig needs a { prompt?, analysis?, template?, content_type? } object or null.');
      }
      for (const k of Object.keys(config)) {
        if (!AVATAR_SUMMARY_CONFIG_KEYS.includes(k)) {
          throw bad(`intellectConfig.setAvatarSummaryConfig: unknown key "${k}". Allowed: ${AVATAR_SUMMARY_CONFIG_KEYS.join(', ')}.`);
        }
      }
      if (config.prompt !== undefined && (typeof config.prompt !== 'string' || !config.prompt.trim())) {
        throw bad('intellectConfig.setAvatarSummaryConfig: prompt must be a non-empty string when present.');
      }
      if (config.content_type !== undefined && !SUMMARY_CONTENT_TYPES.includes(config.content_type)) {
        throw bad(`intellectConfig.setAvatarSummaryConfig: content_type must be one of ${SUMMARY_CONTENT_TYPES.join('/')}, got ${JSON.stringify(config.content_type)}.`);
      }
      let analysisKeys = ['summary'];
      if (config.analysis !== undefined) {
        const a = config.analysis;
        if (!a || typeof a !== 'object' || Array.isArray(a) || Object.keys(a).length === 0) {
          throw bad('intellectConfig.setAvatarSummaryConfig: analysis must be a non-empty { key: description } object.');
        }
        for (const [k, v] of Object.entries(a)) {
          if (!k.trim() || typeof v !== 'string' || !v.trim()) {
            throw bad(`intellectConfig.setAvatarSummaryConfig: analysis["${k}"] must be a non-empty string description.`);
          }
        }
        analysisKeys = Object.keys(a);
      }
      if (config.template !== undefined) {
        if (typeof config.template !== 'string' || !config.template.trim()) {
          throw bad('intellectConfig.setAvatarSummaryConfig: template must be a non-empty Jinja2 string when present.');
        }
        const extra = [...new Set(templateVars(config.template).filter((name) => !analysisKeys.includes(name)))];
        if (extra.length) {
          this._.warn(`intellectConfig.setAvatarSummaryConfig: template references ${extra.map((n) => `"${n}"`).join(', ')}, not an analysis key (${analysisKeys.join(', ')}). Make sure every session provides it: a missing variable breaks the whole summary.`);
        }
      }
    }
    const { result, sent } = await this.patch(configId, { avatar_summary_config: config }, ks);
    return { applied: true, result, sent, _meta: meta({ partnerId: this._.partnerId, source: 'genie/intellect.avatar_summary_config', scope: `configId:${configId}` }) };
  }

  // ─────────────────────────── Secrets (full-replace dict, mask-and-keep) ───────────────────────────

  /**
   * Set / insert named secrets (read-merge-write the full `config.secrets` dict;
   * prior secrets re-sent as the mask sentinel so the server keeps them). WRITE,
   * idempotent. Rejects a literal `"***"`, empty values and values starting with
   * `enc:`. WRITE-ONLY: values are never read back. @param {number} configId @param {Record<string,string>} entries @param {string} ks (admin)
   */
  async setSecrets(configId, entries, ks) {
    this._.assertAdmin(ks, 'intellectConfig.setSecrets');
    requireInt(configId, 'intellectConfig.setSecrets configId');
    if (!entries || typeof entries !== 'object' || Array.isArray(entries) || Object.keys(entries).length === 0) {
      throw bad('intellectConfig.setSecrets needs a non-empty { name: value } object.');
    }
    for (const [name, v] of Object.entries(entries)) {
      if (typeof name !== 'string' || !name.trim()) throw bad('secret name must be a non-empty string.');
      if (typeof v !== 'string' || v.length === 0) throw bad(`value for "${name}" must be a non-empty string.`);
      if (v === MASK) throw bad(`cannot store the literal "${MASK}" for "${name}" — it is the merge-keep sentinel, not a value.`);
      if (v.startsWith('enc:')) throw bad(`value for "${name}" cannot start with "enc:". Store a value without that prefix.`);
    }
    return this.patch(configId, (cur) => {
      // `cur.secrets` is `unknown` (patch()'s generic whole-body param); the runtime guard
      // just above already proves it's a plain object — secret values are always strings by
      // the stored-secrets contract, which maskExisting itself doesn't re-validate.
      const existing = /** @type {Record<string,string>} */ ((cur.secrets && typeof cur.secrets === 'object' && !Array.isArray(cur.secrets)) ? cur.secrets : {});
      const next = maskExisting(existing); // every prior secret as "***" → server keeps it
      for (const [k, v] of Object.entries(entries)) next[k] = v;
      return { secrets: next };
    }, ks);
  }

  /** List secret NAMES only — values are NEVER returned (write-only contract). READ. @param {number} configId @param {string} ks (admin) @returns {Promise<{names:string[], _meta:object}>} */
  async listSecretNames(configId, ks) {
    this._.assertAdmin(ks, 'intellectConfig.listSecretNames');
    requireInt(configId, 'intellectConfig.listSecretNames configId');
    const cur = (await this._.genie('v1/intellect/get', { id: configId }, ks)).data || {};
    const map = (cur.secrets && typeof cur.secrets === 'object' && !Array.isArray(cur.secrets)) ? cur.secrets : {};
    return { names: Object.keys(map).sort(), _meta: meta({ partnerId: this._.partnerId, source: 'genie/intellect.secrets', scope: `configId:${configId}` }) };
  }

  // ─────────────────────────── User properties / structured data forms ───────────────────────────

  /**
   * Set the structured-data forms the agent may ask the user to fill. They are
   * stored in `initialized_variables.user_properties_forms`. WRITE, idempotent.
   * The SDK reads the intellect first, replaces the whole list and keeps every
   * other initialized variable. It validates the forms before any network call
   * (see {@link buildUserPropertiesForms}). A single form object is wrapped into
   * a list. To remove every form, use {@link clearUserPropertiesForms}.
   *
   * The server gives each form an integer `id`. An `id` you pass is sent as is.
   * When you omit it, the SDK sends the id of the one stored form with the same
   * `title` (with no `title`, the same field keys), so an edited form keeps its id.
   * @param {number} configId
   * @param {UserPropertiesForm|UserPropertiesForm[]} forms
   * @param {string} ks (admin)
   * @example
   * await mgmt.intellectConfig.setUserPropertiesForms(configId, {
   *   title: 'Book a demo',
   *   purpose: 'Ask when the user wants a demo.',
   *   properties: [{ key: 'email', type: 'email', required: true }],
   * }, adminKs);
   */
  async setUserPropertiesForms(configId, forms, ks) {
    const wire = buildUserPropertiesForms(forms);
    return this.patch(configId, (cur) => {
      const vars = initializedVariables(cur);
      const stored = Array.isArray(vars.user_properties_forms) ? vars.user_properties_forms : [];
      return { initialized_variables: { ...vars, user_properties_forms: withStoredIds(wire, stored) } };
    }, ks);
  }

  /**
   * Remove every form from `initialized_variables`. The other initialized
   * variables stay. WRITE, idempotent.
   * @param {number} configId @param {string} ks (admin)
   */
  async clearUserPropertiesForms(configId, ks) {
    return this.patch(configId, (cur) => {
      const vars = { ...initializedVariables(cur) };
      delete vars.user_properties_forms;
      return { initialized_variables: vars };
    }, ks);
  }

  // ─────────────────────────── Client variables / metadata / knowledge ───────────────────────────

  /**
   * Toggle `allow_client_variables` (the per-request `request_vars` gate). WRITE
   * — idempotent. Delegates to {@link Intellects#setClientVariablesEnabled} so
   * the merge logic stays in one place. @param {number} configId @param {boolean} enabled @param {string} ks (admin)
   */
  async setAllowClientVariables(configId, enabled, ks) {
    return this._intellects.setClientVariablesEnabled(configId, enabled, ks);
  }

  /**
   * Set top-level row metadata (`name`/`description`/`tags`). WRITE — idempotent.
   * @param {number} configId @param {{name?:string, description?:string, tags?:string[]}} fields @param {string} ks (admin)
   */
  async setMetadata(configId, fields, ks) {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw bad('intellectConfig.setMetadata needs a {name?, description?, tags?} object.');
    /** @type {Record<string,unknown>} */
    const patch = {};
    if (fields.name !== undefined) { if (typeof fields.name !== 'string') throw bad('metadata.name must be a string.'); patch.name = fields.name; }
    if (fields.description !== undefined) { if (typeof fields.description !== 'string') throw bad('metadata.description must be a string.'); patch.description = fields.description; }
    if (fields.tags !== undefined) {
      if (!Array.isArray(fields.tags) || fields.tags.some((t) => typeof t !== 'string')) throw bad('metadata.tags must be an array of strings.');
      patch.tags = fields.tags;
    }
    if (Object.keys(patch).length === 0) throw bad('intellectConfig.setMetadata needs at least one of name/description/tags.');
    return this.patch(configId, patch, ks);
  }

  /**
   * Set `knowledge_ids` (≤1, partner-validated). WRITE — idempotent, UNGATED.
   * It writes the field directly through `patch()`, no separate linking call.
   * Mint the record id first with `knowledge.addRecord()`; for a brand-new
   * agent you can also pass `knowledge_ids` straight to {@link Intellects#create}.
   * @param {number} configId @param {number[]} knowledgeIds @param {string} ks (admin)
   * @returns {Promise<{applied:boolean, result?:any, sent?:object, _meta:object}>}
   */
  async setKnowledgeIds(configId, knowledgeIds, ks) {
    this._.assertAdmin(ks, 'intellectConfig.setKnowledgeIds');
    requireInt(configId, 'intellectConfig.setKnowledgeIds configId');
    if (!Array.isArray(knowledgeIds) || knowledgeIds.some((n) => typeof n !== 'number' || !Number.isInteger(n) || n < 0)) {
      throw bad('intellectConfig.setKnowledgeIds needs an array of non-negative integer knowledge record ids.');
    }
    if (knowledgeIds.length > 1) {
      throw bad('knowledge_ids is capped at ONE record; the server rejects more.');
    }
    const { result, sent } = await this.patch(configId, { knowledge_ids: knowledgeIds }, ks);
    return { applied: true, result, sent, _meta: meta({ partnerId: this._.partnerId, source: 'genie/intellect.knowledge_ids', scope: `configId:${configId}` }) };
  }

  /**
   * Set `mcp_servers` — the intellect's map of MCP servers the brain may call.
   * WRITE — idempotent, UNGATED: writes the field directly through `patch()`,
   * no separate linking call. Pass `{}` to clear.
   *
   * Each entry's `url` is required; `headers`, `allowedTools`,
   * `allowedPrompts`, and `allowedResources` are optional. `headers` values
   * may reference a secret (`{{secrets.NAME}}`) or a per-attendee request var
   * (`{{VAR_NAME}}`) exactly like an `api` tool's `request.headers` — see
   * `docs/MCP-INTEGRATIONS.md`. `allowedTools`/`allowedPrompts`/
   * `allowedResources` restrict the server's surface to a named subset;
   * `allowedTools` is pre-exposure (a blocked tool is never shown to the
   * model), while prompts/resources filtering is accepted but is not
   * surfaced to the model.
   *
   * `transport` defaults to `'streamable_http'` when omitted. Pass `'sse'` for
   * a server that only supports the older SSE transport.
   *
   * The backend NORMALIZES on read: every entry comes back expanded with
   * `type:'mcp'` and a `transport` (defaulted to `'streamable_http'` when you
   * didn't set one). `allowed_tools`/`allowed_prompts`/`allowed_resources`
   * echo back the real stored value; `headers` is the one field `describe()`
   * itself collapses to a boolean (`hasHeaders`) rather than round-tripping a
   * template string like `{{secrets.X}}`. Don't compare your input to a later
   * `get`/`describe()` byte for byte.
   * @param {number} configId
   * @param {Record<string,{url:string, transport?:'streamable_http'|'sse', headers?:Record<string,string>, allowedTools?:string[], allowedPrompts?:string[], allowedResources?:string[]}>} servers Map of server name → entry.
   * @param {string} ks (admin)
   * @returns {Promise<{applied:boolean, result?:any, sent?:object, _meta:object}>}
   */
  async setMcpServers(configId, servers, ks) {
    this._.assertAdmin(ks, 'intellectConfig.setMcpServers');
    requireInt(configId, 'intellectConfig.setMcpServers configId');
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
      throw bad('intellectConfig.setMcpServers needs a map of server name → {url} (pass {} to clear).');
    }
    const ARRAY_FIELDS = [['allowedTools', 'allowed_tools'], ['allowedPrompts', 'allowed_prompts'], ['allowedResources', 'allowed_resources']];
    const wire = {};
    for (const [name, s] of Object.entries(servers)) {
      if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
        throw bad(`intellectConfig.setMcpServers server name "${name}" must match /^[a-zA-Z0-9_-]+$/ (letters, digits, "_", "-" only).`);
      }
      if (!s || typeof s !== 'object' || Array.isArray(s) || typeof s.url !== 'string') {
        throw bad(`intellectConfig.setMcpServers["${name}"] must be an object with a string url.`);
      }
      let u;
      try { u = new URL(s.url); } catch { throw bad(`intellectConfig.setMcpServers["${name}"].url is not a valid URL: ${JSON.stringify(s.url)}.`, 'invalid_url'); }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        throw bad(`intellectConfig.setMcpServers["${name}"].url must be http(s), got ${u.protocol}//.`, 'invalid_url');
      }
      const entry = { url: s.url };
      if (s.transport !== undefined) {
        if (s.transport !== 'streamable_http' && s.transport !== 'sse') {
          throw bad(`intellectConfig.setMcpServers["${name}"].transport must be 'streamable_http' or 'sse', got ${JSON.stringify(s.transport)}.`);
        }
        entry.transport = s.transport;
      }
      if (s.headers !== undefined) {
        if (!s.headers || typeof s.headers !== 'object' || Array.isArray(s.headers) || Object.values(s.headers).some((v) => typeof v !== 'string')) {
          throw bad(`intellectConfig.setMcpServers["${name}"].headers must be an object of string → string.`);
        }
        entry.headers = s.headers;
      }
      for (const [camelKey, wireKey] of ARRAY_FIELDS) {
        const v = s[camelKey];
        if (v === undefined) continue;
        if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x)) {
          throw bad(`intellectConfig.setMcpServers["${name}"].${camelKey} must be an array of non-empty strings.`);
        }
        entry[wireKey] = v;
      }
      wire[name] = entry;
    }
    const { result, sent } = await this.patch(configId, { mcp_servers: wire }, ks);
    return { applied: true, result, sent, _meta: meta({ partnerId: this._.partnerId, source: 'genie/intellect.mcp_servers', scope: `configId:${configId}` }) };
  }

  // ─────────────────────────── Describe (the full editable surface) ───────────────────────────

  /**
   * One-shot read of the whole editable surface: every key in
   * {@link EDITABLE_FIELDS} with its current value (`null` when the server did
   * not echo it), plus `capabilityNames` (every known capability) so a UI can
   * render a full grid. Secrets are names-only. READ, no state change.
   * @param {number} configId @param {string} ks (admin)
   * @returns {Promise<{type:string, editable:Record<string,unknown>, capabilityNames:readonly string[], _meta:object}>}
   */
  async describe(configId, ks) {
    this._.assertAdmin(ks, 'intellectConfig.describe');
    requireInt(configId, 'intellectConfig.describe configId');
    const cur = (await this._.genie('v1/intellect/get', { id: configId }, ks)).data || {};
    const type = cur.type || 'internal';
    /** @type {Record<string,unknown>} */
    const editable = {};
    for (const k of EDITABLE_FIELDS) {
      if (k === 'secrets') {
        // Never echo values — names only (write-only contract).
        const map = (cur.secrets && typeof cur.secrets === 'object' && !Array.isArray(cur.secrets)) ? cur.secrets : {};
        editable.secrets = { names: Object.keys(map).sort() };
      } else if (k === 'mcp_servers') {
        // The backend echoes headers back verbatim (it's not a secret store for
        // this field, just a template string) — we still collapse it to a
        // boolean here so a header value never round-trips through describe().
        // allowedTools/allowedPrompts/allowedResources have no such concern and
        // are passed through as the backend's real stored value.
        const raw = (cur.mcp_servers && typeof cur.mcp_servers === 'object' && !Array.isArray(cur.mcp_servers)) ? cur.mcp_servers : {};
        const servers = {};
        for (const [name, entry] of Object.entries(raw)) {
          const e = (entry && typeof entry === 'object' && !Array.isArray(entry)) ? entry : {};
          servers[name] = {
            url: typeof e.url === 'string' ? e.url : null,
            transport: e.transport === 'sse' ? 'sse' : 'streamable_http',
            hasHeaders: Boolean(e.headers && typeof e.headers === 'object' && Object.keys(e.headers).length > 0),
            allowedTools: Array.isArray(e.allowed_tools) ? e.allowed_tools : null,
            allowedPrompts: Array.isArray(e.allowed_prompts) ? e.allowed_prompts : null,
            allowedResources: Array.isArray(e.allowed_resources) ? e.allowed_resources : null,
          };
        }
        editable.mcp_servers = servers;
      } else {
        editable[k] = Object.prototype.hasOwnProperty.call(cur, k) ? cur[k] : null;
      }
    }
    return {
      type,
      editable,
      capabilityNames: CAPABILITIES,
      _meta: meta({ partnerId: this._.partnerId, source: 'genie/intellect.get', scope: `configId:${configId}` }),
    };
  }
}

/**
 * The stored `initialized_variables`, or `{}`.
 * @param {Record<string, unknown>} cfg @returns {Record<string, unknown>}
 */
function initializedVariables(cfg) {
  const v = cfg.initialized_variables;
  return v && typeof v === 'object' && !Array.isArray(v) ? /** @type {Record<string, unknown>} */ (v) : {};
}

/** The field keys of a form, order ignored. @param {any} form @returns {string} */
const formFieldKeys = (form) => JSON.stringify((Array.isArray(form?.properties) ? form.properties : []).map((/** @type {any} */ p) => p?.key).sort());

/**
 * Give each form without an `id` the id of its stored version: the one stored
 * form with the same `title`, or with the same field keys when it has no title.
 * A form keeps no id when the match is not one to one.
 * @param {UserPropertiesForm[]} forms @param {any[]} stored @returns {UserPropertiesForm[]}
 */
function withStoredIds(forms, stored) {
  const explicit = new Set(forms.map((f) => f.id));
  const matches = forms.map((form) => (form.id !== undefined ? [] : stored.filter((s) => (form.title !== undefined
    ? s?.title === form.title
    : formFieldKeys(s) === formFieldKeys(form)))));
  return forms.map((form, i) => {
    const [match, ...others] = matches[i];
    const id = match?.id;
    if (others.length || !Number.isInteger(id) || id < 0 || explicit.has(id) || matches.filter((m) => m.includes(match)).length > 1) return form;
    return { ...form, id };
  });
}

/**
 * An optional string field of a form. `null` and `undefined` mean omitted.
 * @param {unknown} v @param {string} where @param {number} [max] @returns {string|undefined}
 */
function optionalText(v, where, max) {
  if (v === null || v === undefined) return undefined;
  if (typeof v !== 'string') throw bad(`${where} must be a string, got ${JSON.stringify(v)}.`);
  if (max !== undefined && v.length > max) throw bad(`${where} must be at most ${max} characters, got ${v.length}.`);
  return v;
}

/** @param {object} obj @param {readonly string[]} allowed @param {string} where */
function assertKnownKeys(obj, allowed, where) {
  // An unknown key set to null, false or undefined carries no setting, so a read-back list passes.
  const extra = Object.keys(obj).find((k) => !allowed.includes(k) && ![null, false, undefined].includes(/** @type {any} */ (obj)[k]));
  if (extra !== undefined) throw bad(`${where}: unknown key "${extra}". Allowed: ${allowed.join(', ')}.`);
}

/** @param {any} p @param {string} where @returns {UserPropertiesFormField} */
function buildFormField(p, where) {
  if (!p || typeof p !== 'object' || typeof p.key !== 'string' || !p.key.trim()) throw bad(`${where}.key must be a non-empty string.`);
  assertKnownKeys(p, FORM_PROPERTY_KEYS, where);
  const type = p.type ?? 'text';
  if (!FORM_FIELD_TYPES.includes(type)) throw bad(`${where}.type must be one of ${FORM_FIELD_TYPES.join(', ')}, got ${JSON.stringify(type)}.`);
  /** @type {UserPropertiesFormField} */
  const out = { key: p.key, type };
  if (p.required !== null && p.required !== undefined) {
    if (typeof p.required !== 'boolean') throw bad(`${where}.required must be true or false, got ${JSON.stringify(p.required)}.`);
    out.required = p.required;
  }
  for (const k of /** @type {const} */ (['label', 'placeholder', 'section'])) {
    const v = optionalText(p[k], `${where}.${k}`, MAX_FORM_TEXT);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/**
 * Validate and build the `initialized_variables.user_properties_forms` list.
 * `secondaryTitle` is sent as `secondary_title`. An optional field that is
 * `null` or `undefined` is left out, so a list you read back is accepted as is.
 * PURE; throws `bad_request` before any network call: no form, a form with no
 * field, an unknown key or field type, a repeated `id`, or a text over its
 * limit. An unknown key set to `null` or `false` is dropped, not refused. A single form object is wrapped into a list.
 * @param {UserPropertiesForm|(UserPropertiesForm & {secondaryTitle?:string})|Array<UserPropertiesForm & {secondaryTitle?:string}>} forms
 * @returns {UserPropertiesForm[]}
 */
export function buildUserPropertiesForms(forms) {
  const list = /** @type {any[]} */ (Array.isArray(forms) ? forms : [forms]);
  if (list.length === 0) throw bad('user_properties_forms must be a non-empty list of { properties:[{key,type}] } (use clearUserPropertiesForms to remove every form).');
  const ids = new Set();
  return list.map((form, f) => {
    const where = `user_properties_forms[${f}]`;
    if (!form || typeof form !== 'object' || Array.isArray(form)) throw bad(`${where} must be an object { properties:[{key,type}] }.`);
    if (form.callStage !== undefined || form.call_stage !== undefined) throw bad(`${where}: callStage is not supported. Say when to ask in purpose.`);
    assertKnownKeys(form, FORM_KEYS, where);
    const props = form.properties;
    if (!Array.isArray(props) || props.length === 0) throw bad(`${where}.properties must be a non-empty array of { key, type }.`);
    /** @type {UserPropertiesForm} */
    const out = { properties: props.map((p, i) => buildFormField(p, `${where}.properties[${i}]`)) };
    const title = optionalText(form.title, `${where}.title`);
    if (title !== undefined) out.title = title;
    const secondaryKey = form.secondaryTitle != null ? 'secondaryTitle' : 'secondary_title';
    const secondary = optionalText(form[secondaryKey], `${where}.${secondaryKey}`);
    if (secondary !== undefined) out.secondary_title = secondary;
    const purpose = optionalText(form.purpose, `${where}.purpose`, MAX_FORM_PURPOSE);
    if (purpose !== undefined) out.purpose = purpose;
    if (form.id != null) {
      if (!Number.isInteger(form.id) || form.id < 0) throw bad(`${where}.id must be a non-negative integer (the id a read returns), got ${JSON.stringify(form.id)}.`);
      if (ids.has(form.id)) throw bad(`${where}.id ${form.id} is used by another form.`);
      ids.add(form.id);
      out.id = form.id;
    }
    return out;
  });
}

/** Map a `lintPrompts` severity onto the audit severities. @param {string} s @returns {'error'|'warn'|'info'} */
const lintSeverity = (s) => (s === 'error' ? 'error' : s === 'warning' ? 'warn' : 'info');

/**
 * What {@link auditIntellectConfig} may check references against.
 * @typedef {object} IntellectAuditContext
 * @property {Array<{id:string, name?:string, config?:unknown}>|null} [tools] The tools that exist, with their config if known. `null` or omitted skips the `tool_not_found` check and the secret scan of tool configs.
 * @property {Array<{id:string}>|null} [skills] The skills the intellect can use: its own and the shared ones. `null` or omitted skips the `skill_not_found` check.
 */

/**
 * Audit one intellect's config. PURE: no network, never throws on odd input.
 * Reuses the SDK's own validators, so it flags what they would refuse or warn
 * about on a write, in a config that is already saved.
 *
 * | code | severity | what it flags |
 * |---|---|---|
 * | `external_intellect` | info | An external intellect has no brain config, so nothing else is checked. |
 * | `invalid_user_properties_forms` | error | {@link buildUserPropertiesForms} rejects the forms. |
 * | `secret_ref_unresolved` | error | A `{{secrets.NAME}}` reference names a secret the intellect does not have. |
 * | `secret_ref_bad_prefix` | error | A `{{variables.secrets.NAME}}` reference renders empty. Use `{{secrets.NAME}}`. |
 * | `secret_ref_bare` | error | A linked `api` tool's OAuth2 `client_secret` is the bare `secrets.NAME`, so the tool sends that text, not the secret. Re-save the tool. |
 * | `prompt_<code>` | per finding | A {@link lintPrompts} finding with a `prompt_` prefix, for example `prompt_duplicate_key`, `prompt_bad_condition` or `prompt_suspect_condition`. A variable that a linked `var` tool sets is not flagged. |
 * | `capabilities_invalid` | warn | {@link validateCapabilities} rejects the capability map. |
 * | `client_tools_not_ready` | warn | {@link clientToolReadiness} warns about the tool setup. |
 * | `knowledge_ids_over_cap` | error | `knowledge_ids` holds more than one record. |
 * | `tool_not_found` | error | `tool_ids` or `thread_start_tools` names a tool that does not exist. |
 * | `skill_not_found` | error | `skill_ids` names a skill that is neither yours nor a shared skill. |
 * | `skill_condition_template` | error | A `skill_ids[].condition` is empty, not a string, or holds `{{ }}`, `{% %}` or `{# #}`. The server answers every turn with an empty reply. |
 * | `skill_condition_suspect` | warn | A `skill_ids[].condition` uses a form that blanks the turn or never matches, such as `AND`, `&&`, `!`, a single `=` or `len()`. |
 * | `tool_condition_template` | error | A linked tool's `condition` is empty, not a string, or holds `{{ }}`, `{% %}` or `{# #}`. |
 * | `tool_condition_suspect` | warn | A linked tool's `condition` uses a form that blanks the turn or never matches. |
 * | `tool_name_builtin` | warn | A linked tool has the same name as a built-in tool (`async_search_knowledge_base`, `search_entries` or `search_web`). |
 * | `tool_arg_unused` | warn | A linked `api` tool declares an arg that no `{arg}` in its url or body uses, so it is never sent. |
 * @param {Record<string, any>} config The intellect, as `intellects.get` returns it.
 * @param {IntellectAuditContext} [ctx]
 * @returns {import('./audit-report.js').AuditFinding[]}
 */
export function auditIntellectConfig(config, ctx = {}) {
  /** @type {import('./audit-report.js').AuditFinding[]} */
  const findings = [];
  const cfg = config && typeof config === 'object' ? config : {};
  const configId = typeof cfg.id === 'number' ? cfg.id : undefined;
  /** @param {'error'|'warn'|'info'} severity @param {string} code @param {string} field @param {string} message @param {string} fix */
  const add = (severity, code, field, message, fix) => {
    findings.push({ severity, code, ...(configId !== undefined ? { configId } : {}), field, message, fix });
  };
  if (cfg.type === 'external') {
    add('info', 'external_intellect', 'type', 'An external intellect has no brain config to audit.', 'Audit the intellect your system hosts instead.');
    return findings;
  }

  const forms = /** @type {any} */ (initializedVariables(cfg).user_properties_forms);
  if (Array.isArray(forms) && forms.length > 0) {
    try { buildUserPropertiesForms(forms); } catch (e) {
      add('error', 'invalid_user_properties_forms', 'initialized_variables.user_properties_forms', String(/** @type {any} */ (e)?.detail ?? e), 'Fix the forms with intellectConfig.setUserPropertiesForms.');
    }
  }

  const toolIds = [...(Array.isArray(cfg.tool_ids) ? cfg.tool_ids : []), ...(Array.isArray(cfg.thread_start_tools) ? cfg.thread_start_tools : [])].map((e) => toolRefId(e) ?? String(e));
  const toolConfigs = (ctx.tools ?? []).filter((t) => toolIds.includes(String(t.id))).map((t) => t.config);
  const refs = validateSecretRefs({
    secretNames: Object.keys(cfg.secrets && typeof cfg.secrets === 'object' ? cfg.secrets : {}),
    tools: toolConfigs, prompts: cfg.prompts, mcpServers: cfg.mcp_servers,
  });
  for (const r of refs.unresolved) {
    add('error', 'secret_ref_unresolved', r.where, `{{secrets.${r.ref}}} in ${r.where} names a secret this intellect does not have, so it renders empty.`, 'Add the secret with intellectConfig.setSecrets, or fix the name.');
  }
  for (const r of refs.badPrefix) {
    add('error', 'secret_ref_bad_prefix', r.where, `{{variables.secrets.${r.ref}}} in ${r.where} renders empty.`, `Write {{secrets.${r.ref}}} instead.`);
  }

  if (Array.isArray(cfg.prompts)) {
    // A saved intellect does not store which request variables the app will send, so an unknown variable is not a defect here.
    // A variable that a linked `var` tool sets is not a client variable, so it needs no gate.
    const toolVars = toolConfigs.flatMap((/** @type {any} */ c) => (c?.type === 'var' && c.args && typeof c.args === 'object' ? Object.keys(c.args) : []));
    for (const f of lintPrompts(cfg.prompts, { allowClientVariables: cfg.allow_client_variables === true, toolVars }).findings.filter((x) => x.code !== 'unknown_variable')) {
      add(lintSeverity(f.severity), `prompt_${f.code}`, f.path ?? 'prompts', f.message, 'Run lintPrompts on the prompts to see this finding in context.');
    }
  }

  if (cfg.capabilities && typeof cfg.capabilities === 'object' && !Array.isArray(cfg.capabilities)) {
    try { validateCapabilities(cfg.capabilities, 'intellectConfig.audit'); } catch (e) {
      add('warn', 'capabilities_invalid', 'capabilities', String(/** @type {any} */ (e)?.detail ?? e), 'Use only names and states listed in CAPABILITIES and CAPABILITY_STATE.');
    }
  }
  for (const w of clientToolReadiness(cfg).warnings) {
    add('warn', 'client_tools_not_ready', 'tool_ids', w, 'Set capabilities:{kaltura_genie_experiences:"off"} on the intellect.');
  }

  if (Array.isArray(cfg.knowledge_ids) && cfg.knowledge_ids.length > 1) {
    add('error', 'knowledge_ids_over_cap', 'knowledge_ids', `knowledge_ids holds ${cfg.knowledge_ids.length} records. An intellect takes one.`, 'Keep one record with intellectConfig.setKnowledgeIds.');
  }

  if (ctx.tools) {
    const known = new Set(ctx.tools.map((t) => String(t.id)));
    for (const field of ['tool_ids', 'thread_start_tools']) {
      for (const id of (Array.isArray(cfg[field]) ? cfg[field] : []).map((e) => toolRefId(e) ?? String(e)).filter((x) => !known.has(x))) {
        add('error', 'tool_not_found', field, `${field} lists tool ${id}, which does not exist.`, `Drop it with intellectConfig.${field === 'tool_ids' ? 'setToolIds' : 'setThreadStartTools'}.`);
      }
    }
  }
  for (const [i, entry] of (Array.isArray(cfg.skill_ids) ? cfg.skill_ids : []).entries()) {
    const problem = entry?.condition == null ? null : conditionProblem(entry.condition);
    if (problem) add('error', 'skill_condition_template', `skill_ids[${i}].condition`, `skill_ids[${i}].condition ${problem}.`, 'Rewrite it as a bare expression with intellectConfig.setSkillIds, for example "sys__avatar_enabled".');
    else for (const w of conditionWarnings(entry?.condition)) add('warn', 'skill_condition_suspect', `skill_ids[${i}].condition`, `skill_ids[${i}].condition ${w}.`, 'Rewrite it with intellectConfig.setSkillIds. A wrong condition can blank every turn.');
  }
  for (const t of (ctx.tools ?? []).filter((x) => toolIds.includes(String(x.id)))) {
    const secret = /** @type {any} */ (t.config)?.request?.authentication?.client_secret;
    if (typeof secret === 'string' && /^secrets\.[A-Za-z_][A-Za-z0-9_]*$/.test(secret.trim())) {
      add('error', 'secret_ref_bare', `tool ${t.id}.request.authentication.client_secret`, `Tool ${t.id} stores the bare ${secret.trim()}, so it sends that text, not the secret.`, `Re-save it: const t = await mgmt.tools.get('${t.id}', ks); await mgmt.tools.update('${t.id}', { config: t.config }, ks).`);
    }
    const builtin = [t.name, /** @type {any} */ (t.config)?.name].find((n) => typeof n === 'string' && BUILTIN_TOOL_NAMES.includes(n));
    if (builtin) add('warn', 'tool_name_builtin', `tool ${t.id}.name`, `Tool ${t.id} is named "${builtin}", the same name as a built-in tool.`, 'Give it a name of its own with tools.update.');
    const condition = /** @type {any} */ (t.config)?.condition;
    const problem = condition == null ? null : conditionProblem(condition);
    if (problem) add('error', 'tool_condition_template', `tool ${t.id}.condition`, `Tool ${t.id} condition ${problem}.`, 'Rewrite it as a bare expression with tools.update.');
    else for (const w of conditionWarnings(condition)) add('warn', 'tool_condition_suspect', `tool ${t.id}.condition`, `Tool ${t.id} condition ${w}.`, 'Rewrite it with tools.update. A wrong condition can blank every turn.');
    for (const name of unusedApiArgs(t.config)) {
      add('warn', 'tool_arg_unused', `tool ${t.id}.args.${name}`, `Tool ${t.id} declares arg "${name}", but no {${name}} in its request url or body uses it. The arg is never sent.`, `Put {${name}} in request.url or in a string value of request.body, or remove the arg, with tools.update.`);
    }
  }
  if (ctx.skills) {
    const known = new Set(ctx.skills.map((s) => String(s.id)));
    for (const entry of Array.isArray(cfg.skill_ids) ? cfg.skill_ids : []) {
      const id = String(entry?.id ?? entry);
      if (!known.has(id)) add('error', 'skill_not_found', 'skill_ids', `skill_ids lists skill ${id}, which does not exist.`, 'Drop it with intellectConfig.setSkillIds.');
    }
  }
  return findings;
}
