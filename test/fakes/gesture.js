/**
 * Make the browser say the user pressed a key or clicked just now (`navigator.userActivation.isActive`), or that they
 * did not, while `fn` runs. Node has no such report, so outside this helper every send counts as the app's own.
 * @template T @param {boolean} active @param {() => T|Promise<T>} fn @returns {Promise<T>}
 */
export async function withUserGesture(active, fn) {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { userActivation: { isActive: active } }, configurable: true });
  try { return await fn(); }
  finally {
    if (before) Object.defineProperty(globalThis, 'navigator', before);
    else delete (/** @type {any} */ (globalThis)).navigator;
  }
}
