import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KalturaAvatarSession } from '../../src/experience/index.js';
import { FakeSocket, scriptHappyPath, textsEntered } from '../fakes/socket.js';
import { FakeRTCPeerConnection, FakeVideoEl, fakeGetUserMedia, FakeAudioContext, FakeMediaStreamCtor, FakeRTCRtpReceiver, FakeMediaStream, FakeAudioWorkletNode } from '../fakes/rtc.js';
import { createNoiseSuppressor } from '../../src/experience/noise-suppressor.js';
import { SPIRAL_RECOVERY_PREFIX } from '../../src/core/stream.js';
import { assertInvariants } from '../unit/helpers/avatar-media-invariants.js';

/**
 * Resilience stress suite — exercises EVERY failure path of the live runtime with
 * fault injection across all three channels (socket control / ASR uplink / STV
 * downlink), proving the SDK always reaches a defined state and NEVER silently
 * hangs or silently freezes. Complements the Chrome/CDP network-condition
 * harness (real Chrome, throttled networks).
 *
 * The matrix below covers:
 *   - socket recoverable drop + same-instance recovery
 *   - socket recoverable drop, recovery UNAVAILABLE → bounded → ended (no hang)
 *   - socket reconnect with recovered=false → COLD reconnect
 *   - socket reconnect_failed / non-recoverable → clean ended
 *   - ASR media 'failed' → ICE restart → recovered
 *   - STV media 'failed' → WHEP re-subscribe → recovered
 *   - media 'disconnected' transient → self-heals (no spurious recovery)
 *   - media recovery exhausted → cold reconnect → ended on failure
 *   - brain-liveness watchdog after a turn
 *   - granular mic errors
 *   - network online/offline awareness
 */

const CONV_KS = 'djJ8' + Buffer.from('v2|123|geniegpcid:1222').toString('base64url');
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function newSession(overrides = {}) {
  FakeRTCPeerConnection.reset();
  const socket = new FakeSocket();
  const videoEl = overrides.videoEl ?? new FakeVideoEl({ autoCanPlay: true });
  const whepFetch = overrides.fetch ?? (async () => ({ ok: true, status: 201, text: async () => 'v=0\r\nanswer\r\n', headers: { get: () => 'https://srs/whep/resource/1' } }));
  const session = new KalturaAvatarSession({
    token: CONV_KS, srsBaseUrl: 'https://srs.example', turnServerUrl: 'turn.example.com',
    videoEl, socketFactory: () => socket, rtcConstructor: FakeRTCPeerConnection,
    fetch: whepFetch, getUserMedia: overrides.getUserMedia ?? fakeGetUserMedia(),
    networkAware: false,   // tests opt-in explicitly; avoid Node global listener leakage
    mediaStreamConstructor: FakeMediaStreamCtor,
    ...overrides.cfg,
  });
  return { session, socket, videoEl };
}
const stvPeer = () => FakeRTCPeerConnection.instances.find((p) => p.transceivers.some((t) => t.kind === 'video' && t.direction === 'recvonly'));
const asrPeer = () => FakeRTCPeerConnection.instances.find((p) => p.tracks.length > 0 && !p.transceivers.some((t) => t.kind === 'video'));

// ─────────────────────────── socket-control channel ───────────────────────────

test('socket: recoverable drop + same-instance recovery (recovered=true) → no re-join', async () => {
  const { session, socket } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  const ev = [];
  ['reconnecting', 'reconnected', 'ended'].forEach((e) => session.on(e, (p) => ev.push([e, p])));
  const joins = socket.emitsOf('join').length;
  socket.server('disconnect', 'ping timeout');
  assert.equal(session.state, 'reconnecting');
  socket.recovered = true;
  socket.server('connect');
  assert.equal(session.state, 'connected');
  assert.equal(socket.emitsOf('join').length, joins, 'same-instance recovery must NOT re-join');
  assert.deepEqual(ev.map((e) => e[0]), ['reconnecting', 'reconnected']);
  assert.equal(ev[1][1].recovered, true);
  session.disconnect();
});

test('socket: same-instance recovery (recovered=true) also nudges an STV/ASR peer that independently went ICE_DOWN during the same outage', async () => {
  // The socket surviving (connection-state recovery) says nothing about the separate
  // WebRTC peers' ICE state — they can fail independently during the same network blip.
  // Before this fix, a channel stuck 'failed'/'disconnected' at the moment `connect`
  // lands stayed stuck: nothing else re-checks it, which is exactly the avatar-video-
  // never-comes-back bug — the session reports 'connected' while STV is dead.
  const { session, socket } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  const ev = [];
  ['mediaRecovering', 'mediaRecovered', 'reconnected'].forEach((e) => session.on(e, (p) => ev.push([e, p])));
  stvPeer().iceConnectionState = 'failed';   // STV died silently during the outage
  socket.server('disconnect', 'ping timeout');
  assert.equal(session.state, 'reconnecting');
  socket.recovered = true;
  socket.server('connect');
  await delay(700);   // WHEP re-POST + playable-gate settle
  assert.ok(ev.some((e) => e[0] === 'mediaRecovering' && e[1].channel === 'stv'), 'landing back "connected" must recheck STV, not just the socket');
  assert.ok(ev.some((e) => e[0] === 'mediaRecovered' && e[1].method === 're-subscribe'));
  session.disconnect();
});

test('socket: recoverable drop, recovery NEVER lands → bounded → ended (no infinite hang)', async () => {
  const { session, socket } = newSession({ cfg: { reconnectWindowMs: 300 } });
  scriptHappyPath(socket);
  await session.connect();
  let ended = null; session.on('ended', (p) => { ended = p; });
  socket.server('disconnect', 'transport error');
  assert.equal(session.state, 'reconnecting');
  await delay(450);
  assert.equal(session.state, 'disconnected', 'must not hang in reconnecting');
  assert.equal(ended.reason, 'reconnect_timeout');
  session.disconnect();
});

test('socket: reconnect with recovered=false → COLD reconnect (re-join + rebuild, threadId preserved)', async () => {
  const { session, socket } = newSession({ cfg: { reconnectWindowMs: 5000, threadId: 'thr-keep' } });
  scriptHappyPath(socket);
  await session.connect();
  const joins = socket.emitsOf('join').length;
  let reconnected = null; session.on('reconnected', (p) => { reconnected = p; });
  socket.server('disconnect', 'transport close');
  socket.recovered = false;             // new socket / different instance, server session GONE
  socket.server('connect');
  await delay(400);
  assert.ok(socket.emitsOf('join').length > joins, 'cold reconnect must re-join');
  assert.equal(session.state, 'connected');
  assert.equal(reconnected.recovered, false, 'reconnected{recovered:false} signals a cold rebuild');
  // threadId is replayed in the re-join so the brain thread continues.
  const lastJoin = socket.emitsOf('join').at(-1);
  assert.equal(lastJoin.kaltura.threadId, 'thr-keep');
  session.disconnect();
});

test('socket: reconnect_failed event → clean ended (never hang)', async () => {
  const { session, socket } = newSession({ cfg: { reconnectWindowMs: 9000 } });
  scriptHappyPath(socket);
  await session.connect();
  let ended = null; session.on('ended', (p) => { ended = p; });
  socket.server('disconnect', 'transport close');
  assert.equal(session.state, 'reconnecting');
  socket.server('reconnect_failed');
  assert.equal(session.state, 'disconnected');
  assert.equal(ended.reason, 'reconnect_failed');
  session.disconnect();
});

test('socket: non-recoverable drop → ended {reason}, no error event, no reconnect', async () => {
  const { session, socket } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  let ended = null, errored = false, reconnecting = false;
  session.on('ended', (p) => { ended = p; });
  session.on('error', () => { errored = true; });
  session.on('reconnecting', () => { reconnecting = true; });
  socket.server('disconnect', 'io server disconnect');
  assert.equal(session.state, 'disconnected');
  assert.equal(ended.reason, 'io server disconnect');
  assert.equal(errored, false, 'a clean non-recoverable end is not an error');
  assert.equal(reconnecting, false);
});

// ─────────────────────────── ASR uplink channel ───────────────────────────

test('ASR: ICE failed → ICE restart in place (recovered, no cold reconnect)', async () => {
  const { session, socket } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  const ev = [];
  ['mediaRecovering', 'mediaRecovered', 'reconnecting', 'ended'].forEach((e) => session.on(e, (p) => ev.push([e, p])));
  const joins = socket.emitsOf('join').length;
  const asr = asrPeer();
  asr.setIce('failed');
  await delay(50);
  assert.ok(ev.some((e) => e[0] === 'mediaRecovering' && e[1].channel === 'asr'));
  assert.ok(ev.some((e) => e[0] === 'mediaRecovered' && e[1].method === 'ice-restart'), 'ASR recovers via ICE restart');
  assert.ok(socket.didEmit('asr-webrtc-offer'));
  const reoffer = socket.emitsOf('asr-webrtc-offer').at(-1);
  assert.equal(reoffer.is_reconnect, true, 'restart offer marked is_reconnect');
  assert.equal(socket.emitsOf('join').length, joins, 'ICE restart does not re-join');
  assert.equal(session.state, 'connected');
  session.disconnect();
});

test('STV: ICE failed → WHEP re-subscribe (recovered)', async () => {
  let whepPosts = 0;
  const fetch = async (url, init) => {
    if (init?.method === 'DELETE') return { ok: true, status: 200, text: async () => '', headers: { get: () => null } };
    whepPosts++;
    return { ok: true, status: 201, text: async () => 'v=0\r\nanswer\r\n', headers: { get: () => 'https://srs/whep/r/' + whepPosts } };
  };
  const { session, socket, videoEl } = newSession({ fetch });
  scriptHappyPath(socket);
  await session.connect();
  const postsAfterConnect = whepPosts;
  const ev = [];
  ['mediaRecovering', 'mediaRecovered', 'ended'].forEach((e) => session.on(e, (p) => ev.push([e, p])));
  // R-d (plan §5.5.9): a re-subscribe swaps the tracks INSIDE the streams; the element is never touched.
  const streamBefore = session.avatarStream;
  const oldTracks = streamBefore.getTracks();
  const writes = videoEl.srcObjectAssignments, plays = videoEl.playCount;
  stvPeer().setIce('failed');
  await delay(700);   // WHEP re-POST + playable-gate settle
  assert.ok(ev.some((e) => e[0] === 'mediaRecovered' && e[1].method === 're-subscribe'), 'STV recovers by re-subscribing');
  assert.ok(whepPosts > postsAfterConnect, 'a fresh WHEP POST was made');
  assert.equal(session.state, 'connected');
  assert.equal(session.avatarStream, streamBefore, 'avatarStream identity survives a re-subscribe');
  assert.equal(videoEl.srcObjectAssignments, writes, 'srcObject not reassigned on recovery');
  assert.equal(videoEl.playCount, plays, 'play() not called again on recovery');
  assert.ok(oldTracks.every((t) => t.readyState === 'ended'), 'old downlink tracks are stopped');
  const newTracks = session.avatarStream.getTracks();
  assert.deepEqual(newTracks.map((t) => t.kind).sort(), ['audio', 'video']);
  assert.ok(!newTracks.some((t) => oldTracks.includes(t)), 'no stale track survives the swap');
  assert.deepEqual(videoEl.srcObject.getTracks().map((t) => t.kind).sort(), ['audio', 'video'], 'the element plays the new tracks');
  assertInvariants(session._avatarMedia, 'R-d');
  session.disconnect();
});

// ─────────────────────────── the downlink subscription across recovery ───────────────────────────
// Closing the STV peer locally does not free the server's egress session: it stays allocated
// until the WHEP resource is DELETEd. Every path that re-subscribes overwrites the session's
// single Location, so each one has to release the old subscription first, exactly once.

/** WHEP fetch that records every call in order and hands out a fresh Location per POST. */
function whepLedger() {
  const calls = [];
  return {
    calls,
    posts: () => calls.filter((c) => c.method === 'POST').map((c) => c.url),
    deletes: () => calls.filter((c) => c.method === 'DELETE').map((c) => c.url),
    fetch: async (url, init) => {
      const method = init?.method || 'POST';
      calls.push({ method, url });
      if (method === 'DELETE') return { ok: true, status: 200, text: async () => '', headers: { get: () => null } };
      const n = calls.filter((c) => c.method === 'POST').length;
      return { ok: true, status: 201, text: async () => 'v=0\r\nanswer\r\n', headers: { get: () => 'https://srs/whep/r/' + n } };
    },
  };
}

