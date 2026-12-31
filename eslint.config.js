import js from '@eslint/js';

// Zero-runtime-dependency SDK: management/core run server-side (Node),
// experience runs browser-side. Split globals per SDK_CONSTITUTION.md's own
// I-1 isolation split rather than unioning both into every file.
const nodeGlobals = {
  process: 'readonly',
  console: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  TextEncoder: 'readonly',
  TextDecoder: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  queueMicrotask: 'readonly',
  globalThis: 'readonly',
  Buffer: 'readonly',
  Blob: 'readonly',
  FormData: 'readonly',
  ReadableStream: 'readonly',
  AbortController: 'readonly',
  AbortSignal: 'readonly',
  DOMException: 'readonly',
  atob: 'readonly',
  btoa: 'readonly',
  // core/safety.js is isomorphic — feature-detects `document` via `typeof
  // document === 'undefined'` so it can build DOM nodes when loaded browser-side
  // while staying import-safe under plain Node. The typeof-guard makes it safe
  // even though this file's other globals are Node's.
  document: 'readonly',
};

const browserGlobals = {
  ...nodeGlobals,
  window: 'readonly',
  document: 'readonly',
  navigator: 'readonly',
  fetch: 'readonly',
  WebSocket: 'readonly',
  RTCPeerConnection: 'readonly',
  RTCSessionDescription: 'readonly',
  RTCIceCandidate: 'readonly',
  MediaStream: 'readonly',
  AudioContext: 'readonly',
  AudioWorkletProcessor: 'readonly',
  AudioWorkletGlobalScope: 'readonly',
  sampleRate: 'readonly',
  registerProcessor: 'readonly',
  CustomEvent: 'readonly',
  Event: 'readonly',
  PageTransitionEvent: 'readonly',
  HTMLElement: 'readonly',
  requestAnimationFrame: 'readonly',
  cancelAnimationFrame: 'readonly',
  crypto: 'readonly',
  BroadcastChannel: 'readonly',
};

/** Page globals for the browser examples only. SDK code under src/experience must not rely on them. */
const pageGlobals = {
  location: 'readonly',
  matchMedia: 'readonly',
  innerWidth: 'readonly',
  innerHeight: 'readonly',
  ResizeObserver: 'readonly',
  performance: 'readonly',
  CSS: 'readonly',
  addEventListener: 'readonly',
  removeEventListener: 'readonly',
};

const testGlobals = {
  ...browserGlobals,
  ...pageGlobals,
};

export default [
  js.configs.recommended,
  {
    ignores: ['node_modules/**', '.harness-output/**', '.claude/worktrees/**'],
  },
  {
    files: ['src/management/**/*.js', 'src/core/**/*.js', 'scripts/**/*.js', 'scripts/**/*.mjs', 'tools/**/*.js', 'tools/**/*.mjs', 'examples/**/*.mjs', 'quickstart/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: nodeGlobals,
    },
  },
  {
    files: ['src/experience/**/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: browserGlobals,
    },
  },
  {
    // Node script, but its page.evaluate() callback bodies are genuinely
    // browser-context code (Playwright serializes them to run inside the
    // page) — give this file both worlds rather than scripts/**'s Node-only set.
    files: ['scripts/live-verify-session-complete.mjs', 'scripts/verify-noise-suppressor.mjs', 'scripts/verify-avatar-media.mjs', 'scripts/live-verify-browser.mjs', 'scripts/live-verify-avatar-media.mjs', 'scripts/verify-distribution.mjs', 'scripts/live-verify-context-fields.mjs', 'scripts/live-verify-set-forced-language.mjs', 'scripts/live-verify-kickoff.mjs', 'scripts/live-verify-kickoff-shared.mjs', 'scripts/live-verify-hooks-shared.mjs', 'scripts/live-verify-connect-timing.mjs', 'scripts/live-verify-opening-phrase.mjs', 'scripts/live-verify-turn.mjs', 'scripts/live-verify-turn-timing.mjs', 'scripts/live-verify-turn-state.mjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: browserGlobals,
    },
  },
  {
    // Pages for the feature-pages harness: plain browser code.
    files: ['manual-testing/feature-pages/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: { ...browserGlobals, location: 'readonly' },
    },
  },
  {
    // Node scripts that also make raw HTTP requests (bypassing the SDK's own
    // fetch wrapper to hit backend validation directly), hence the one
    // addition (`fetch`) beyond nodeGlobals — everything else here is plain
    // server-side Node.
    files: ['manual-testing/**/*.mjs', 'scripts/live-verify-conversation-avatar-surface.mjs', 'scripts/live-verify-mcp.mjs', 'scripts/live-verify-session-types.mjs', 'scripts/live-verify-regions.mjs', 'scripts/lib/target.mjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: { ...nodeGlobals, fetch: 'readonly' },
    },
  },
  {
    files: ['test/**/*.js', 'examples/**/*.js', 'quickstart/**/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: testGlobals,
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  {
    rules: {
      // varsIgnorePattern: '^_' covers the repo's existing "discard via
      // destructuring/for-of" convention (e.g. intellect-body.js's
      // `{ id: _id, ...keep }`, `for (const _ of iterable)`).
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-var': 'error',
      'prefer-const': 'error',
      // null: 'ignore' — `x == null` is the accepted idiom for "null or undefined"
      // across this codebase (safety.js, session.js, genui/**); every other
      // comparison still requires strict equality.
      eqeqeq: ['error', 'always', { null: 'ignore' }],
    },
  },
  {
    // Sanitizer regexes intentionally match/strip ASCII control chars and a
    // literal hyphen inside a character class — both are the correct pattern
    // for an output-safety helper, not lint mistakes.
    files: ['src/core/safety.js'],
    rules: {
      'no-control-regex': 'off',
      'no-useless-escape': 'off',
    },
  },
];
