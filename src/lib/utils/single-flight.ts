/**
 * Share one in-flight run per key: concurrent callers with the same key get the same promise, and
 * the key is released when it settles (success or failure), so a later call runs again.
 */
export function singleFlight<T>(inFlight: Map<string, Promise<T>>, key: string, run: () => Promise<T>): Promise<T> {
  const pending = inFlight.get(key);
  if (pending) return pending;
  const p = run().finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}
