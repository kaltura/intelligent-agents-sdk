/**
 * Recorded speech for live scripts. Builds one WAV from a list of spoken lines and silences, and launches Chromium
 * with it as the fake microphone, so a real browser session "hears" the user through the whole mic and ASR path.
 *
 * Shared by scripts/live-verify-turn-timing.mjs and scripts/live-verify-turn-state.mjs. Needs `say` (macOS) and `ffmpeg`.
 *
 * QA note: non-production targets such as nvq2 are for employees and certified partners only.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

/**
 * One WAV from a list: a number is seconds of silence, a string is spoken (macOS `say`), and `{ say, rate, voice }` is spoken at
 * `rate` words per minute (default about 175) in the macOS voice `voice` (default: the system voice). Chromium loops the file for as long as the page holds the mic.
 * @param {(string|number|{say: string, rate?: number, voice?: string})[]} items
 * @param {string} tag  Prefix for the temp directory.
 * @returns {string} Path of the WAV.
 */
export function buildSpeech(items, tag) {
  const dir = mkdtempSync(join(tmpdir(), `${tag}-`));
  const inputs = [];
  const filters = [];
  const norm = 'aresample=48000,aformat=sample_fmts=s16:channel_layouts=mono';
  items.forEach((item, n) => {
    if (typeof item === 'number') inputs.push('-f', 'lavfi', '-t', String(item), '-i', 'anullsrc=r=48000:cl=mono');
    else { const aiff = join(dir, `q${n}.aiff`); execFileSync('say', [...(typeof item === 'object' && item.voice ? ['-v', item.voice] : []), ...(typeof item === 'object' && item.rate ? ['-r', String(item.rate)] : []), '-o', aiff, typeof item === 'object' ? item.say : item]); inputs.push('-i', aiff); }
    filters.push(`[${n}:a]${norm}[a${n}]`);
  });
  const out = join(dir, 'speech.wav');
  const chain = items.map((_, i) => `[a${i}]`).join('');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...inputs, '-filter_complex', `${filters.join(';')};${chain}concat=n=${items.length}:v=0:a=1[o]`, '-map', '[o]', '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', out]);
  return out;
}

/**
 * Launch Chromium with `wav` as the fake microphone. One browser per scenario: the fake mic starts the file when the
 * browser first captures, so a shared browser would drift.
 * @param {string} wav @param {{headed?: boolean}} [opts]
 */
export function launchWithSpeech(wav, { headed = false } = {}) {
  return chromium.launch({
    headless: !headed,
    args: [
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`,
      '--autoplay-policy=no-user-gesture-required', ...(headed ? [] : ['--mute-audio']),
    ],
  });
}