test('STV ICE failed → the re-subscribe releases the previous subscription exactly once', async () => {
  const whep = whepLedger();
  const { session, socket } = newSession({ fetch: whep.fetch });
  scriptHappyPath(socket);
  await session.connect();
  assert.equal(session._whepLocation, 'https://srs/whep/r/1');
  stvPeer().setIce('failed');
  await delay(700);   // WHEP re-POST + playable-gate settle
  assert.equal(session.state, 'connected');
  assert.deepEqual(whep.deletes(), ['https://srs/whep/r/1'], 'the subscription the dead peer held is freed');
  assert.equal(session._whepLocation, 'https://srs/whep/r/2', 'the session now holds the new one');
  // An ICE drop can repeat for the whole session, so the release has to hold on every cycle.
  stvPeer().setIce('failed');
  await delay(700);
  assert.deepEqual(whep.deletes(), ['https://srs/whep/r/1', 'https://srs/whep/r/2']);
  assert.equal(session._whepLocation, 'https://srs/whep/r/3');
  session.disconnect();
  await delay(10);
  assert.deepEqual(whep.deletes(), ['https://srs/whep/r/1', 'https://srs/whep/r/2', 'https://srs/whep/r/3']);
});

test('cold reconnect releases the subscription the dead peers held', async () => {
  const whep = whepLedger();
  const { session, socket } = newSession({ fetch: whep.fetch, cfg: { reconnectWindowMs: 5000 } });
  scriptHappyPath(socket);
  await session.connect();
  socket.server('disconnect', 'transport close');
  socket.recovered = false;             // server session gone: full rebuild
  socket.server('connect');
  await delay(400);
  assert.equal(session.state, 'connected');
  assert.deepEqual(whep.deletes(), ['https://srs/whep/r/1']);
  assert.equal(session._whepLocation, 'https://srs/whep/r/2');
  session.disconnect();
  await delay(10);
  assert.deepEqual(whep.deletes(), ['https://srs/whep/r/1', 'https://srs/whep/r/2']);
});

test('resume() after a server release frees the subscription the paused session held', async () => {
  const whep = whepLedger();
  const { session, socket } = newSession({ fetch: whep.fetch });
  scriptHappyPath(socket);
  await session.connect();
  session.pause();
  socket.server('sessionReadyForResume', {});
  scriptHappyPath(socket);   // the rebuild asks for a fresh stvNewSession
  await session.resume();
  assert.equal(session.paused, false);
  assert.deepEqual(whep.deletes(), ['https://srs/whep/r/1']);
  assert.equal(session._whepLocation, 'https://srs/whep/r/2');
  session.disconnect();
  await delay(10);
  assert.deepEqual(whep.deletes(), ['https://srs/whep/r/1', 'https://srs/whep/r/2']);
});

// ─────────────────────────── avatar media across recovery (plan §5.5.9) ───────────────────────────

/** WHEP fetch whose Nth POST (1-based) fails with `status`; every other POST succeeds; DELETE always ok. */
// Fails POST number `n` and the `count - 1` after it. A 404 or 409 makes the SDK re-create the STV session
// and POST once more, so a failure that must reach the cold reconnect has to outlast that second POST.
function whepFailingAt(n, status = 404, count = 2) {
  let posts = 0;
  return async (url, init) => {
    if (init?.method === 'DELETE') return { ok: true, status: 200, text: async () => '', headers: { get: () => null } };
    posts++;
    if (posts >= n && posts < n + count) return { ok: false, status, text: async () => 'gone', headers: { get: () => null } };
    return { ok: true, status: 201, text: async () => 'v=0\r\nanswer\r\n', headers: { get: () => 'https://srs/whep/r/' + posts } };
  };
}

test('R-d (split): re-subscribe keeps both elements untouched and lands the new tracks in the right element', async () => {
  const videoEl = new FakeVideoEl({ autoCanPlay: true }), audioEl = new FakeVideoEl();
  const { session, socket } = newSession({ videoEl, cfg: { audioEl } });
  scriptHappyPath(socket);
  await session.connect();
  const oldAudio = session.avatarStream.getAudioTracks()[0];
  let recovered = null; session.on('mediaRecovered', (p) => { recovered = p; });
  stvPeer().setIce('failed');
  await delay(700);
  assert.equal(recovered?.method, 're-subscribe');
  assert.equal(videoEl.srcObjectAssignments, 1); assert.equal(audioEl.srcObjectAssignments, 1);
  assert.equal(videoEl.playCount, 1); assert.equal(audioEl.playCount, 1);
  assert.deepEqual(videoEl.srcObject.getTracks().map((t) => t.kind), ['video']);
  assert.deepEqual(audioEl.srcObject.getTracks().map((t) => t.kind), ['audio']);
  assert.notEqual(audioEl.srcObject.getAudioTracks()[0], oldAudio, 'the audio element carries the new audio track');
  assert.equal(oldAudio.readyState, 'ended');
  assertInvariants(session._avatarMedia, 'R-d split');
  session.disconnect();
});

test('R-q: re-subscribe fails (WHEP 404) → cold reconnect; the element is never touched, old tracks stop, mute/volume/sink id survive', async () => {
  // A cold reconnect closes the peers and rebuilds the session; it does NOT tear the media
  // down (that is disconnect()/_endWith()). The rebuilt STV's tracks swap in through attach(),
  // so the app's element keeps its srcObject and never re-plays.
  const videoEl = new FakeVideoEl({ autoCanPlay: true });
  const { session, socket } = newSession({ videoEl, fetch: whepFailingAt(2) });
  scriptHappyPath(socket, { resumingOnRecreate: false });   // a 404 re-creates the STV session on the live socket
  await session.connect();
  session.muteAudioOutput(); session.setAudioOutputVolume(0.4);
  assert.equal(await session.setAudioOutput('spk-7'), true);
  const streamBefore = session.avatarStream, oldTracks = streamBefore.getTracks();
  const ready = []; session.on('mediaReady', (p) => ready.push(p));
  let reconnected = null; session.on('reconnected', (p) => { reconnected = p; });
  stvPeer().setIce('failed');
  await delay(700);
  assert.ok(reconnected, 'cold reconnect completed');
  assert.equal(session.state, 'connected');
  assert.equal(session.avatarStream, streamBefore, 'avatarStream identity survives a cold reconnect');
  assert.ok(oldTracks.every((t) => t.readyState === 'ended'), 'old downlink tracks are stopped');
  assert.ok(!session.avatarStream.getTracks().some((t) => oldTracks.includes(t)), 'no stale track survives');
  assert.equal(session.videoEl, videoEl, 'binding kept');
  assert.deepEqual(videoEl.srcObject.getTracks().map((t) => t.kind).sort(), ['audio', 'video']);
  assert.equal(videoEl.srcObjectAssignments, 1, 'srcObject never reassigned');
  assert.equal(videoEl.playCount, 1, 'play() never called again');
  assert.equal(videoEl.muted, true); assert.equal(videoEl.volume, 0.4); assert.equal(videoEl.sinkId, 'spk-7');
  assert.equal(videoEl.mutedWrites, 1); assert.equal(videoEl.volumeWrites, 1); assert.equal(videoEl.setSinkIdCalls.length, 1);
  assert.equal(session.audioOutputMuted, true); assert.equal(session.audioOutputVolume, 0.4);
  assert.equal(ready.length, 1, 'the rebuilt STV fires mediaReady once (same as main)');
  assertInvariants(session._avatarMedia, 'R-q');
  session.disconnect();
});

test('R-n: setAudioEl() while a cold reconnect is in flight ends with the NEW audio track on the audio element, bound once', async () => {
  const videoEl = new FakeVideoEl({ autoCanPlay: true });
  const { session, socket } = newSession({ videoEl, cfg: { reconnectWindowMs: 5000 } });
  scriptHappyPath(socket);
  await session.connect();
  const oldAudio = session.avatarStream.getAudioTracks()[0];
  const audioEl = new FakeVideoEl();
  const p = session._coldReconnect('media stv failed');
  await delay(0);   // peers closed, rebuild in flight, current tracks still in the streams
  session.setAudioEl(audioEl);
  assert.equal(audioEl.srcObject.getAudioTracks()[0], oldAudio, 'binds the current audio right away');
  await p;
  assert.equal(session.state, 'connected');
  assert.deepEqual(videoEl.srcObject.getTracks().map((t) => t.kind), ['video']);
  assert.deepEqual(audioEl.srcObject.getTracks().map((t) => t.kind), ['audio']);
  assert.notEqual(audioEl.srcObject.getAudioTracks()[0], oldAudio, 'the rebuilt STV audio swapped in');
  assert.equal(oldAudio.readyState, 'ended');
  assert.equal(audioEl.srcObjectAssignments, 1); assert.equal(audioEl.playCount, 1);
  assert.equal(videoEl.srcObjectAssignments, 1); assert.equal(videoEl.playCount, 1);
  assert.equal(session.audioEl, audioEl);
  assertInvariants(session._avatarMedia, 'R-n');
  session.disconnect();
});

test('cold reconnect in split mode keeps both bindings and the audio settings on the audio element', async () => {
  const videoEl = new FakeVideoEl({ autoCanPlay: true }), audioEl = new FakeVideoEl();
  const { session, socket } = newSession({ videoEl, cfg: { audioEl, reconnectWindowMs: 5000 } });
  scriptHappyPath(socket);
  await session.connect();
  session.setAudioOutputVolume(0.2);
  assert.equal(await session.setAudioOutput('spk-3'), true);
  assert.equal(audioEl.volume, 0.2); assert.deepEqual(audioEl.setSinkIdCalls, ['spk-3']);
  await session._coldReconnect('media stv failed');
  assert.equal(session.state, 'connected');
  assert.equal(session.videoEl, videoEl); assert.equal(session.audioEl, audioEl);
  assert.deepEqual(videoEl.srcObject.getTracks().map((t) => t.kind), ['video']);
  assert.deepEqual(audioEl.srcObject.getTracks().map((t) => t.kind), ['audio']);
  assert.equal(audioEl.volume, 0.2); assert.equal(audioEl.sinkId, 'spk-3');
  assert.equal(audioEl.volumeWrites, 1); assert.equal(audioEl.setSinkIdCalls.length, 1);
  assert.equal(videoEl.volumeWrites, 0, 'the video element never carried the audio settings');
  assertInvariants(session._avatarMedia, 'cold split');
  session.disconnect();
});

test('pause → server release → resume(): the element keeps its binding and plays the rebuilt downlink', async () => {
  const videoEl = new FakeVideoEl({ autoCanPlay: true });
  const { session, socket } = newSession({ videoEl });
  scriptHappyPath(socket);
  await session.connect();
  session.pause();
  socket.server('sessionReadyForResume', {});
  assert.equal(session._sessionReleased, true);
  scriptHappyPath(socket);   // the rebuild asks for a fresh stvNewSession
  await session.resume();
  assert.equal(session.paused, false);
  assert.equal(session.videoEl, videoEl);
  assert.ok(videoEl.srcObject, 'still bound after resume');
  assert.deepEqual(videoEl.srcObject.getTracks().map((t) => t.kind).sort(), ['audio', 'video']);
  assert.ok(videoEl.srcObject.getTracks().every((t) => t.readyState !== 'ended'));
  assertInvariants(session._avatarMedia, 'resume');
  session.disconnect();
});

