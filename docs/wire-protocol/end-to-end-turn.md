[← Back to Wire Protocol](../WIRE-PROTOCOL.md)

# End-to-End Turn

## 8. End-to-end turn (what fires, in order)

A user turn, as captured:

```
(user speaks / or → onTextEntered {text, isFinal})
← debug_vad_speech_detected {isFinal:false, segmentType:"new"|"correction"}   (interim, repeats)
← debug_vad_speech_detected {isFinal:true,  segmentType:"final"}              (commit)
← debug_conversationStateChange {…}                                          (diagnostic)
← debug_llm_input {userInput}
← agent_start_speech {speechId, turnId}
← agent_raw_text delta type=think → (then) type=avatar (streamed)             (agent output)
← generatingSpeech {text}                                                     (clean sentences)
← debug_stvTaskGenerated {text, duration}                                     (raw chunks, pre-audio)
← agentTurnToTalk {userTranscription?}
← stvSpeechChunk {text, durationMs}                                           (authoritative captions)
← stvStartedTalking {}                                                        (lips move → video speaks)
← agent_raw_text delta type=share {canShare} ; type=think isFinal:true
← agent_end_turn ; stvFinishedGenerating
← stvFinishedTalking {agentContent}                                           (turn done)
← debug_conversationStateChange {…}                                          (diagnostic)
```

**Barge-in** is when the user interrupts the avatar mid-turn. It's triggered by a new `debug_vad_speech_detected` (voice) or by `→ onTextEntered {text:'', isFinal:false, isSpeechStart:true}` (typed, via `speak()`/`interrupt()`). Either one produces `← agentInterrupted {}` and an early `stvFinishedTalking` with the truncated `agentContent`. In tap-to-talk mode, typed barge-in uses [the tap events](events-catalog.md#tap-to-talk-in-detail).

**Runtime behavior for integrators reasoning about turns:**

- **The user's words arrive after the reply starts.** On a spoken turn, `generatingSpeech` for the first reply sentence comes before `agentTurnToTalk`. The SDK emits `transcript {type:'final'}` for the sentence and then `transcript {type:'user'}` for the question. Rendering `transcript` events in arrival order puts the question under its own answer. Do not use arrival order. The `user` event carries the `speechId` of the reply it prompted, so `TranscriptLog` can put it back in front of that reply:

  ```js
  import { TranscriptLog } from '@kaltura/intelligent-agents/experience';

  const log = new TranscriptLog();
  session.on('transcript', (tr) => {
    const added = log.add(tr);   // null for a partial caption
    if (added) list.insertBefore(row(added.entry), list.children[added.index] ?? null);
  });
  ```

  `speechId` is `null` on a `user` line with no reply to pair with (typed text on `KalturaChatSession`, or a second line for a reply that already has one). The log appends those at the end. Turns with no user words (the opening, a check-in, the goodbye) send `agentTurnToTalk` with no `userTranscription` and emit no `user` line.
- **Turn segmentation.** `agent_start_speech` comes once for every input the server answers: words, a tap, a click, a form. Each has a new `speechId`, and the reply to the input before it is dropped. `isNewTurn` is `false` when the new text repeats or extends the previous text, so the first reply after an opening and a question asked again both arrive with `false`, and `true` otherwise. A long spoken question arrives as several `agent_start_speech` frames, each answering the words heard so far, and the reply that plays answers the last. The SDK's turn timing starts a new turn for every new `speechId` and does not rely on `isNewTurn`.
- **New request or continuation.** The SDK's per-turn state starts over for a new request only: the client-command dedupe, the tool-spiral counters, `Presenter`'s `oneNavPerTurn`, `SiteNavigator`'s `oncePerTurn` and the GenUI clear. The `turnStart` event reports it as `isNewTurn` and keeps the frame's own flag as `serverIsNewTurn`, because the frame's flag is `false` for a command the user repeats. A reply is a new request when the server says `isNewTurn:true`, when it is the first reply of the session, when the reply before it played to the end, failed, or ended with nothing left to say (text or tool segments only, or speech that never started), when that reply ended and the user then sent text, tapped or clicked a rendered element, when the user spoke over that reply and said something else or the same command again, when the user said the command again before that reply was spoken (the new reply answers the same words with only a repeat added, and your app sent no text in between), or when that reply has been quiet for 20 s. The parts of one continuous spoken request arrive up to about 12 s apart in slow speech and in some languages, so a shorter window would split it. Set `turnQuietMs` in the session options to change the window (default 20000, minimum 1000, `Infinity` turns the rule off): lower it for an app that takes short spoken commands, raise it for long dictation. Otherwise it continues the request: the reply before it was replaced before it finished, or the user spoke on over it and this reply answers the words so far plus the new ones. A part that the server itself flags `isNewTurn:true` is a new request, even while the user is still speaking. After a reply with nothing left to say, a spoken request can come back as the words so far plus new ones. It is a new request, but a command already run does not run again, unless the added words only repeat what was just said.

## 9. Reproduce / re-capture

See the SDK's committed fixture at [`test/fixtures/golden-session.json`](https://github.com/kaltura/intelligent-agents-sdk/blob/main/test/fixtures/golden-session.json). To observe live traffic against a real session, wire a `debugMode`-gated log panel to print every socket event via `session.on(...)` handlers, or attach a scratch `socket.onAny` listener in a browser console. There is no dedicated capture tool in this repo.

## Related docs

| Doc | Covers |
|---|---|
| [connection-basics.md](connection-basics.md) | The connect sequence and committed fixture this section walks through |
| [events-catalog.md](events-catalog.md) | Every event named in the trace above |
| [../WIRE-PROTOCOL.md](../WIRE-PROTOCOL.md) | Back to the index |
