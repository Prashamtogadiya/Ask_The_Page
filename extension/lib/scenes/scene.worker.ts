// The background worker's entry (see worker-core.ts).
import { type FromWorker, sceneWorker, type ToWorker } from './worker-core';

// the worker's global scope (the panel's TypeScript setup has the page's DOM types, not the worker's)
const scope = self as unknown as {
  postMessage(m: FromWorker): void;
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
  requestAnimationFrame?: (cb: (now: number) => void) => number;
  cancelAnimationFrame?: (id: number) => void;
  setTimeout: (cb: () => void, ms: number) => number;
  clearTimeout: (id: number) => void;
};
const handle = sceneWorker((m) => scope.postMessage(m), scope);
scope.onmessage = (e) => handle(e.data);
