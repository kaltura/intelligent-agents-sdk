# Collecting structured data from a viewer (`user_properties_forms`)

This page shows how to make an agent ask the viewer for typed data mid-conversation, and how to answer. Examples: a support ticket's category, a booking's preferred date, a survey rating, or a lead's email and phone.

## What it is and isn't

A form is part of the [intellect](../README.md#architecture) config. It is stored in `initialized_variables.user_properties_forms`, a list of forms:

<!-- nova-target: structured-data-forms-example | Configure structured data forms example -->

```js
await mgmt.intellectConfig.setUserPropertiesForms(configId, [
  {
    title: 'Open a ticket',
    purpose: 'Ask when the viewer reports a problem.',
    properties: [
      { key: 'issueCategory', label: 'Category', required: true },
      { key: 'contactEmail', type: 'email', section: 'Contact' },
    ],
  },
], adminKs);
```
<!-- /nova-target -->

The call replaces the list of forms. Every other key in `initialized_variables` stays. You can pass one form object or an array.

| Form key | Behavior |
|---|---|
| `properties` | Required. At least one field. |
| `title`, `secondaryTitle` | Optional. The server has a default for each. `secondaryTitle` is sent as `secondary_title`. |
| `purpose` | Optional, up to 1000 characters. What the form is for and when to ask. The agent uses it to choose when to show the form. |
| `id` | Set by the server. An `id` you pass is sent as is. When you omit it, the SDK sends the `id` of the one stored form with the same `title` (with no `title`, the same field keys). |

| Field key | Behavior |
|---|---|
| `key` | Required. The name the value is saved under. |
| `type` | One of `FORM_FIELD_TYPES`: `text` (default), `email`, `number`, `phone`, `date`, `checkbox`. |
| `label`, `placeholder`, `section` | Optional, up to 200 characters. Fields with the same `section` are grouped. |
| `required` | Optional boolean. |

`buildUserPropertiesForms()` checks the list before any network call and throws `bad_request`. It refuses unknown keys (one set to `null` or `false` is dropped), unknown types, a repeated `id`, and `callStage` (say when to ask in `purpose`).

To remove every form, call `mgmt.intellectConfig.clearUserPropertiesForms(configId, adminKs)`. `setUserPropertiesForms` with an empty list throws `bad_request`.

## What your app receives

The agent asks for a form by calling a client tool named `show_user_properties_form`, on the live session and in chat. A form is shown once per conversation, also after a skip.

| Where | What you get |
|---|---|
| `call.args` | `form_id`, and `known_values` when the agent already heard some |
| `call.toolMetadata.args` | The form to draw: `form_id`, `title`, `secondary_title`, and `sections` of `{title, fields}`. Each field has `key`, `label`, `type` and `required`, and `placeholder` and `known_value` when set |

Draw the form, then answer the call with the values, keyed by field `key`. Answer `null` to skip:

```js
import { DEFAULT_RENDERERS, mountWidget } from '@kaltura/intelligent-agents/experience/genui';

session.onToolCall('show_user_properties_form', (args, call) => {
  const id = call.toolMetadata.id;
  mountWidget(DEFAULT_RENDERERS['user-properties-form'](call.toolMetadata.args), panel, {
    replace: true,
    onAction: async (action, { values }) => {
      if (action !== 'submit') return;
      const sent = await session.respondToTool(id, values);
      if (sent.ok) panel.replaceChildren();
    },
  });
  closeButton.onclick = () => session.respondToTool(id, null);   // skip
});
```

| Result | Meaning |
|---|---|
| `{ok: true}` | The agent has the values, or knows the viewer skipped, and replies |
| `http_error` with `status` 422 | A required field is missing or a value is too long. The form is still open: fix it and answer again |
| `http_error` with `status` 404 | Too late. With no answer in 10 minutes the agent moves on |

A value is a string, number or boolean, at most 2000 characters per field and 10000 in total. A `number` field takes a number or a numeric string. Anything else makes `respondToTool()` throw `bad_request`, and the form stays open.

## The default form renderer

`renderUserPropertiesForm()` turns `toolMetadata.args`, or a model with `fields`, `properties` or `items`, into a form descriptor. Its shape and limits are in [genui/widgets.md](genui/widgets.md#8-user-properties-form-renderuserpropertiesform-structured-data-collection).

`mountWidget` builds a `<form class="kgenui__form">` from the descriptor and never uses `innerHTML`:

- A heading per section, and a label and an input per field.
- `email`, `phone`, `number`, `date` and `checkbox` fields get the matching input type. Other types are text inputs.
- Known values are filled in.
- On submit it calls `opts.onAction('submit', {values, formId})`. A `number` value is a number, a checkbox is a boolean, and an empty number or date is left out. Text in a number field stops the submit.

The same widget can also come from your own `show_widget` **client** tool, with `kaltura_genie_experiences` off. Your prompt then decides when to ask, and you send the values with `speak()` or `updateRequestVars()`.

## How to customize or style the form

| Goal | How |
|---|---|
| Change the DOM | Replace the renderer: `renderer.register('user-properties-form', (model) => myShape(model))` |
| Build your own UI | Draw `call.toolMetadata.args` yourself, or pass `mountWidget` a mount **function** instead of an `Element` to get the descriptor |
| Change the style | Style `.kgenui__form`, `.kgenui__section`, `.kgenui__field`, `.kgenui__label`, `.kgenui__input`, `.kgenui__help`, `.kgenui__submit`. The SDK ships **zero CSS** |

## Reading back what the viewer submitted

`session.submitStructuredDataForm(values)` sends the values to the server. The agent does not see them. It emits `setFormLeadInfo`, returns nothing, and has no acknowledgment. To make the agent act on the values, send them in a message with `speak()`, or as request variables with `updateRequestVars()` that your prompt reads. The SDK logs one console warning per session the first time you call it. The SDK has no call that returns the submitted values as structured `{key: value}` data.

`threads.transcript(threadId, ks)` returns the plain-text transcript of the thread (`human:` / `ai:` lines, in the result's `data` field). It carries what the viewer said and typed and what the model replied. It does not carry the raw form object.

For durable, structured access, forward the values yourself. Bridge the submitted values into `request_vars`, then have the model call your own server-side `api` tool that posts them to a CRM, a support system, a spreadsheet, or any other external API. See [EXTERNAL-API-INTEGRATIONS.md](EXTERNAL-API-INTEGRATIONS.md).

## Not to be confused with `kaltura_genie_experiences`

Intellects that use custom `tool_ids` need `kaltura_genie_experiences` off. See [EXTERNAL-API-INTEGRATIONS.md § Don't skip `kaltura_genie_experiences: 'off'`](EXTERNAL-API-INTEGRATIONS.md#dont-skip-kaltura_genie_experiences-off).

**That setting does not affect forms.** `kaltura_genie_experiences` covers the widget families like flashcards, summarization, followups, sources and content galleries. Forms are set on their own.

## Related docs

| Doc | What it adds |
|-----|---------------|
| [EXTERNAL-API-INTEGRATIONS.md](EXTERNAL-API-INTEGRATIONS.md) | Wiring a durable write for the values this doc's forms collect |
| [DYNAMIC-DATA-INJECTION.md](DYNAMIC-DATA-INJECTION.md) | The opposite direction: feeding data *into* the conversation instead of collecting it |
| [CLIENT-COMMANDS.md](CLIENT-COMMANDS.md) | The avatar-driving-your-UI channel, a different silent mechanism from this doc's forms |
| [GENUI-REFERENCE.md](GENUI-REFERENCE.md) | The full GenUI runtime map this form is one entry in |
