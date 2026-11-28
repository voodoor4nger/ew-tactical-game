/**
 * Minimal typed publish/subscribe helper used by the camera, the app context and
 * the UI parts. No DOM or PixiJS dependency.
 */

export type Listener<T> = (value: T) => void;

/** Removes the listener it was returned for. Calling it twice is harmless. */
export type Unsubscribe = () => void;

export class Emitter<T> {
  private readonly listeners = new Set<Listener<T>>();

  /** Subscribes `listener`; listeners run in subscription order. */
  on(listener: Listener<T>): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(value: T): void {
    // Iterate over a copy so a listener may unsubscribe (or subscribe) while running.
    for (const listener of [...this.listeners]) listener(value);
  }

  clear(): void {
    this.listeners.clear();
  }
}
