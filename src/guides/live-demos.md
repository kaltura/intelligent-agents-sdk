---
layout: base.njk
title: "Live Demos"
description: "The runnable browser demos and server scripts in the SDK examples folder, and how to start them against your own agent."
eyebrow: How-to Guide
---

# Live Demos

The `examples/` folder has six browser demos, one full app ([Showroom](https://github.com/kaltura/intelligent-agents-sdk/blob/main/examples/showroom/README.md)), four server scripts and an MCP server. They are not hosted. Run them from a clone of the repo. The browser demos need your partner id, plus either an admin secret (to create a throwaway agent) or the widget id of an existing agent. Three of the scripts need the admin secret. `genui-graded-question.mjs` and the MCP server need no credentials.

## Run a browser demo

The demos fetch `/appInit` from a small local server. `examples/dev-server.mjs` is that server. It keeps your admin secret on the server and never sends it to the browser.

```bash
export AGENTIC_PARTNER_ID=…
export AGENTIC_ADMIN_SECRET=…
node examples/dev-server.mjs
```

With an admin secret and no `AGENTIC_WIDGET_ID`, the server provisions a throwaway agent on start. The server does not delete this agent. Set `AGENTIC_WIDGET_ID` to the logged widgetId to reuse it next time, or delete the agent, avatar and intellect yourself ([Management Operations](/reference/api/management-operations/)). For the screen-share demo, also set `AGENTIC_SCREEN_SHARE=1`. The throwaway agent then has its `screenShare` setting on. An existing agent needs that setting on already. Then open a demo from the list below at `http://127.0.0.1:8091/examples/<file>.html`. The server listens on loopback only.

## Browser demos

| File | Shows |
|---|---|
| [browser-experience.html](https://github.com/kaltura/intelligent-agents-sdk/blob/main/examples/browser-experience.html) | The smallest live avatar: type or speak, and watch transcript, disclosure, thinking and barge-in events |
| [deck-presenter.html](https://github.com/kaltura/intelligent-agents-sdk/blob/main/examples/deck-presenter.html) | The avatar walking a slide deck with the `Presenter` helper |
| [screen-share-agent.html](https://github.com/kaltura/intelligent-agents-sdk/blob/main/examples/screen-share-agent.html) | A debugging assistant. The user shares their screen with `startScreenShare()` and asks the avatar about the code, error or app on it |
| [chroma-key-avatar.html](https://github.com/kaltura/intelligent-agents-sdk/blob/main/examples/chroma-key-avatar.html) | The avatar video chroma-keyed with `attachChromaKeyAvatar`, so it sits over your own page |
| [event-timing.html](https://github.com/kaltura/intelligent-agents-sdk/blob/main/examples/event-timing.html) | The core session events (connect timings, transcript, speech, turn, interrupt, warning, error, ended) with a timestamp since `connect()` |

## One Face on many backgrounds

[face-and-backgrounds/](https://github.com/kaltura/intelligent-agents-sdk/blob/main/examples/face-and-backgrounds/) shows one Face on four image backgrounds and one flat color, as five live avatars on one page. It has its own server, which uploads the assets, builds the avatars and agents, and deletes them on Ctrl+C or after `--ttl-minutes` (default 60). It needs the admin secret. The folder also holds the green-screen keying script and the source images. Guide: [Catalog & Assets § Custom look](/reference/api/design/#custom-look-a-face-and-a-background-recommended).

```bash
node examples/face-and-backgrounds/serve.mjs
```

Then open `http://127.0.0.1:8092/`.

## Server scripts

Set your credentials once for the scripts that need them:

```bash
export AGENTIC_PARTNER_ID=…
export AGENTIC_ADMIN_SECRET=…
```

| Run | Needs credentials | Shows |
|---|---|---|
| [`node examples/server-token.mjs "A friendly yoga receptionist"`](https://github.com/kaltura/intelligent-agents-sdk/blob/main/examples/server-token.mjs) | Yes | Provision an agent from a one-line brief (the argument is optional), mint a conversation token and run a headless smoke test |
| [`node examples/request-vars-live-context.mjs`](https://github.com/kaltura/intelligent-agents-sdk/blob/main/examples/request-vars-live-context.mjs) | Yes | Live app context sent to the agent as request variables |
| [`node examples/lifecycle-insights-and-email.mjs`](https://github.com/kaltura/intelligent-agents-sdk/blob/main/examples/lifecycle-insights-and-email.mjs) | Yes | Create the summary and email rules, dry-run them with `lifecycle.match`, audit them, then delete them. Set `DEMO_RECIPIENT_USER_ID` to choose the recipient and `DEMO_AGENT_ID` to use a real agent id |
| [`node examples/genui-graded-question.mjs`](https://github.com/kaltura/intelligent-agents-sdk/blob/main/examples/genui-graded-question.mjs) | No | The `graded-question` GenUI widget, multiple-choice and free-text. It prints the widget descriptor and the `onAction('answer', ...)` payloads. No network and no browser |

## MCP server

```bash
node examples/mcp-live-showcase/server.mjs --port 8877
```

[mcp-live-showcase/server.mjs](https://github.com/kaltura/intelligent-agents-sdk/blob/main/examples/mcp-live-showcase/server.mjs) is a reference MCP server with an open mount (`/mcp`) and an OAuth-protected mount (`/mcp/oauth`). It needs no credentials. The port defaults to 8877 and can also come from `PORT`. To try `mcp_servers` against a live agent, the agentic backend must reach the server, so put it behind an HTTPS tunnel that forwards the `Host` header. See [MCP integrations](/guides/mcp-integrations/).

Related: [Getting started](/getting-started/) and the [Presenter](https://github.com/kaltura/intelligent-agents-sdk/blob/main/README.md#presenter) reference.