test('pause → server release → resume() whose rebuild fails: session ends with resume_failed, never half-connected', async () => {
  // The released-session resume re-runs the full connect sequence on the live socket. If a
  // lane fails there (WHEP 404 here), the SDK must end the session explicitly — the app gets
  // the same error + ended pair it gets for any fatal failure — instead of leaving a session
  // that reports `connected` with no downlink and a pending approve.
  let whepPosts = 0;
  const fetch = async (url, init) => {
    if (init?.method === 'DELETE') return { ok: true, status: 200 };
    whepPosts++;
    if (whepPosts === 2 || whepPosts === 3) return { ok: false, status: 404, text: async () => 'gone', headers: { get: () => null } };
    return { ok: true, status: 201, text: async () => 'v=0\r\nanswer\r\n', headers: { get: () => 'https://srs/whep/r/' + whepPosts } };
  };
  const { session, socket } = newSession({ fetch });
  scriptHappyPath(socket);
  await session.connect();
  session.pause();
  socket.server('sessionReadyForResume', {});
  assert.equal(session._sessionReleased, true);
  const approvesBefore = socket.emitsOf('approvedPermissions').length;
  const events = [];
  session.on('error', (e) => events.push(['error', e.code]));
  session.on('ended', (p) => events.push(['ended', p.reason]));

  scriptHappyPath(socket);   // the rebuild asks for a fresh stvNewSession; its WHEP POST then 404s
  await assert.rejects(() => session.resume(), (e) => e.code === 'stv_session_gone');
  assert.equal(session.state, 'disconnected');
  assert.deepEqual(events, [['error', 'stv_session_gone'], ['ended', 'resume_failed']]);
  assert.equal(socket.emitsOf('approvedPermissions').length, approvesBefore, 'a failed rebuild never approves');
  assert.equal(session._pcStv, null);
  assert.equal(session._pcAsr, null);
});

test('STV: WHEP 404 on re-subscribe (session truly gone) → cold reconnect with a distinct "session gone" reason', async () => {
  // A 404 on the
  // re-subscribe POST means the server has discarded the STV session — vs. a
  // transient failure on some other status. Both still cold-reconnect today, but the
  // 404 case must be an explicit, greppable branch (not an accident of "everything
  // else falls through to the same catch").
  let whepPosts = 0;
  const fetch = async (url, init) => {
    if (init?.method === 'DELETE') return { ok: true, status: 200, text: async () => '', headers: { get: () => null } };
    whepPosts++;
    if (whepPosts === 1) return { ok: true, status: 201, text: async () => 'v=0\r\nanswer\r\n', headers: { get: () => 'https://srs/whep/r/1' } };
    return { ok: false, status: 404, text: async () => 'gone' };
  };
  const { session, socket } = newSession({ fetch });
  scriptHappyPath(socket, { resumingOnRecreate: false });   // a 404 re-creates the STV session on the live socket
  await session.connect();
  const ev = [];
  ['reconnecting', 'reconnected'].forEach((e) => session.on(e, (p) => ev.push([e, p])));
  stvPeer().setIce('failed');
  await delay(400);
  const reconnecting = ev.find((e) => e[0] === 'reconnecting');
  assert.ok(reconnecting, 'a 404 re-subscribe failure must still escalate to cold reconnect');
  assert.equal(reconnecting[1].reason, 'stv session gone (404)');
  session.disconnect();
});

test('_coldReconnect() while paused holds the approve and clears _sessionReleased; resume() releases the approve instantly', async () => {
  // A long pause independently triggers a stale-STV WHEP 404
  // (unrelated to the pause itself) → _coldReconnect() rebuilds the socket/transports/session
  // and the conversation keeps working — but (pre-fix) `_sessionReleased` stayed stuck, so a
  // later resume() took the "rebuild from a fresh stvNewSession" branch and hung (no fresh
  // stvNewSession was ever coming — this cold reconnect already got its own).
  // The fix: `approvedPermissions` is what makes the avatar SPEAK (confirmed —
  // the replayed greeting's speechId is `*-approved-permissions`), so the rebuild must NOT
  // approve while paused. It holds the approve; resume() releases it, which both starts the
  // fresh session and IS the resume (the rebuilt session was never approved or paused
  // server-side, so `resumeConversation` would have nothing to act on).
  let whepPosts = 0;
  const fetch = async (url, init) => {
    if (init?.method === 'DELETE') return { ok: true, status: 200, text: async () => '', headers: { get: () => null } };
    whepPosts++;
    if (whepPosts === 2 || whepPosts === 3) return { ok: false, status: 404, text: async () => 'gone' };   // the re-subscribe that's "gone", and the retry on the re-created session
    return { ok: true, status: 201, text: async () => 'v=0\r\nanswer\r\n', headers: { get: () => 'https://srs/whep/r/' + whepPosts } };
  };
  const { session, socket } = newSession({ fetch });
  scriptHappyPath(socket, { resumingOnRecreate: false });   // a 404 re-creates the STV session on the live socket
  await session.connect();

  // Enter the exact pre-condition: paused, with the server having already released the
  // session (the real trigger for a long pause — sessionReadyForResume, session.js:1567 —
  // independent of and unrelated to the STV 404 below).
  session.pause();
  socket.server('sessionReadyForResume', {});
  assert.equal(session.paused, true);
  assert.equal(session._sessionReleased, true);

  let reconnected = null;
  session.on('reconnected', (p) => { reconnected = p; });
  const approvesBefore = socket.emitsOf('approvedPermissions').length;

  // Real entry point, not the private method called directly: a WHEP 404 on STV
  // re-subscribe (the stvSessionGone branch, session.js:1856-1858) escalates to a real
  // _coldReconnect() call, exactly as it would live.
  stvPeer().setIce('failed');
  await delay(400);

  assert.ok(reconnected, 'cold reconnect must complete and reach connected again');
  assert.equal(reconnected.recovered, false);
  assert.equal(session.state, 'connected');

  // #80: the rebuild must NOT approve while paused — approve is what makes the avatar
  // speak, and the app deliberately paused. The pause survives the rebuild.
  assert.equal(socket.emitsOf('approvedPermissions').length, approvesBefore, 'a paused cold reconnect must hold the approve, not replay the greeting');
  assert.equal(session.paused, true, 'paused must survive a cold reconnect — the app never resumed');
  // #58: the released flag is still cleared — this rebuild already consumed its own fresh
  // stvNewSession, so resume() must never wait for another one.
  assert.equal(session._sessionReleased, false, '_sessionReleased must be cleared by a successful cold reconnect');

  // resume() releases the held approve and returns instantly: no resumeConversation (the
  // fresh session was never paused server-side), no stvNewSession/checkAvailability re-request
  // (the doomed-to-hang rebuild branch — nothing server-side would ever answer it).
  const stvNewSessionsBefore = socket.emitsOf('stvNewSession').length;
  const checkAvailBefore = socket.emitsOf('checkAvailability').length;
  const resumeConvBefore = socket.emitsOf('resumeConversation').length;

  const start = Date.now();
  await session.resume();
  const elapsedMs = Date.now() - start;

  assert.equal(session.paused, false);
  assert.equal(socket.emitsOf('approvedPermissions').length, approvesBefore + 1, 'resume() must release the held approve — that is what starts the rebuilt session');
  assert.equal(socket.emitsOf('stvNewSession').length, stvNewSessionsBefore, 'resume() must not re-request a session after a cold reconnect already got one');
  assert.equal(socket.emitsOf('checkAvailability').length, checkAvailBefore, 'resume() must not re-poll capacity after a cold reconnect already got a session');
  assert.equal(socket.emitsOf('resumeConversation').length, resumeConvBefore, 'resume() must not emit resumeConversation at an unapproved fresh session — the held approve is the resume');
  assert.ok(elapsedMs < 100, `resume() must resolve immediately on the approve-release path, not after a rebuild round-trip (took ${elapsedMs}ms)`);

  session.disconnect();
});

test('cold reconnect while NOT paused still approves immediately (greeting restart is correct there)', async () => {
  const { session, socket } = newSession({ cfg: { reconnectWindowMs: 5000 } });
  scriptHappyPath(socket);
  await session.connect();
  const approvesBefore = socket.emitsOf('approvedPermissions').length;
  let reconnected = null; session.on('reconnected', (p) => { reconnected = p; });
  await session._coldReconnect('media asr failed');
  assert.ok(reconnected, 'cold reconnect must complete');
  assert.equal(session.state, 'connected');
  assert.equal(socket.emitsOf('approvedPermissions').length, approvesBefore + 1, 'an unpaused cold reconnect must approve — that is what re-arms the turn loop');
  assert.equal(session.paused, false);
  session.disconnect();
});

test('acknowledgeDisclosure() cannot release a pause-held approve (separate holds, no crosstalk)', async () => {
  // The disclosure gate (requireDisclosureAck) and the paused-cold-reconnect hold both defer
  // `approvedPermissions`, but through separate fields: an app calling the documented
  // "no-op otherwise" acknowledgeDisclosure() mid-pause must not audibly break the pause.
  const { session, socket } = newSession({ cfg: { reconnectWindowMs: 5000 } });
  scriptHappyPath(socket);
  await session.connect();
  session.pause();
  const approvesBefore = socket.emitsOf('approvedPermissions').length;
  await session._coldReconnect('media asr failed');
  assert.equal(session.paused, true);
  session.acknowledgeDisclosure();   // documented no-op when no disclosure ack is pending
  assert.equal(socket.emitsOf('approvedPermissions').length, approvesBefore, 'acknowledgeDisclosure() must not release the pause-held approve');
  await session.resume();
  assert.equal(socket.emitsOf('approvedPermissions').length, approvesBefore + 1, 'only resume() releases it');
  session.disconnect();
});

// ─────────────────────────── the disclosure gate across recovery ───────────────────────────
// `approvedPermissions` is what starts the avatar speaking, so with requireDisclosureAck:true
// it may only go out after acknowledgeDisclosure(). Every path that approves honours that,
// not just connect(): a rebuild must never speak on behalf of a user who has not consented yet.

test('a cold reconnect before the disclosure ack keeps the approval parked until acknowledgeDisclosure()', async () => {
  const { session, socket } = newSession({ cfg: { requireDisclosureAck: true, reconnectWindowMs: 5000 } });
  scriptHappyPath(socket);
  await session.connect();
  assert.equal(session.state, 'connected');
  assert.equal(socket.emitsOf('approvedPermissions').length, 0, 'connect() waits for the ack');
  await session._coldReconnect('media asr failed');
  assert.equal(session.state, 'connected');
  assert.equal(socket.emitsOf('approvedPermissions').length, 0, 'the rebuilt session inherits the gate');
  session.acknowledgeDisclosure();
  assert.equal(socket.emitsOf('approvedPermissions').length, 1, 'the ack releases the rebuild\'s approval');
  session.disconnect();
});

test('resume() after a server release keeps the approval parked while the disclosure ack is outstanding', async () => {
  const { session, socket } = newSession({ cfg: { requireDisclosureAck: true } });
  scriptHappyPath(socket);
  await session.connect();
  session.pause();
  socket.server('sessionReadyForResume', {});
  scriptHappyPath(socket);   // the rebuild asks for a fresh stvNewSession
  await session.resume();
  assert.equal(session.state, 'connected');
  assert.equal(session.paused, false);
  assert.equal(socket.emitsOf('approvedPermissions').length, 0, 'a rebuilt session is still gated on the ack');
  session.acknowledgeDisclosure();
  assert.equal(socket.emitsOf('approvedPermissions').length, 1);
  session.disconnect();
});

test('the disclosure ack is asked once per session: a later cold reconnect approves straight away', async () => {
  const { session, socket } = newSession({ cfg: { requireDisclosureAck: true, reconnectWindowMs: 5000 } });
  scriptHappyPath(socket);
  await session.connect();
  session.acknowledgeDisclosure();
  assert.equal(socket.emitsOf('approvedPermissions').length, 1);
  await session._coldReconnect('media asr failed');
  assert.equal(socket.emitsOf('approvedPermissions').length, 2, 'the gate does not re-arm behind the user\'s back');
  session.disconnect();
});

