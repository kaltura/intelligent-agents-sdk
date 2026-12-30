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

`buildUserPropertiesForms()` checks the list before any network call and throws `bad_request`. It refuses unknown keys, unknown types, a repeated `id`, and `callStage` (say when to ask in `purpose`).

To remove every form, call `mgmt.intellectConfig.clearUserPropertiesForms(configId, adminKs)`. `setUserPropertiesForms` with an empty list throws `bad_request`.

## What your app receives

The agent asks for a form by calling a client tool named `show_user_properties_form`. A form is shown once per conversation.

| Where | What you get |
|---|---|
| `call.args` (from `onToolCall` or `parseToolCall`) | `form_id`. |
| Stream segment `tool_metadata.args` ([`conversations.stream`](api/operate.md)) | The form to draw: `form_id`, `title`, `secondary_title`, and `sections` of `{title, fields}`. Each field has `key`, `label`, `type`, `required`, `placeholder`, and `known_value` when the agent already heard a value. |

Draw the form, then answer the call with the values, keyed by field `key`:

```js
session.onToolCall('show_user_properties_form', async (args, call) => {
  const values = await myForm.open(args.form_id); // your UI
  await session.respondToTool(call.toolMetadata.id, values);
});
```

| Limit | Value |
|---|---|
| Value | A string, number or boolean |
| Length | 2000 characters per field, 10000 in total |
| Required fields | All must be present, or the answer is refused and you can send it again |

The SDK's default form renderer does not draw this call.

## The default form renderer

`renderUserPropertiesForm()` (`src/experience/genui/renderers/user-properties-form.js`) turns a model with `fields`, `properties` or `items` into a form descriptor. Its shape and limits are in [genui/widgets.md](genui/widgets.md#8-user-properties-form-renderuserpropertiesform-structured-data-collection). Use it to draw fields you collect yourself:

- It runs every string through `safeText` and drops any field with no key.
- It shows `number`, `date` and `checkbox` fields as text inputs.

`mountWidget` (`src/experience/genui/renderers/mount.js`) builds a `<form class="kgenui__form">` from the descriptor, with a label and an input per field and a submit button. It never uses `innerHTML`. On submit it calls `opts.onAction('submit', {values, formId})`.

The same widget can also come from your own `show_widget` **client** tool, with `kaltura_genie_experiences` off. Your prompt then decides when to ask.

## How to customize or style the form

| Goal | How |
|---|---|
| Change the DOM | Replace the renderer: `renderer.register('user-properties-form', (model) => myShape(model))` |
| Build your own UI | Pass a mount **function** instead of an `Element`. You get the descriptor. |
| Change the style | Style `.kgenui__form`, `.kgenui__field`, `.kgenui__label`, `.kgenui__input`, `.kgenui__help`, `.kgenui__submit`. The SDK ships **zero CSS**. |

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
