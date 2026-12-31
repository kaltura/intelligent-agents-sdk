[← Back to Lifecycle](README.md)

# Recipe: Summarize Every Conversation and Email the Results, Automatically

How to turn "someone has to read every transcript and decide what matters" into "the backend tells you, automatically, the moment a conversation ends." Two lifecycle rules do the whole job, with zero polling and zero app-side glue. One rule extracts a summary and topic the instant a session ends. A second rule emails a human the instant that extraction finishes. This recipe is the hands-on walkthrough; [`README.md`](README.md) is the terse field-by-field reference this recipe links back to instead of repeating.

---

## The mental model

Three pieces, always in this order:

| Piece | What it is | Example |
|---|---|---|
| **Event** | Something the backend already noticed happened to a `thread` | `session_ended` (a conversation just ended), `analysis_updated` (an insight just got written) |
| **Rule** | `{eventType, objectType, eventConditions?, action}` you create once via `mgmt.lifecycle.create()` | "when a `session_ended` fires, run this action" |
| **Action** | What runs automatically, server-side, when the rule matches | `triggerInsightSettingsKai` (extract structured data with an LLM, per a reusable `InsightSettings` definition) or `sendInsightEmail` (email a human). See [The action types](README.md#the-action-types) for every action |

The two actions chain naturally. `triggerInsightSettingsKai` writes its results into the thread's `thread_metadata.analysis`. That write is itself an `analysis_updated` event, which a second rule can react to. That's the whole recipe below: rule 1 reacts to `session_ended` and produces analysis, rule 2 reacts to `analysis_updated` and emails it.

---

## Recipe A: Extract a summary the moment a session ends

`triggerInsightSettingsKai` doesn't take the insight's definition inline. It references one or more [`InsightSettings`](README.md#insightsettings-reusable-insight-definitions) entities by id. Define those first:

```js
const topic = await mgmt.insightSettings.create({
  key: 'TOPIC', title: 'Topic', prompt: 'What was the main topic of this conversation, in 1-3 words?', valueType: 'string',
}, adminKs);
const nextStep = await mgmt.insightSettings.create({
  key: 'CUSTOM', title: 'Next step', prompt: 'One actionable next step for the support team, or "none".', valueType: 'string',
}, adminKs);
```

Then reference both from the rule:

```js
await mgmt.lifecycle.create({
  name: 'Summarize on session end',
  systemName: 'auto_summary_v1',
  eventType: 'session_ended',
  objectType: 'thread',
  eventConditions: [{ field: 'object.agent_id', operator: 'eq', value: '<agent-uuid>' }],
  action: { actionType: 'triggerInsightSettingsKai', insightSettingsIds: [topic.id, nextStep.id] },
}, adminKs);
```

Notice there's no `SUMMARY` insight setting here. Every partner already gets one for free, see [Every session already gets a SUMMARY, for free](README.md#every-session-already-gets-a-summary-for-free) for why. `TOPIC` and `CUSTOM` are both included here because Recipe B's email preset needs all three of `SUMMARY`/`TOPIC`/`CUSTOM` present, see the gotcha below.

Every [`InsightSettings`](README.md#insightsettings-reusable-insight-definitions) entity needs a `prompt` and a `valueType`. Omit either and `insightSettings.create` throws `bad_request` before any request. Every conversation gets a structured recap with zero app-side code: no cron job polling for "threads that just ended," no app server involved at all.

---

## Recipe B: Email a human the moment that analysis lands

```js
await mgmt.lifecycle.create({
  name: 'Email support lead on analysis update',
  systemName: 'analysis_alert_v1',
  eventType: 'analysis_updated',
  objectType: 'thread',
  eventConditions: [
    { field: 'object.agent_id', operator: 'eq', value: '<agent-uuid>' },
    { field: 'changed_keys', operator: 'has_all', value: ['SUMMARY', 'TOPIC', 'CUSTOM'] },
  ],
  action: {
    actionType: 'sendInsightEmail',
    recipients: ['support-lead-kaltura-user-id'],
    presetType: 'conversationInsightExample',
  },
}, adminKs);
```

Three things about this action that aren't obvious from the field names:

1. **It only fires on `analysis_updated`.** Attach it to a `session_ended` rule and it does nothing. Nothing errors, nothing sends.
2. **The template picks the address, not `recipients`.** With `{USER.email}`, as in the preset, each recipient must be a Kaltura user id, and the mail goes to that user's profile address. An entry that is not a user gets nothing, with no error. To mail a visitor who is not a user, use [Recipe C](#recipe-c-email-a-visitor-a-follow-up).
3. **`presetType: 'conversationInsightExample'` is the zero-setup path.** It needs no template setup. An explicit `templateId` (instead of `presetType`) points at a template you author yourself via [`mgmt.emailTemplates`](README.md#emailtemplates-managing-the-templates-sendinsightemail-references), with your own subject, body, and branding, instead of the preset's fixed layout.

### The gotcha that will bite you first: token mismatch

`conversationInsightExample`'s template needs three insight values by key: **`SUMMARY`, `TOPIC`, and `CUSTOM`** (exactly those keys, case-sensitive). `AGENTNAME`, `CTAURL`, and `USER` are filled in automatically, so you never provide those. If the thread's analysis doesn't have all three of `SUMMARY`/`TOPIC`/`CUSTOM`, the email send is skipped at run time with no error. `mgmt.lifecycle.audit(ks)` flags the mismatch as `template_tokens_unproduced`. See [Audit your rules](README.md#audit-your-rules). `SUMMARY` comes free from the always-on system preset (see [`README.md`](README.md#every-session-already-gets-a-summary-for-free)). Recipe A's own `InsightSettings` above supply the other two, with `key:'TOPIC'` and `key:'CUSTOM'` matching exactly what the template looks for.

Pick whatever `prompt` fits your use case for `CUSTOM`. The template only cares about the `key`, never the prompt text.

---

## Recipe C: Email a visitor a follow-up

For a sales or support agent on a public page: the visitor asks for a follow-up and gives an address. They do not need a Kaltura user. An insight picks up the address, and a template with no `USER` token sends to it.

```js
const address = await mgmt.insightSettings.create({
  key: 'LEADEMAIL', // also a template token, so letters and digits only
  title: 'Follow-up address',
  prompt: 'The email address the visitor gave, only if they asked for a follow-up. Reply with the address and nothing else. If they gave none or did not ask, reply with an empty string.',
  valueType: 'string',
}, adminKs);

const template = await mgmt.emailTemplates.create({
  appGuid: '<your-app-guid>',
  name: 'Visitor follow-up',
  subject: 'The follow-up you asked for',
  body: '<p>Thanks for visiting. Here is what you asked for.</p>',
  toAttributePath: '{LEADEMAIL}',
  msgParamsMap: { LEADEMAIL: { type: 'String' } },
}, adminKs);

const agentScope = { field: 'object.agent_id', operator: 'eq', value: '<agent-uuid>' };
await mgmt.lifecycle.create({
  name: 'Find the follow-up address',
  systemName: 'followup_extract_v1',
  eventType: 'session_ended',
  objectType: 'thread',
  eventConditions: [agentScope],
  action: { actionType: 'triggerInsightSettingsKai', insightSettingsIds: [address.id] },
}, adminKs);
await mgmt.lifecycle.create({
  name: 'Send the follow-up',
  systemName: 'followup_send_v1',
  eventType: 'analysis_updated',
  objectType: 'thread',
  eventConditions: [agentScope, { field: 'changed_keys', operator: 'has_all', value: ['LEADEMAIL'] }],
  action: { actionType: 'sendInsightEmail', recipients: ['visitor-followup'], templateId: template.id },
}, adminKs);
```

| Rule | Why |
|---|---|
| Give `recipients` one entry. Any string works | It is required but does not pick the address. Each entry sends one more copy to the same address |
| No address means no mail | An empty value is not an address, so nothing is sent |
| Send only when the visitor asked | They have to expect the mail |
| Have the visitor type the address, or confirm it letter by letter | A misheard address sends the mail to a stranger |
| Keep the wording fixed. Think twice before adding `{SUMMARY}` | A visitor can steer free text, and can type someone else's address |

The mail is not instant. A text conversation can take about 10 minutes to count as ended.

---

## Scoping the alert to one agent

Both recipes use `eventConditions` with `object.agent_id`. The SDK requires it: see [Scope every rule to an agent](README.md#scope-every-rule-to-an-agent). The rule only matches conversations started with a KS that carries the agent id. A token minted without one leaves every thread's `agent_id` as `"default"`, so it can never match. Mint with `createAgentToken({ agentId })` (see [Conversation token or agent token?](../api/authentication.md#conversation-token-or-agent-token)), and see [`README.md`'s scoping section](README.md#scoping-a-rule-to-one-agent) for the full explanation.

---

## Reading the results back

Once `triggerInsightSettingsKai` finishes (it runs asynchronously, so the values are not there the moment the session ends), the values land in the thread's `thread_metadata.analysis`, keyed by each `InsightSettings.key`:

```js
const thread = await mgmt.threads.get(threadId, adminKs);
console.log(thread.thread_metadata.analysis); // { SUMMARY: '...', TOPIC: '...', CUSTOM: '...' }
```

You only need this for a dashboard or a "show me the recap" UI. If all you want is the email, Recipe B already handles delivery. You don't need to read this back yourself.

---

## Test both rules in seconds, without waiting for a real event

Waiting for a real conversation to end and a real analysis to land is not how you iterate on rule design. `mgmt.lifecycle.match()` answers "if this event happened right now, which rules would fire?" against data you make up, instantly, with no thread and no waiting:

```js
const { matchedRules } = await mgmt.lifecycle.match(
  'thread', 'session_ended',
  { object: { agent_id: 'agent-1', thread_id: 'thread-1', user_id: 'user-1', origin: 0 } },
  adminKs,
);
```

`object` needs `agent_id`, `thread_id`, `user_id` and `origin`, see [Discovery and dry-run testing](README.md#discovery-and-dry-run-testing). Omit one and it 400s naming the missing path. Expect to see your own rule nested inside a grouped `matchedRules[]` entry's `rules[]` array, together with the built-in summary rule.

Every partner has that built-in rule by default. It's not something you configured (see [`README.md`'s note on grouped matches](README.md#discovery-and-dry-run-testing)). Run this after creating each rule to confirm it matches before you ever touch a real conversation.

---

## Minimal runnable example

[`examples/lifecycle-insights-and-email.mjs`](../../examples/lifecycle-insights-and-email.mjs) lists the filterable fields, creates the `InsightSettings` and both rules above, dry-run tests each with `match()`, audits them with `lifecycle.audit()`, then cleans up. All against the real API, no waiting for a real session to end:

```bash
export AGENTIC_PARTNER_ID=1234567
export AGENTIC_ADMIN_SECRET=your_admin_secret_here
export DEMO_AGENT_ID=<your-agent-id>
node examples/lifecycle-insights-and-email.mjs
```

`DEMO_AGENT_ID` defaults to a placeholder agent, which the audit flags as `agent_not_found`. Set it to a real agent id.

---

## Common pitfalls

| Symptom | Cause | Fix |
|---|---|---|
| `insightSettings.create` throws `bad_request`: `valueType must be one of...` | `valueType` omitted or not one of the supported types | Add a valid `valueType` to every `InsightSettings` entity |
| `lifecycle.create` throws `invalid_insight_settings`, and `err.detail` says `Insight settings not found for partner <pid>: <ids>` | An id in `insightSettingsIds` doesn't exist, or belongs to a different partner | Create the `InsightSettings` entity first and use the id it returns |
| A rule references a real `insightSettingsIds` id but that insight never gets extracted | The referenced `InsightSettings` entity has `status:'disabled'` | `mgmt.insightSettings.update(id, {status:'active'}, ks)` |
| `sendInsightEmail` rule never sends anything, no error at run time | The paired `triggerInsightSettingsKai` rule doesn't produce every key the preset needs | Match Recipe A's `InsightSettings.key` values to the preset's requirements exactly (see the gotcha above). `mgmt.lifecycle.audit(ks)` flags it as `template_tokens_unproduced`. See [Audit your rules](README.md#audit-your-rules) |
| `sendInsightEmail` sends nothing to some recipients, or nothing at all | The template uses `{USER.email}` and the recipient is not a Kaltura user, or `msgParamsMap` names a token other than `USER`, `AGENTNAME`, `CTAURL` or an insight key | Fix the token name, or for a visitor use [Recipe C](#recipe-c-email-a-visitor-a-follow-up) |
| A `sendInsightEmail` rule attached to `session_ended` does nothing | That action only fires on `analysis_updated` | Change `eventType` to `analysis_updated` |
| `lifecycle.create` or `update` throws `lifecycle_unscoped` | A `thread` rule has no `object.agent_id` condition (`eq` with an id, or `in` with a non-empty array of ids), so it would run for every agent on the partner | Add `{field:'object.agent_id', operator:'eq', value:'<agent-uuid>'}`, or pass `{ partnerWide: true }` to run on every agent on purpose |
| `lifecycle.create` or `update` throws `lifecycle_email_unfiltered` or `lifecycle_webhook_unfiltered` | An email or webhook rule on `analysis_updated` has no `changed_keys` condition, so it would act on every analysis update | Add `{field:'changed_keys', operator:'has_all', value:['SUMMARY', ...]}`, or pass `{ emailOnEveryUpdate: true }` (email) or `{ webhookOnEveryUpdate: true }` (webhook) on purpose |
| `lifecycle.create` 400s on a badge and `err.body.message` talks about the score range | A `type:'boolean'` badge has no `score` | Set `score` on every boolean badge. See [The action types](README.md#the-action-types) |
| `eventConditions` on `object.agent_id` never matches | The thread was created with a token minted without an agent id | Mint with `mgmt.sessions.createAgentToken({agentId})` |
| `lifecycle.match` 400s: `eventData.object.user_id: Invalid input...` | A required field missing from the dry-run `object` | Pass `agent_id`, `thread_id`, `user_id` and `origin: 0` together |
| A rule matches in `match` but never runs on a real thread | The thread's `origin` is not `0` | Actions run only for standard conversations. See [Discovery and dry-run testing](README.md#discovery-and-dry-run-testing) |
| `insightSettings.create` throws `bad_request` for a missing `prompt` | Every `InsightSettings` entity needs a `prompt` | See [InsightSettings](README.md#insightsettings-reusable-insight-definitions) |
| You want to change the built-in `SUMMARY` insight's prompt | No field changes it. See [Every session already gets a SUMMARY](README.md#every-session-already-gets-a-summary-for-free) | Give your own insight settings distinct `key`s and use those instead |
| A rule saved fine but nothing happens, or you inherited a partner's rules | A setting, template or agent the rule points at was deleted or disabled after it was saved | Run `mgmt.lifecycle.audit(ks)`. Every finding names the rule and the fix. See [Audit your rules](README.md#audit-your-rules) |
| You create a `triggerDtcKai` rule and expect to pass fields on the action | It takes no caller-supplied fields. See [The action types](README.md#the-action-types) | Use `triggerInsightSettingsKai` with one insight setting per field |

---

## Related docs

| Doc | What it adds |
|---|---|
| [`README.md`](README.md) | The full field-by-field reference: every rule shape, the action types, `InsightSettings`, the full CRUD + discovery method table |
| [`examples/lifecycle-insights-and-email.mjs`](../../examples/lifecycle-insights-and-email.mjs) | The runnable example this recipe walks through |
| [`GETTING-STARTED.md`](../../GETTING-STARTED.md) | Where `configId`/`agentId` and the admin token in the examples above come from |