test('ICE watchdog: a pc stuck in "new"/"checking" past 10s escalates to media recovery (never reaches "failed")', async () => {
  // A pc that never starts gathering (or whose every candidate fails to connect) can sit in
  // 'new'/'checking' forever — oniceconnectionstatechange never fires again from that state, so
  // _onIceStateChange alone can never see it. _armIceNewWatchdog is the proactive backstop
  // this proves it actually fires at 10s
  // without waiting 10 real seconds, by capturing the watchdog's own setTimeout callback.
  const { session, socket } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  let recovering = null; session.on('mediaRecovering', (p) => { recovering = p; });

  const stuckPc = new FakeRTCPeerConnection();   // starts 'new' and is never transitioned
  const origSetTimeout = globalThis.setTimeout;
  let watchdogFn = null, watchdogMs = null;
  globalThis.setTimeout = (fn, ms) => {
    if (ms === 10000 && !watchdogFn) { watchdogFn = fn; watchdogMs = ms; return { unref() {} }; }
    return origSetTimeout(fn, ms);
  };
  try { session._armIceNewWatchdog('asr', stuckPc); } finally { globalThis.setTimeout = origSetTimeout; }
  assert.equal(watchdogMs, 10000, 'watchdog fires at the documented 10s window');
  assert.ok(watchdogFn, 'the watchdog must arm a real timer');

  watchdogFn();   // simulate the 10s elapsing with the pc still stuck in 'new'
  await delay(50);
  assert.ok(recovering, 'a pc stuck in new/checking past the watchdog window must trigger media recovery');
  assert.equal(recovering.channel, 'asr');
  session.disconnect();
});

test('ICE watchdog: zero candidates gathered by the time gathering completes escalates fast (past the 3s floor, before the 10s timer)', async () => {
  // A dead network path (e.g. TURN unreachable)
  // never produces a single candidate, so `iceGatheringState` reaches 'complete' with
  // candCount===0 — there's no reason to wait out the full 10s watchdog for that case.
  const { session, socket } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  let recovering = null; session.on('mediaRecovering', (p) => { recovering = p; });

  const deadPc = new FakeRTCPeerConnection();   // never gets a real candidate
  session._armIceNewWatchdog('asr', deadPc);
  deadPc.setGathering('complete');              // too early — must NOT fire before the 3s floor
  assert.equal(recovering, null, 'must not fire before the 3s false-positive floor');

  deadPc.iceConnectionState = 'checking';
  session._now = () => Date.now() + 3001;       // simulate the floor having elapsed
  deadPc.setGathering('complete');
  await delay(20);
  assert.ok(recovering, 'zero candidates at gathering-complete past the floor must trigger media recovery');
  assert.equal(recovering.channel, 'asr');
  session.disconnect();
});

test('ICE watchdog: does NOT fail fast if at least one candidate was gathered first', async () => {
  const { session, socket } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  let recovering = null; session.on('mediaRecovering', (p) => { recovering = p; });

  const pc = new FakeRTCPeerConnection();
  session._armIceNewWatchdog('asr', pc);
  pc.onicecandidate?.({ candidate: { candidate: 'candidate:1 1 udp 2 1.2.3.4 3478 typ relay' } });
  session._now = () => Date.now() + 3001;
  pc.setGathering('complete');
  await delay(20);
  assert.equal(recovering, null, 'a real candidate before gathering-complete must not trigger the zero-candidates fail-fast');
  session.disconnect();
});

test('media: transient "disconnected" that self-heals → NO recovery churn', async () => {
  const { session, socket } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  let recovering = 0; session.on('mediaRecovering', () => recovering++);
  const asr = asrPeer();
  asr.setIce('disconnected');     // transient
  await delay(200);
  asr.setIce('connected');        // self-healed well within the 1500ms grace
  await delay(1600);
  assert.equal(recovering, 0, 'a self-healing disconnect must not trigger recovery');
  assert.equal(session.state, 'connected');
  session.disconnect();
});

test('media: ASR recovery FAILS (no answer) → escalates to cold reconnect', async () => {
  const { session, socket } = newSession({ cfg: { reconnectWindowMs: 5000 } });
  scriptHappyPath(socket);
  await session.connect();
  // Make the ASR restart hang: stop auto-answering asr-webrtc-offer after connect.
  socket.onEmit((ev) => {
    if (ev === 'join') setTimeout(() => { socket.server('clientConfiguration', { clientConfiguration: { languageCode: 'en' } }); socket.server('joinComplete', {}); }, 0);
    else if (ev === 'checkAvailability') setTimeout(() => socket.server('availabilityResult', { available: true }), 0);
    else if (ev === 'stvNewSession') setTimeout(() => { socket.server('stvNewSession', { session_id: 's2', webrtc_url: 'https://srs.example/rtc/v1/whep/?app=app&stream=s2' }); setTimeout(() => { socket.server('showAgent', {}); setTimeout(() => socket.server('askPermissions', {}), 0); }, 0); }, 0);
    else if (ev === 'asr-webrtc-init') setTimeout(() => socket.server('asr-webrtc-ready', {}), 0);
    else if (ev === 'asr-webrtc-offer') { /* the restart offer gets NO answer → ICE-restart path rejects → cold reconnect */ }
  });
  const ev = [];
  ['reconnecting', 'reconnected', 'ended'].forEach((e) => session.on(e, (p) => ev.push([e, p])));
  const joins = socket.emitsOf('join').length;
  asrPeer().setIce('failed');
  await delay(31000);   // ASR await times out (30s) → cold reconnect re-joins
  assert.ok(socket.emitsOf('join').length > joins || ev.some((e) => e[0] === 'reconnecting'), 'escalated past the failed in-place restart');
  session.disconnect();
});

// ─────────────────────────── brain-liveness (R5) ───────────────────────────

test('brain watchdog: stalls after a turn with no brain activity → brainStalled', async () => {
  const { session, socket } = newSession({ cfg: { brainStallMs: 200 } });
  scriptHappyPath(socket);
  await session.connect();
  let stalled = null; session.on('brainStalled', (p) => { stalled = p; });
  socket.server('agentTurnToTalk', { userTranscription: 'hello?' });   // user's turn done → brain should respond
  await delay(350);
  assert.ok(stalled, 'a silent brain after a turn must surface brainStalled');
  assert.equal(stalled.afterMs, 200);
  session.disconnect();
});

test('brain watchdog: spoken output CLEARS the stall (no false alarm)', async () => {
  // agent_start_speech alone only RE-ARMS the watchdog (it's the "preparing to answer…"
  // think-phase marker, not proof the viewer sees anything) — it must not grant a lifetime
  // pass for the rest of the turn (that was the exact gap the live 438x spiral exploited).
  // Genuine spoken output is what actually clears it.
  const { session, socket } = newSession({ cfg: { brainStallMs: 300 } });
  scriptHappyPath(socket);
  await session.connect();
  let stalled = false; session.on('brainStalled', () => { stalled = true; });
  socket.server('agentTurnToTalk', { userTranscription: 'hello?' });
  await delay(100);
  socket.server('agent_start_speech', { speechId: 'A-x', isNewTurn: true });   // brain responded in time
  await delay(100);
  socket.server('agent_raw_text', { delta: JSON.stringify({ type: 'avatar', content: 'Hi there!' }) });   // real output
  await delay(350);
  assert.equal(stalled, false, 'spoken output must cancel the watchdog');
  session.disconnect();
});

test('brain watchdog: agent_start_speech alone does NOT grant a lifetime pass for the turn', async () => {
  // If the brain acks the turn (agent_start_speech) but then never produces anything
  // perceivable, the watchdog must still fire — it re-arms on the ack, it doesn't clear.
  const { session, socket } = newSession({ cfg: { brainStallMs: 200 } });
  scriptHappyPath(socket);
  await session.connect();
  let stalled = null; session.on('brainStalled', (p) => { stalled = p; });
  socket.server('agentTurnToTalk', { userTranscription: 'hello?' });
  await delay(50);
  socket.server('agent_start_speech', { speechId: 'A-y', isNewTurn: true });
  await delay(300);   // past the re-armed 200ms window with nothing perceivable following
  assert.ok(stalled, 'an ack with no follow-up output must still surface brainStalled');
  session.disconnect();
});

test('brain watchdog: a tool-call retry spiral does NOT suppress brainStalled', async () => {
  // A tool-eager brain can re-emit the SAME tool call dozens of times in one turn with no
  // spoken output (docs/CLIENT-COMMANDS.md "Tool spirals starve the voice": one widget call
  // retried hundreds of times over several minutes, zero narration). `type:"tool"` segments are
  // silent to the viewer by themselves (OBEY_RULES.md), so NONE of them — not even the
  // first — may clear the watchdog; only spoken/avatar/GenUI output may. If a tool segment
  // (first call or retry) cleared it, the viewer would get NO brainStalled warning for the
  // entire spiral — see the bug this guards.
  const { session, socket } = newSession({ cfg: { brainStallMs: 200 } });
  scriptHappyPath(socket);
  await session.connect();
  let stalled = null; session.on('brainStalled', (p) => { stalled = p; });
  socket.server('agentTurnToTalk', { userTranscription: 'show me the revenue widget' });
  const retryDelta = JSON.stringify({ type: 'tool', content: 'show_widget {"kind":"summary","data":"{}"}' });
  // Fire the identical tool segment repeatedly, faster than brainStallMs, simulating the spiral.
  for (let i = 0; i < 5; i++) {
    socket.server('agent_raw_text', { delta: retryDelta });
    await delay(50);
  }
  await delay(250);   // past brainStallMs with no NEW progress since the first duplicate landed
  assert.ok(stalled, 'a retry spiral of the same tool call must still surface brainStalled, not mask it');
  session.disconnect();
});

test('brain watchdog: REPEATS (does not go stale) across a spiral spanning multiple windows', async () => {
  // A single-fire watchdog warns once at e.g. 12s in, then falls silent for the rest of a
  // multi-minute spiral (the live 438x/9min incident had exactly one toast, at the 12s mark,
  // then total silence through the crash). The watchdog must keep firing every brainStallMs
  // as long as nothing perceivable follows, with an incrementing `count` so the app can
  // escalate its own messaging.
  const { session, socket } = newSession({ cfg: { brainStallMs: 100 } });
  scriptHappyPath(socket);
  await session.connect();
  const fires = []; session.on('brainStalled', (p) => fires.push(p));
  socket.server('agentTurnToTalk', { userTranscription: 'show me the revenue widget' });
  await delay(450);   // spans ~4 windows of 100ms with zero perceivable output
  assert.ok(fires.length >= 3, `watchdog must repeat, not single-fire (got ${fires.length})`);
  assert.deepEqual(fires.map((f) => f.count), fires.map((_, i) => i + 1), 'count must increment each repeat');
  session.disconnect();
});

test('tool spiral circuit breaker: trips after N identical retries and signals, without interrupting the turn', async () => {
  // The live incident: show_widget retried 438x over 9 minutes with zero narration, eventually
  // destabilizing the STV media channel into a session-ending JoinRoomTimeout. The breaker must
  // trip well before that — after `toolSpiralLimit` raw tool segments in one turn — and emit
  // `toolSpiralDetected`. It must NOT call interrupt() (tapToTalkStart/tapToTalkEnd): a second
  // live incident showed that a mid-turn tapToTalkStart forces an early, truncated
  // stvFinishedTalking (WIRE-PROTOCOL.md's documented barge-in semantics), silently cutting the
  // turn's own narration with no way to reopen it once the brain streamed a real answer.
  const { session, socket } = newSession({ cfg: { toolSpiralLimit: 4 } });
  scriptHappyPath(socket);
  await session.connect();
  let detected = null; session.on('toolSpiralDetected', (p) => { detected = p; });
  socket.server('agentTurnToTalk', { userTranscription: 'show me the revenue widget' });
  const retryDelta = JSON.stringify({ type: 'tool', content: 'show_widget {"kind":"summary","data":"{}"}' });
  for (let i = 0; i < 4; i++) socket.server('agent_raw_text', { delta: retryDelta });
  assert.ok(detected, 'the breaker must trip once the spiral limit is reached');
  assert.equal(detected.count, 4);
  assert.equal(detected.limit, 4);
  assert.ok(!socket.didEmit('tapToTalkStart'), 'the soft breaker must not barge in and truncate the turn\'s own narration');
  session.disconnect();
});

test('tool spiral circuit breaker: fires toolSpiralDetected AT MOST ONCE per turn', async () => {
  const { session, socket } = newSession({ cfg: { toolSpiralLimit: 3 } });
  scriptHappyPath(socket);
  await session.connect();
  let fireCount = 0; session.on('toolSpiralDetected', () => { fireCount++; });
  socket.server('agentTurnToTalk', { userTranscription: 'show me the revenue widget' });
  const retryDelta = JSON.stringify({ type: 'tool', content: 'show_widget {"kind":"summary","data":"{}"}' });
  for (let i = 0; i < 10; i++) socket.server('agent_raw_text', { delta: retryDelta });
  assert.equal(fireCount, 1, 'toolSpiralDetected must not re-fire on every subsequent retry past the limit');
  session.disconnect();
});

