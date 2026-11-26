// withTimeout.js — S1 bounded-wait helper (dependency-free, pure).
// Rejects after `ms` with `code` and `stillRunning:true` so callers can tell
// "slow/hung, still running — do NOT re-dispatch" from a real failure.
// Clears its timer (board-seats:81 pattern; the v1 draft leaked it).
export function withTimeout(promise, ms, code, extra = {}) {
  // Guard: an invalid/non-positive ms means "no timeout" — pass through untouched.
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve(promise);
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(
      new Error(`${code}: wait ${ms}ms exceeded — session may still be running; do NOT re-dispatch`),
      { code, stillRunning: true, ...extra },
    )), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
