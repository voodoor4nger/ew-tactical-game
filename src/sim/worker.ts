/**
 * Sim worker entry point: a thin shell that connects the handler (handler.ts, all
 * the logic) to the dedicated worker's global scope.
 *
 * Loaded by client.ts with
 *   new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
 */
import { createSimHandler } from './handler';
import type { MainToWorker, WorkerToMain } from './messages';

/**
 * The part of DedicatedWorkerGlobalScope this file uses. The project compiles with
 * the DOM lib only (no WebWorker lib), so the scope is typed locally.
 */
interface SimWorkerScope {
  postMessage(message: WorkerToMain, transfer: Transferable[]): void;
  onmessage: ((event: MessageEvent<MainToWorker>) => void) | null;
}

const scope = self as unknown as SimWorkerScope;

/**
 * Yield to the event loop through a MessageChannel: a macrotask, so messages from
 * the main thread are delivered in between, and without the 4 ms minimum delay that
 * browsers impose on nested setTimeout(0) calls.
 */
function createChannelYield(): () => Promise<void> {
  const channel = new MessageChannel();
  const waiting: Array<() => void> = [];
  channel.port1.onmessage = () => {
    const resolve = waiting.shift();
    if (resolve !== undefined) resolve();
  };
  return () =>
    new Promise<void>((resolve) => {
      waiting.push(resolve);
      channel.port2.postMessage(null);
    });
}

const handler = createSimHandler((message, transfer) => scope.postMessage(message, transfer), {
  nowMs: () => performance.now(),
  yieldToEventLoop: createChannelYield(),
});

scope.onmessage = (event) => {
  handler.handle(event.data);
};