test('tool spiral circuit breaker: does NOT trip on normal, distinct tool calls under the limit', async () => {
  const { session, socket } = newSession({ cfg: { toolSpiralLimit: 4 } });
  scriptHappyPath(socket);
  await session.connect();
  let detected = false; session.on('toolSpiralDetected', () => { detected = true; });
  socket.server('agentTurnToTalk', { userTranscription: 'walk me through slide 3' });
  socket.server('agent_raw_text', { delta: JSON.stringify({ type: 'tool', content: 'navigate_to_slide {"slide_num":3}' }) });
  socket.server('agent_raw_text', { delta: JSON.stringify({ type: 'avatar', content: 'Here is slide 3.' }) });
  assert.equal(detected, false, 'two ordinary tool segments must not trip a breaker sized for a real spiral');
  session.disconnect();
});

test('tool spiral circuit breaker: resets its count each turn (agent_start_speech)', async () => {
  const { session, socket } = newSession({ cfg: { toolSpiralLimit: 3 } });
  scriptHappyPath(socket);
  await session.connect();
  let fireCount = 0; session.on('toolSpiralDetected', () => { fireCount++; });
  const retryDelta = JSON.stringify({ type: 'tool', content: 'show_widget {"kind":"summary","data":"{}"}' });
  socket.server('agentTurnToTalk', { userTranscription: 'turn one' });
  socket.server('agent_raw_text', { delta: retryDelta });
  socket.server('agent_raw_text', { delta: retryDelta });
  socket.server('agent_start_speech', { speechId: 'A-next', isNewTurn: true });   // next turn begins
  socket.server('agent_raw_text', { delta: retryDelta });
  assert.equal(fireCount, 0, 'a fresh turn must not inherit the previous turn\'s tool-segment count');
  session.disconnect();
});

test('tool spiral HARD recovery: survives a turn-boundary reset and forces a cold reconnect', async () => {
  // Live incident: a server-pushed idle "wake-up" turn fired agent_start_speech MID-spiral,
  // resetting the per-turn counter and letting the soft breaker re-signal — while the
  // underlying show_widget spiral, tracked here, kept running uninterrupted underneath those
  // resets until the socket itself died. The hard counter must NOT reset on agent_start_speech,
  // so a spiral spanning multiple turns still crosses the hard ceiling and gets a real recovery.
  const { session, socket } = newSession({ cfg: { toolSpiralLimit: 3, hardToolSpiralLimit: 6 } });
  scriptHappyPath(socket);
  await session.connect();
  const joins = socket.emitsOf('join').length;
  let recovering = null; session.on('toolSpiralRecovering', (p) => { recovering = p; });
  let reconnected = null; session.on('reconnected', (p) => { reconnected = p; });
  const retryDelta = JSON.stringify({ type: 'tool', content: 'show_widget {"kind":"summary","data":"{}"}' });
  socket.server('agentTurnToTalk', { userTranscription: 'show me the revenue widget' });
  for (let i = 0; i < 3; i++) socket.server('agent_raw_text', { delta: retryDelta });   // trips the soft breaker (count 3)
  assert.equal(recovering, null, 'must not hard-recover before the hard ceiling');
  socket.server('agent_start_speech', { speechId: 'wake-up-nudge', isNewTurn: true });   // idle nudge mid-spiral
  for (let i = 0; i < 3; i++) socket.server('agent_raw_text', { delta: retryDelta });   // session count now 6
  await delay(400);   // let the async cold reconnect run through scriptHappyPath's autoresponder
  assert.ok(recovering, 'the hard counter must survive the turn-boundary reset and trip');
  assert.equal(recovering.count, 6);
  assert.equal(recovering.limit, 6);
  assert.ok(socket.emitsOf('join').length > joins, 'hard recovery must force a real cold reconnect (re-join)');
  assert.equal(reconnected?.recovered, false, 'the recovery is a cold rebuild, not a same-instance resume');
  session.disconnect();
});

test('tool spiral HARD recovery: genuine perceivable output clears the session-scoped counter', async () => {
  // A healthy session that legitimately calls many distinct tools across many turns —
  // each followed by real narration — must never falsely trip the hard path.
  const { session, socket } = newSession({ cfg: { toolSpiralLimit: 3, hardToolSpiralLimit: 6 } });
  scriptHappyPath(socket);
  await session.connect();
  let recovering = false; session.on('toolSpiralRecovering', () => { recovering = true; });
  for (let turn = 0; turn < 5; turn++) {
    socket.server('agent_start_speech', { speechId: `turn-${turn}`, isNewTurn: true });
    socket.server('agent_raw_text', { delta: JSON.stringify({ type: 'tool', content: `navigate_to_slide {"slide_num":${turn}}` }) });
    socket.server('agent_raw_text', { delta: JSON.stringify({ type: 'avatar', content: 'Here you go.' }) });   // perceivable output clears the counter
  }
  assert.equal(recovering, false, 'distinct tool calls followed by real narration must never trip the hard breaker');
  session.disconnect();
});

test('tool spiral HARD recovery: opens a genuinely NEW socket rather than re-joining the still-live one', async () => {
  // Live bug found while battle-testing the hard-recovery fix above: the control socket
  // never actually drops before a proactive cold reconnect (unlike every other
  // _coldReconnect() call site, which only ever runs AFTER a real transport disconnect).
  // The server's `join` handler is idempotent-guarded per-connection (WIRE-PROTOCOL.md),
  // so re-`join`-ing the SAME still-connected socket is a silent no-op server-side —
  // reproduced live 3x as a JoinRoomTimeout. A real socket.io Manager hands back a
  // brand-new client per call here, so the fix must actually request a
  // new one from the factory, not reuse `this._socket`. newSession()'s default factory
  // returns one singleton — build our own multi-instance factory to catch a regression.
  let factoryCalls = 0;
  let liveSocket = null;
  const multiFactory = () => { const s = new FakeSocket(); liveSocket = s; scriptHappyPath(s, { openingLine: true }); factoryCalls++; return s; };
  const { session } = newSession({ cfg: { toolSpiralLimit: 3, hardToolSpiralLimit: 6, socketFactory: multiFactory } });
  await session.connect();
  const firstSocket = liveSocket;
  assert.equal(factoryCalls, 1, 'connect() must call the factory exactly once');

  let recovering = null; session.on('toolSpiralRecovering', (p) => { recovering = p; });
  const retryDelta = JSON.stringify({ type: 'tool', content: 'show_widget {"kind":"summary","data":"{}"}' });
  firstSocket.server('agentTurnToTalk', { userTranscription: 'show me the revenue widget' });
  for (let i = 0; i < 6; i++) firstSocket.server('agent_raw_text', { delta: retryDelta });
  await delay(400);

  assert.ok(recovering, 'hard recovery must have fired');
  assert.equal(factoryCalls, 2, 'cold reconnect must request a SECOND, brand-new socket from the factory — not reuse the still-live first one');
  assert.notEqual(liveSocket, firstSocket, 'the session must be running on a genuinely different socket after hard recovery');
  assert.equal(session.state, 'connected');
  session.disconnect();
});

test('tool spiral HARD recovery: re-arms after a successful cold reconnect, so a SECOND spiral in the same session also recovers', async () => {
  // Live bug found in production: `_hardSpiralRecovering` was set true the first time the
  // hard ceiling tripped and only ever cleared by a spoken/genui segment — but a spiral by
  // definition never produces one, so nothing reset it once `_coldReconnect()` finished. A
  // second spiral later in the SAME session (a real, easily-triggered scenario, not a corner
  // case) found `_checkHardToolSpiral()` early-returning forever and hung indefinitely,
  // reproducing the original bug's exact symptom just delayed to the 2nd occurrence.
  // `_coldReconnect()`'s success path must re-arm the breaker (`_hardSpiralRecovering = false`,
  // `_sessionToolSegCount = 0`) so a later spiral is caught exactly like the first one was.
  let factoryCalls = 0;
  let liveSocket = null;
  const multiFactory = () => { const s = new FakeSocket(); liveSocket = s; scriptHappyPath(s, { openingLine: true }); factoryCalls++; return s; };
  const { session } = newSession({ cfg: { toolSpiralLimit: 3, hardToolSpiralLimit: 6, socketFactory: multiFactory } });
  await session.connect();
  const firstSocket = liveSocket;

  const recoveries = []; session.on('toolSpiralRecovering', (p) => { recoveries.push(p); });
  const retryDelta = JSON.stringify({ type: 'tool', content: 'show_widget {"kind":"summary","data":"{}"}' });

  // First spiral → first hard recovery (already covered above; re-confirmed here as setup).
  firstSocket.server('agentTurnToTalk', { userTranscription: 'show me the revenue widget' });
  for (let i = 0; i < 6; i++) firstSocket.server('agent_raw_text', { delta: retryDelta });
  await delay(400);
  assert.equal(recoveries.length, 1, 'first spiral must trip the hard breaker');
  assert.equal(factoryCalls, 2, 'first recovery opens the second socket');
  const secondSocket = liveSocket;
  assert.notEqual(secondSocket, firstSocket);
  assert.equal(session.state, 'connected', 'session must be usable again after the first recovery');

  // Second spiral, later in the same session, on the rebuilt socket.
  secondSocket.server('agentTurnToTalk', { userTranscription: 'can you just confirm the guidance range' });
  for (let i = 0; i < 6; i++) secondSocket.server('agent_raw_text', { delta: retryDelta });
  await delay(400);

  assert.equal(recoveries.length, 2, 'a second spiral in the same session must ALSO trip the hard breaker — the latch must not be one-shot for the session lifetime');
  assert.equal(factoryCalls, 3, 'the second recovery must open a THIRD genuinely new socket');
  assert.equal(session.state, 'connected', 'session must recover cleanly a second time, not hang');
  session.disconnect();
});

// ─────────────────────────── spiral-recovery turn resend ───────────────────────────

test('tool spiral HARD recovery: auto-resends the stuck ASR turn (default recoverFromSpiral:true)', async () => {
  // The cold reconnect alone restores connectivity + replays threadId (brain memory) but
  // otherwise abandons the turn that triggered the spiral — the user's original question was
  // simply dropped, reproducing the "hang" symptom the whole breaker exists to fix. Mirrors the
  // proven headless fix (`Conversations#send({recoverFromSpiral:true})`, conversations.js).
  let liveSocket = null;
  const multiFactory = () => { const s = new FakeSocket(); liveSocket = s; scriptHappyPath(s, { openingLine: true }); return s; };
  const { session } = newSession({ cfg: { toolSpiralLimit: 3, hardToolSpiralLimit: 6, socketFactory: multiFactory } });
  await session.connect();
  const firstSocket = liveSocket;

  let recovered = null; session.on('spiralRecovered', (p) => { recovered = p; });
  firstSocket.server('agentTurnToTalk', { userTranscription: 'walk me through the two-metric guidance range' });
  const retryDelta = JSON.stringify({ type: 'tool', content: 'show_widget {"kind":"summary","data":"{}"}' });
  for (let i = 0; i < 6; i++) firstSocket.server('agent_raw_text', { delta: retryDelta });
  await delay(400);

  const secondSocket = liveSocket;
  assert.notEqual(secondSocket, firstSocket, 'hard recovery must have rebuilt the socket');
  assert.equal(session.state, 'connected');
  assert.ok(recovered, 'spiralRecovered must fire once the resend is sent');
  assert.equal(recovered.text, 'walk me through the two-metric guidance range', 'the ORIGINAL text is reported, not the wrapped one');
  assert.deepEqual(textsEntered(secondSocket), [`${SPIRAL_RECOVERY_PREFIX}walk me through the two-metric guidance range`], 'exactly one resend must be emitted on the rebuilt socket');
  session.disconnect();
});

