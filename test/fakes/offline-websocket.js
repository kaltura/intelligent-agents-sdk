// Import for its side effect: a connect that times out runs a network diagnosis, which opens a WebSocket.
// This stand-in fails at once, so the test never leaves the machine.
globalThis.WebSocket = /** @type {any} */ (class OfflineWebSocket {
  constructor() { setTimeout(() => this.onerror?.(new Error('offline')), 0); }
  close() {}
});