test('tool spiral HARD recovery: a resend that is ready only after the rebuilt opening ended is sent at once, not held', async () => {
  // Same recovery, but a slow onBeforeSend hook (a real guardrail call) makes the wrapped
  // resend ready only after the rebuilt socket's opening turn has already finished. There is
  // nothing to hold behind, so the resend goes out immediately — exactly once.
  let liveSocket = null;
  const multiFactory = () => { const s = new FakeSocket(); liveSocket = s; scriptHappyPath(s, { openingLine: true }); return s; };
  const hookKinds = [];
  const onBeforeSend = async (text, ctx) => { hookKinds.push(ctx.kind); if (ctx.kind === 'spiralRecovery') await delay(60); return text; };
  const { session } = newSession({ cfg: { toolSpiralLimit: 3, hardToolSpiralLimit: 6, socketFactory: multiFactory, onBeforeSend } });
  await session.connect();
  const firstSocket = liveSocket;

  let recovered = null; session.on('spiralRecovered', (p) => { recovered = p; });
  firstSocket.server('agentTurnToTalk', { userTranscription: 'walk me through the two-metric guidance range' });
  const retryDelta = JSON.stringify({ type: 'tool', content: 'show_widget {"kind":"summary","data":"{}"}' });
  for (let i = 0; i < 6; i++) firstSocket.server('agent_raw_text', { delta: retryDelta });
  await delay(400);

  const secondSocket = liveSocket;
  assert.notEqual(secondSocket, firstSocket);
  assert.deepEqual(hookKinds, ['spiralRecovery'], 'the hook saw exactly the one resend');
  assert.equal(session.speaking, false, 'the rebuilt opening had finished before the resend was ready');
  assert.equal(session._heldTurns.length, 0, 'nothing left in the hold queue');
  assert.ok(recovered, 'spiralRecovered must fire once the resend is sent');
  assert.deepEqual(textsEntered(secondSocket), [`${SPIRAL_RECOVERY_PREFIX}walk me through the two-metric guidance range`], 'exactly one resend, sent directly');
  session.disconnect();
});

test('tool spiral HARD recovery: auto-resends the stuck speak() turn too, not just ASR', async () => {
  let liveSocket = null;
  const multiFactory = () => { const s = new FakeSocket(); liveSocket = s; scriptHappyPath(s, { openingLine: true }); return s; };
  const { session } = newSession({ cfg: { toolSpiralLimit: 3, hardToolSpiralLimit: 6, socketFactory: multiFactory } });
  await session.connect();
  const firstSocket = liveSocket;

  await session.speak('what should I expect for Q3 guidance');
  const retryDelta = JSON.stringify({ type: 'tool', content: 'show_widget {"kind":"summary","data":"{}"}' });
  for (let i = 0; i < 6; i++) firstSocket.server('agent_raw_text', { delta: retryDelta });
  await delay(400);

  const secondSocket = liveSocket;
  assert.notEqual(secondSocket, firstSocket);
  assert.deepEqual(textsEntered(secondSocket), [`${SPIRAL_RECOVERY_PREFIX}what should I expect for Q3 guidance`]);
  session.disconnect();
});

test('tool spiral HARD recovery: the repeat guard counts the resend as app text, and a voice command still starts the count over', async () => {
  // The app sends a command twice. The second reply is a tool spiral, so the SDK rebuilds the session and
  // resends the turn. The user speaks the command before the resend goes out. The resend's reply is the
  // app's second run since the user spoke, so the app's next two sends are stopped.
  let liveSocket = null;
  const multiFactory = () => { const s = new FakeSocket(); liveSocket = s; scriptHappyPath(s, { openingLine: true }); return s; };
  const onBeforeSend = async (text, ctx) => { if (ctx.kind === 'spiralRecovery') await delay(300); return text; };
  const { session } = newSession({ cfg: { toolSpiralLimit: 3, hardToolSpiralLimit: 6, toolRepeatLimit: 2, socketFactory: multiFactory, onBeforeSend } });
  await session.connect();
  const firstSocket = liveSocket;
  const ran = []; const stopped = [];
  session.onToolCall('next_slide', () => { ran.push(1); });
  session.on('toolCallStopped', (p) => stopped.push(p.count));
  const reply = async (socket, speechId, toolSegments = 1) => {
    socket.server('agent_start_speech', { speechId, isNewTurn: true });
    for (let i = 0; i < toolSegments; i++) socket.server('agent_raw_text', { speechId, delta: JSON.stringify({ type: 'tool', content: 'next_slide {}' }) });
    if (toolSegments > 1) return;   // a spiral: no words, no end
    socket.server('agent_raw_text', { speechId, delta: JSON.stringify({ type: 'avatar', content: 'Sure.' }) });
    socket.server('agent_end_turn', { speechId }); socket.server('stvFinishedGenerating', { speechId });
    socket.server('stvStartedTalking', {}); socket.server('stvFinishedTalking', { agentContent: 'Sure.' });
    await delay(5);
  };

  await session.speak('Next slide.'); await reply(firstSocket, 'a1-transcript-Next slide.');
  await session.speak('Next slide.'); await reply(firstSocket, 'a2-transcript-Next slide.', 6);
  await delay(200);
  const secondSocket = liveSocket;
  assert.notEqual(secondSocket, firstSocket, 'hard recovery must have rebuilt the socket');
  assert.deepEqual([ran.length, stopped, textsEntered(secondSocket)], [2, [], []], 'two runs, and the resend is still in the hook');

  await reply(secondSocket, 'v1-transcript-Next slide.');   // the user speaks the command
  await delay(300);
  assert.deepEqual(textsEntered(secondSocket), [`${SPIRAL_RECOVERY_PREFIX}Next slide.`]);
  await reply(secondSocket, `r1-transcript-${SPIRAL_RECOVERY_PREFIX}Next slide.`);
  assert.deepEqual([ran.length, stopped], [4, []], 'the voice command and the resend both ran');

  await session.speak('Next slide.'); await reply(secondSocket, 'a3-transcript-Next slide.');
  await session.speak('Next slide.'); await reply(secondSocket, 'a4-transcript-Next slide.');
  assert.deepEqual([ran.length, stopped], [4, [3, 4]]);

  await reply(secondSocket, 'v2-transcript-Next slide.');   // the user speaks again: it runs
  assert.deepEqual([ran.length, stopped], [5, [3, 4]]);
  session.disconnect();
});

test('tool spiral HARD recovery: recoverFromSpiral:false suppresses the resend but still reports lastTurnText', async () => {
  let liveSocket = null;
  const multiFactory = () => { const s = new FakeSocket(); liveSocket = s; scriptHappyPath(s, { openingLine: true }); return s; };
  const { session } = newSession({ cfg: { toolSpiralLimit: 3, hardToolSpiralLimit: 6, socketFactory: multiFactory, recoverFromSpiral: false } });
  await session.connect();
  const firstSocket = liveSocket;

  let recovering = null; session.on('toolSpiralRecovering', (p) => { recovering = p; });
  let recovered = false; session.on('spiralRecovered', () => { recovered = true; });
  firstSocket.server('agentTurnToTalk', { userTranscription: 'show me the revenue widget' });
  const retryDelta = JSON.stringify({ type: 'tool', content: 'show_widget {"kind":"summary","data":"{}"}' });
  for (let i = 0; i < 6; i++) firstSocket.server('agent_raw_text', { delta: retryDelta });
  await delay(400);

  assert.equal(recovering?.lastTurnText, 'show me the revenue widget', 'the tracked text is still surfaced for the app to handle itself');
  assert.equal(recovered, false, 'no auto-resend when recoverFromSpiral:false');
  const entered = liveSocket.emitsOf('onTextEntered');
  assert.equal(entered.length, 0, 'no onTextEntered on the rebuilt socket without opt-in');
  session.disconnect();
});

test('tool spiral HARD recovery: a second spiral in the same session resends its OWN stuck turn, not the first one', async () => {
  let liveSocket = null;
  const multiFactory = () => { const s = new FakeSocket(); liveSocket = s; scriptHappyPath(s, { openingLine: true }); return s; };
  const { session } = newSession({ cfg: { toolSpiralLimit: 3, hardToolSpiralLimit: 6, socketFactory: multiFactory } });
  await session.connect();
  const firstSocket = liveSocket;
  const recoveries = []; session.on('spiralRecovered', (p) => { recoveries.push(p); });
  const retryDelta = JSON.stringify({ type: 'tool', content: 'show_widget {"kind":"summary","data":"{}"}' });

  firstSocket.server('agentTurnToTalk', { userTranscription: 'first stuck question' });
  for (let i = 0; i < 6; i++) firstSocket.server('agent_raw_text', { delta: retryDelta });
  await delay(400);
  const secondSocket = liveSocket;
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0].text, 'first stuck question');

  secondSocket.server('agentTurnToTalk', { userTranscription: 'second stuck question' });
  for (let i = 0; i < 6; i++) secondSocket.server('agent_raw_text', { delta: retryDelta });
  await delay(400);
  const thirdSocket = liveSocket;
  assert.equal(recoveries.length, 2);
  assert.equal(recoveries[1].text, 'second stuck question');
  assert.deepEqual(textsEntered(thirdSocket), [`${SPIRAL_RECOVERY_PREFIX}second stuck question`], 'the third socket only ever gets the SECOND spiral\'s resend');
  session.disconnect();
});

test('media-recovery cold reconnect (not a tool spiral) never resends anything', async () => {
  // `_coldReconnect()` is also called for exhausted media recovery — resending there would
  // inject an unrelated, unsolicited message since that path never abandoned a user turn.
  const { session, socket } = newSession({ cfg: { toolSpiralLimit: 3, hardToolSpiralLimit: 6 } });
  scriptHappyPath(socket);
  await session.connect();
  socket.server('agentTurnToTalk', { userTranscription: 'a completely unrelated question' });
  let recovered = false; session.on('spiralRecovered', () => { recovered = true; });
  await session._coldReconnect('media asr failed');
  await delay(100);
  assert.equal(recovered, false, 'a non-spiral cold reconnect must not trigger a resend');
  session.disconnect();
});

// ─────────────────────────── client-side VAD (localSpeakingChanged) ──────────

function newVadSession(overrides = {}) {
  return newSession({
    ...overrides,
    cfg: {
      getAudioContext: () => new FakeAudioContext(),
      mediaStreamConstructor: FakeMediaStreamCtor,
      ...overrides.cfg,
    },
  });
}

test('client VAD: stays inactive with no localSpeakingChanged listener (zero Web Audio cost)', async () => {
  const { session, socket } = newVadSession();
  scriptHappyPath(socket);
  await session.connect();
  assert.equal(session._vadTimer, null, 'VAD must not start without a listener');
  session.disconnect();
});

test('client VAD: starts lazily the moment a listener is registered, after mic is available', async () => {
  const { session, socket } = newVadSession();
  scriptHappyPath(socket);
  await session.connect();
  session.on('localSpeakingChanged', () => {});
  assert.ok(session._vadTimer, 'registering a listener must start the VAD sampler');
  session.disconnect();
});

test('client VAD: stops once the last listener unsubscribes', async () => {
  const { session, socket } = newVadSession();
  scriptHappyPath(socket);
  await session.connect();
  const unsub = session.on('localSpeakingChanged', () => {});
  assert.ok(session._vadTimer);
  unsub();
  assert.equal(session._vadTimer, null, 'unsubscribing the last listener must stop the VAD sampler');
  session.disconnect();
});

test('client VAD: emits localSpeakingChanged{speaking:true} once volume crosses the threshold, and false once it drops', async () => {
  const { session, socket } = newVadSession({ cfg: { localVadThreshold: 100 } });
  scriptHappyPath(socket);
  await session.connect();
  const fires = []; session.on('localSpeakingChanged', (p) => fires.push(p.speaking));
  FakeAudioContext.lastAnalyser._vol = 200 * 16;   // above threshold (sum over 16 bins)
  await delay(80);
  assert.deepEqual(fires, [true], 'must emit speaking:true once volume crosses the threshold');
  FakeAudioContext.lastAnalyser._vol = 0;
  await delay(80);
  assert.deepEqual(fires, [true, false], 'must emit speaking:false once volume drops back below the threshold');
  session.disconnect();
});

test('client VAD: cleaned up on disconnect (no stray interval survives teardown)', async () => {
  const { session, socket } = newVadSession();
  scriptHappyPath(socket);
  await session.connect();
  session.on('localSpeakingChanged', () => {});
  assert.ok(session._vadTimer);
  session.disconnect();
  assert.equal(session._vadTimer, null, 'teardown must stop the VAD sampler');
});

test('client VAD: localMicLevel alone (no localSpeakingChanged listener) starts and stops the sampler', async () => {
  const { session, socket } = newVadSession();
  scriptHappyPath(socket);
  await session.connect();
  const unsub = session.on('localMicLevel', () => {});
  assert.ok(session._vadTimer, 'registering a localMicLevel listener must start the VAD sampler on its own');
  unsub();
  assert.equal(session._vadTimer, null, 'unsubscribing the only localMicLevel listener must stop the sampler');
  session.disconnect();
});

test('client VAD: localMicLevel emits a normalized 0-1 level on every tick, not just on threshold transitions', async () => {
  const { session, socket } = newVadSession({ cfg: { localVadThreshold: 100 } });
  scriptHappyPath(socket);
  await session.connect();
  const levels = []; session.on('localMicLevel', (p) => levels.push(p.level));
  FakeAudioContext.lastAnalyser._vol = 8 * 16;   // below speaking threshold, still a nonzero level
  await delay(80);
  assert.ok(levels.length >= 1, 'must emit on every tick regardless of the speaking threshold');
  assert.ok(levels.every((l) => l > 0 && l <= 1), 'level must be normalized to (0,1]');
  FakeAudioContext.lastAnalyser._vol = 255 * 16;   // max possible sum over 16 bins
  await delay(80);
  assert.ok(levels[levels.length - 1] === 1, 'max volume must normalize to exactly 1');
  session.disconnect();
});

test('client VAD: stays active for localMicLevel after localSpeakingChanged unsubscribes, and vice versa', async () => {
  const { session, socket } = newVadSession();
  scriptHappyPath(socket);
  await session.connect();
  const unsubSpeaking = session.on('localSpeakingChanged', () => {});
  const unsubLevel = session.on('localMicLevel', () => {});
  unsubSpeaking();
  assert.ok(session._vadTimer, 'sampler must stay alive while a localMicLevel listener remains');
  unsubLevel();
  assert.equal(session._vadTimer, null, 'sampler must stop once every listener across both events is gone');
  session.disconnect();
});

// ─────────────────────────── hardware mute (external mic mute) ───────────────

test('hardware mute: track.onmute after a 5s debounce fires hardwareMuteChanged{muted:true}', async () => {
  const { session, socket } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  let seen = null; session.on('hardwareMuteChanged', (p) => { seen = p; });
  const track = session._micStream.getAudioTracks()[0];
  track.fireMute();
  assert.equal(seen, null, 'must not fire before the 5s debounce');
  await delay(20);
  assert.equal(seen, null, 'still within the debounce window at 20ms');
  session.disconnect();
});

test('hardware mute: track.onunmute fires hardwareMuteChanged{muted:false} immediately (no debounce)', async () => {
  const { session, socket } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  let seen = null; session.on('hardwareMuteChanged', (p) => { seen = p; });
  const track = session._micStream.getAudioTracks()[0];
  track.fireUnmute();
  assert.deepEqual(seen && { muted: seen.muted }, { muted: false }, 'unmute must fire immediately, no debounce');
  session.disconnect();
});

test('hardware mute: fires hardwareMuteChanged{muted:true} once the 5s debounce elapses', async () => {
  const { session, socket } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  let seen = null; session.on('hardwareMuteChanged', (p) => { seen = p; });
  const track = session._micStream.getAudioTracks()[0];
  track.fireMute();
  await delay(5050);
  assert.deepEqual(seen && { muted: seen.muted }, { muted: true }, 'must fire once the 5s debounce elapses');
  session.disconnect();
});

test('hardware mute: onunmute before the 5s debounce elapses cancels the pending mute', async () => {
  const { session, socket } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  const fires = []; session.on('hardwareMuteChanged', (p) => { fires.push(p.muted); });
  const track = session._micStream.getAudioTracks()[0];
  track.fireMute();
  await delay(20);
  track.fireUnmute();   // cancels the pending muted-true before it fires
  await delay(20);
  assert.deepEqual(fires, [false], 'only the immediate unmute must fire — the debounced mute must be cancelled');
  session.disconnect();
});

test('hardware mute: cleaned up on disconnect (no stray timer fires after teardown)', async () => {
  const { session, socket } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  const track = session._micStream.getAudioTracks()[0];
  let fired = false; session.on('hardwareMuteChanged', () => { fired = true; });
  track.fireMute();
  session.disconnect();
  await delay(20);
  assert.equal(fired, false, 'a pending debounce timer must not fire after teardown');
});

// ─────────────────────────── device picker ────────────────────────────────

test('listDevices: returns mics/speakers from navigator.mediaDevices, video devices omitted', async () => {
  const { session, socket } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  const origNav = globalThis.navigator;
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      mediaDevices: {
        enumerateDevices: async () => [
          { kind: 'audioinput', deviceId: 'mic-1' },
          { kind: 'audiooutput', deviceId: 'spk-1' },
          { kind: 'videoinput', deviceId: 'cam-1' },
        ],
      },
    },
    configurable: true,
  });
  try {
    const { mics, speakers } = await session.listDevices();
    assert.deepEqual(mics.map((d) => d.deviceId), ['mic-1']);
    assert.deepEqual(speakers.map((d) => d.deviceId), ['spk-1']);
  } finally { Object.defineProperty(globalThis, 'navigator', { value: origNav, configurable: true }); }
  session.disconnect();
});

test('listDevices: returns empty lists when navigator.mediaDevices is unavailable (headless/Node)', async () => {
  const { session, socket } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  const { mics, speakers } = await session.listDevices();
  assert.deepEqual(mics, []);
  assert.deepEqual(speakers, []);
  session.disconnect();
});

test('switchMic: replaceTrack on the existing ASR sender, no renegotiation, old stream stopped', async () => {
  const { session, socket } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  const asr = asrPeer();
  const oldTrack = session._micStream.getAudioTracks()[0];
  const sender = asr.getSenders()[0];
  const joins = socket.emitsOf('join').length;
  await session.switchMic('mic-2');
  assert.equal(socket.emitsOf('join').length, joins, 'switching mic must not re-join / renegotiate');
  assert.notEqual(sender.track, oldTrack, 'replaceTrack must swap the sender track');
  assert.equal(oldTrack.readyState, 'ended', 'the old mic stream must be stopped');
  session.disconnect();
});

test('switchMic: rewires hardware-mute watch + VAD onto the new stream', async () => {
  const { session, socket } = newVadSession();
  scriptHappyPath(socket);
  await session.connect();
  session.on('localSpeakingChanged', () => {});
  await session.switchMic('mic-2');
  const newTrack = session._micStream.getAudioTracks()[0];
  assert.equal(typeof newTrack.onmute, 'function', 'the new stream must get the hardware-mute watch');
  assert.ok(session._vadTimer, 'VAD must still be running against the new stream');
  session.disconnect();
});

test('setAudioOutput: calls setSinkId on the element carrying the audio (videoEl in simple mode) and resolves true', async () => {
  const { session, socket, videoEl } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  const ok = await session.setAudioOutput('spk-2');
  assert.equal(ok, true);
  assert.equal(videoEl.sinkId, 'spk-2');
  assert.deepEqual(videoEl.setSinkIdCalls, ['spk-2']);
  session.disconnect();
});

test('setAudioOutput: targets audioEl in split mode, and follows the audio when audioEl changes', async () => {
  const audioEl = new FakeVideoEl();
  const { session, socket, videoEl } = newSession({ cfg: { audioEl } });
  scriptHappyPath(socket);
  await session.connect();
  assert.equal(await session.setAudioOutput('spk-2'), true);
  assert.equal(audioEl.sinkId, 'spk-2');
  assert.deepEqual(videoEl.setSinkIdCalls, [], 'videoEl carries no audio in split mode, so it is never routed');
  const audioEl2 = new FakeVideoEl();
  session.setAudioEl(audioEl2);
  await delay(0);
  assert.equal(audioEl2.sinkId, 'spk-2', 'the stored device id is re-applied to the new audio element');
  session.disconnect();
});

test('setAudioOutput: works before connect() — stored and applied once the element is bound', async () => {
  const { session, socket, videoEl } = newSession();
  assert.equal(await session.setAudioOutput('spk-2'), true, 'the element exists before connect, so it is routed right away');
  assert.equal(videoEl.sinkId, 'spk-2');
  scriptHappyPath(socket);
  await session.connect();
  assert.deepEqual(videoEl.setSinkIdCalls, ['spk-2'], 'connect() does not re-route an element already on the right device');
  session.disconnect();
});

test('setAudioOutput: returns false (no retry, no throw) when setSinkId rejects', async () => {
  const { session, socket, videoEl } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  videoEl._sinkIdFailTimes = 1;
  const ok = await session.setAudioOutput('spk-bad');
  assert.equal(ok, false);
  assert.deepEqual(videoEl.setSinkIdCalls, ['spk-bad'], 'exactly one attempt — the caller decides whether to retry');
  session.disconnect();
});

test('setAudioOutput: returns false without throwing when the platform has no setSinkId', async () => {
  const { session, socket, videoEl } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  videoEl.setSinkId = undefined;   // setSinkId lives on the prototype; deleting the instance wouldn't shadow it
  const ok = await session.setAudioOutput('spk-2');
  assert.equal(ok, false);
  session.disconnect();
});

test('setAudioOutput: rejects a non-string deviceId with bad_request', async () => {
  const { session } = newSession();
  await assert.rejects(() => session.setAudioOutput(42), (e) => e.code === 'bad_request');
});

// ─────────────────────────── codec preference + bandwidth (R9) ────────────

function newCodecSession(overrides = {}) {
  return newSession({
    ...overrides,
    cfg: { rtcRtpReceiverConstructor: FakeRTCRtpReceiver, ...overrides.cfg },
  });
}

test('preferredVideoCodec: filters the STV video transceiver to the requested codec', async () => {
  const { session, socket } = newCodecSession({ cfg: { preferredVideoCodec: 'VP9' } });
  scriptHappyPath(socket);
  await session.connect();
  const video = stvPeer().transceivers.find((t) => t.kind === 'video');
  assert.deepEqual(video._codecPrefs.map((c) => c.mimeType), ['video/VP9']);
  session.disconnect();
});

test('preferredVideoCodec: unset → setCodecPreferences never called (browser default negotiation)', async () => {
  const { session, socket } = newCodecSession();
  scriptHappyPath(socket);
  await session.connect();
  const video = stvPeer().transceivers.find((t) => t.kind === 'video');
  assert.equal(video._codecPrefs, undefined);
  session.disconnect();
});

test('preferredVideoCodec: a codec absent from this browser\'s capabilities is skipped, not thrown', async () => {
  const { session, socket } = newCodecSession({ cfg: { preferredVideoCodec: 'AV1' } });
  scriptHappyPath(socket);
  await session.connect();   // must not reject
  const video = stvPeer().transceivers.find((t) => t.kind === 'video');
  assert.equal(video._codecPrefs, undefined);
  session.disconnect();
});

test('maxAsrBitrateKbps: applied to the ASR audio sender at connect via setParameters', async () => {
  const { session, socket } = newCodecSession({ cfg: { maxAsrBitrateKbps: 32 } });
  scriptHappyPath(socket);
  await session.connect();
  const sender = asrPeer().getSenders().find((s) => s.track?.kind === 'audio');
  assert.equal(sender.getParameters().encodings[0].maxBitrate, 32000);
  session.disconnect();
});

test('setAsrBandwidth: adjusts the live ASR sender mid-session, no renegotiation', async () => {
  const { session, socket } = newCodecSession();
  scriptHappyPath(socket);
  await session.connect();
  const joins = socket.emitsOf('join').length;
  await session.setAsrBandwidth(16);
  assert.equal(socket.emitsOf('join').length, joins, 'must not renegotiate/re-join');
  const sender = asrPeer().getSenders().find((s) => s.track?.kind === 'audio');
  assert.equal(sender.getParameters().encodings[0].maxBitrate, 16000);
  session.disconnect();
});

// ─────────────────────────── connectivity beacon (getStats, R10) ──────────

test('statsIntervalMs unset: no timer armed, zero getStats() cost', async () => {
  const { session, socket } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  assert.equal(session._statsTimer, null, 'beacon must not start without statsIntervalMs');
  session.disconnect();
});

test('statsIntervalMs: polls both channels and emits connectionQuality with RTT/loss/jitter', async () => {
  const { session, socket } = newSession({ cfg: { statsIntervalMs: 20 } });
  scriptHappyPath(socket);
  await session.connect();
  asrPeer().setStats([
    { id: 'pair1', type: 'candidate-pair', state: 'succeeded', currentRoundTripTime: 0.05 },
    { id: 'rtp1', type: 'outbound-rtp', bytesSent: 1000 },
  ]);
  stvPeer().setStats([
    { id: 'pair2', type: 'candidate-pair', nominated: true, currentRoundTripTime: 0.08 },
    { id: 'rtp2', type: 'inbound-rtp', bytesReceived: 2000, jitter: 0.01, packetsLost: 1, packetsReceived: 99 },
  ]);
  const events = [];
  session.on('connectionQuality', (p) => events.push(p));
  await delay(30);
  session.disconnect();
  const asrEv = events.find((e) => e.channel === 'asr');
  const stvEv = events.find((e) => e.channel === 'stv');
  assert.equal(asrEv.rttMs, 50);
  const stvEvClose = Math.abs(stvEv.rttMs - 80) < 1e-6;
  assert.ok(stvEvClose, 'stv rttMs must be ~80ms');
  assert.equal(stvEv.jitterMs, 10);
  assert.equal(stvEv.packetLossPct, 1);
});

test('statsIntervalMs: bitrate is null on the first poll, then computed from the byte delta', async () => {
  const { session, socket } = newSession({ cfg: { statsIntervalMs: 20 } });
  scriptHappyPath(socket);
  await session.connect();
  asrPeer().setStats([{ id: 'rtp1', type: 'outbound-rtp', bytesSent: 1000 }]);
  const events = [];
  session.on('connectionQuality', (p) => { if (p.channel === 'asr') events.push(p); });
  await delay(25);
  assert.equal(events[0].bitrateKbps, null, 'no prior sample yet on the first poll');
  asrPeer().setStats([{ id: 'rtp1', type: 'outbound-rtp', bytesSent: 3000 }]);
  await delay(20);
  assert.ok(events.length >= 2 && events[1].bitrateKbps > 0, 'a byte-count increase yields a positive bitrate');
  session.disconnect();
});

test('statsIntervalMs: cleaned up on disconnect (no stray interval survives teardown)', async () => {
  const { session, socket } = newSession({ cfg: { statsIntervalMs: 20 } });
  scriptHappyPath(socket);
  await session.connect();
  assert.ok(session._statsTimer, 'beacon must be armed while connected');
  session.disconnect();
  assert.equal(session._statsTimer, null, 'teardown must stop the beacon');
});

// ─────────────────────────── device errors (R6) ───────────────────────────

for (const [errName, code] of [
  ['NotAllowedError', 'mic_permission_denied'],
  ['NotFoundError', 'mic_not_found'],
  ['NotReadableError', 'mic_in_use'],
  ['OverconstrainedError', 'mic_not_found'],
  ['SecurityError', 'mic_permission_denied'],
  ['AbortError', 'mic_in_use'],
  ['NotSupportedError', 'devices_permission_denied'],
]) {
  test(`device: getUserMedia ${errName} → connected + warning ${code}`, async () => {
    const gum = async () => { throw new DOMException(errName, errName); };
    const { session, socket } = newSession({ getUserMedia: gum });
    scriptHappyPath(socket);
    const warnings = [];
    session.on('warning', (w) => warnings.push(w.code));
    await session.connect();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(session.state, 'connected', 'a failed mic never fails connect()');
    assert.deepEqual(warnings, [code], `${errName} maps to ${code}`);
    assert.equal(session.micStarted, false);
    session.disconnect();
  });
}

// ─────────────────────────── network awareness (R7) ───────────────────────────

test('network: online after offline nudges a down media channel to recover', async () => {
  // Use a tiny event-target shim as the global so the SDK can wire online/offline.
  const listeners = {};
  const g = globalThis;
  const origAdd = g.addEventListener, origRem = g.removeEventListener;
  g.addEventListener = (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); };
  g.removeEventListener = (ev, fn) => { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); };
  try {
    const { session, socket } = newSession({ cfg: { networkAware: true } });
    scriptHappyPath(socket);
    await session.connect();
    let nudged = false; session.on('mediaRecovering', () => { nudged = true; });
    asrPeer().iceConnectionState = 'disconnected';            // a media channel is down
    (listeners.offline || []).forEach((fn) => fn());          // network drops
    (listeners.online || []).forEach((fn) => fn());           // network returns → nudge recovery
    await delay(50);
    assert.ok(nudged, 'returning online must nudge a down media channel');
    session.disconnect();
  } finally { g.addEventListener = origAdd; g.removeEventListener = origRem; }
});

// ─────────────────────────── noise suppression: Tier-1 constraints + Tier-2 BYO-DSP ───────────────────────────

test('mic constraints: default WebRTC baseline (echoCancellation/noiseSuppression/autoGainControl) applied to connect()', async () => {
  const gum = fakeGetUserMedia();
  const { session, socket } = newSession({ getUserMedia: gum });
  scriptHappyPath(socket);
  await session.connect();
  assert.deepEqual(gum.calls[0], { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
  session.disconnect();
});

test('mic constraints: micConstraints:false sends bare audio:true (no Tier-1 baseline)', async () => {
  const gum = fakeGetUserMedia();
  const { session, socket } = newSession({ getUserMedia: gum, cfg: { micConstraints: false } });
  scriptHappyPath(socket);
  await session.connect();
  assert.deepEqual(gum.calls[0], { audio: true, video: false });
  session.disconnect();
});

test('mic constraints: a partial micConstraints object merges over the default', async () => {
  const gum = fakeGetUserMedia();
  const { session, socket } = newSession({ getUserMedia: gum, cfg: { micConstraints: { noiseSuppression: false } } });
  scriptHappyPath(socket);
  await session.connect();
  assert.deepEqual(gum.calls[0], { audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: true }, video: false });
  session.disconnect();
});

test('mic constraints: switchMic() also applies the Tier-1 baseline, merged with the deviceId constraint', async () => {
  const gum = fakeGetUserMedia();
  const { session, socket } = newSession({ getUserMedia: gum });
  scriptHappyPath(socket);
  await session.connect();
  await session.switchMic('mic-2');
  assert.deepEqual(gum.calls[1], { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, deviceId: { exact: 'mic-2' } }, video: false });
  session.disconnect();
});

test('noiseProcessor: pluggable Tier-2 DSP hook receives the raw stream and its returned stream reaches the ASR sender', async () => {
  const processedStream = new FakeMediaStream([{ kind: 'audio' }]);
  let receivedRaw = null;
  const noiseProcessor = async (raw) => { receivedRaw = raw; return processedStream; };
  const { session, socket } = newSession({ cfg: { noiseProcessor } });
  scriptHappyPath(socket);
  await session.connect();
  assert.ok(receivedRaw, 'the processor must receive the raw getUserMedia stream');
  assert.equal(session._micStream, processedStream, 'the processor\'s returned stream must become the session mic stream');
  const asr = asrPeer();
  assert.equal(asr.getSenders()[0].track, processedStream.getAudioTracks()[0], 'the processed track must be what reaches the ASR sender');
  session.disconnect();
});

test('noiseProcessor: a processor returning {stream,stop} is released on disconnect()', async () => {
  const processedStream = new FakeMediaStream([{ kind: 'audio' }]);
  let stopped = false;
  const noiseProcessor = async () => ({ stream: processedStream, stop: () => { stopped = true; } });
  const { session, socket } = newSession({ cfg: { noiseProcessor } });
  scriptHappyPath(socket);
  await session.connect();
  assert.equal(stopped, false);
  session.disconnect();
  assert.equal(stopped, true, 'the processor\'s stop() must be called on teardown');
});

test('noiseProcessor: a processor returning {stream,stop} is released (old) and replaced on switchMic()', async () => {
  let stops = 0;
  const noiseProcessor = async () => ({ stream: new FakeMediaStream([{ kind: 'audio' }]), stop: () => { stops++; } });
  const { session, socket } = newSession({ cfg: { noiseProcessor } });
  scriptHappyPath(socket);
  await session.connect();
  assert.equal(stops, 0);
  await session.switchMic('mic-2');
  assert.equal(stops, 1, 'switchMic must release the OLD processor instance');
  session.disconnect();
  assert.equal(stops, 2, 'disconnect must release the mic-2 processor instance');
});

test('noiseProcessor: a throwing processor → connected mic-less with one noise_processor_failed warning; startMic() surfaces the typed error', async () => {
  const noiseProcessor = async () => { throw new Error('worklet init failed'); };
  const { session, socket } = newSession({ cfg: { noiseProcessor } });
  scriptHappyPath(socket);
  const warnings = [];
  session.on('warning', (w) => warnings.push(w.code));
  await session.connect();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(session.state, 'connected', 'a failing processor never fails connect()');
  assert.equal(session._micStream, null, 'no mic stream attached');
  assert.equal(session.micStarted, false);
  assert.deepEqual(warnings, ['noise_processor_failed']);
  await assert.rejects(() => session.startMic(), (e) => e.code === 'noise_processor_failed', 'an explicit startMic() surfaces the typed error');
  assert.equal(session.state, 'connected');
  session.disconnect();
});

test('noiseProcessor: not supplied → the raw getUserMedia stream is used unmodified (back-compat default)', async () => {
  const { session, socket } = newSession();
  scriptHappyPath(socket);
  await session.connect();
  assert.ok(session._micStream, 'a stream must still be acquired with no noiseProcessor configured');
  session.disconnect();
});

// End-to-end proof that the pluggable-DSP slot works with a REAL implementation (not just a
// test stub): the shipped AudioWorklet noise-suppressor plugin, wired all the way through
// connect() to the ASR sender, and released cleanly on switchMic()/disconnect().

test('noiseProcessor + createNoiseSuppressor (real plugin): its output stream reaches the ASR sender', async () => {
  FakeAudioWorkletNode.reset();
  const audioCtx = new FakeAudioContext();
  const noiseProcessor = createNoiseSuppressor({ audioContext: audioCtx, audioWorkletNodeConstructor: FakeAudioWorkletNode });
  const { session, socket } = newSession({ cfg: { noiseProcessor } });
  scriptHappyPath(socket);
  await session.connect();
  assert.equal(FakeAudioWorkletNode.instances.length, 1, 'the AudioWorklet node must have been constructed');
  const asr = asrPeer();
  assert.equal(asr.getSenders()[0].track, session._micStream.getAudioTracks()[0], 'the worklet-processed track must be what reaches the ASR sender');
  session.disconnect();
  assert.equal(FakeAudioWorkletNode.instances[0].disconnected, true, 'disconnect() must tear down the worklet graph');
});

test('noiseProcessor + createNoiseSuppressor (real plugin): switchMic() rebuilds the worklet graph and releases the old one', async () => {
  FakeAudioWorkletNode.reset();
  const audioCtx = new FakeAudioContext();
  const noiseProcessor = createNoiseSuppressor({ audioContext: audioCtx, audioWorkletNodeConstructor: FakeAudioWorkletNode });
  const { session, socket } = newSession({ cfg: { noiseProcessor } });
  scriptHappyPath(socket);
  await session.connect();
  await session.switchMic('mic-2');
  assert.equal(FakeAudioWorkletNode.instances.length, 2, 'switchMic must build a fresh worklet graph for the new device');
  assert.equal(FakeAudioWorkletNode.instances[0].disconnected, true, 'the OLD worklet graph must be released');
  assert.equal(FakeAudioWorkletNode.instances[1].disconnected, false, 'the NEW worklet graph must still be live');
  session.disconnect();
  assert.equal(FakeAudioWorkletNode.instances[1].disconnected, true);
});
