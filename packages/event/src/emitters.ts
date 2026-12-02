import { Emitter, type EmitterOptions } from './emitter.js';

interface QueueNode<T> {
  value: T;
  next: QueueNode<T> | undefined;
}

/**
 * Minimal O(1) FIFO queue backing {@link PauseableEmitter} so `resume()` shifts queued events
 * without O(n^2) array shifting.
 */
class EventQueue<T> {
  private _head: QueueNode<T> | undefined;
  private _tail: QueueNode<T> | undefined;
  private _size = 0;

  public get size(): number {
    return this._size;
  }

  public push(value: T): void {
    const node: QueueNode<T> = { value, next: undefined };
    if (!this._tail) {
      this._head = node;
      this._tail = node;
    } else {
      this._tail.next = node;
      this._tail = node;
    }
    this._size++;
  }

  public shift(): T | undefined {
    const head = this._head;
    if (!head) {
      return undefined;
    }
    this._head = head.next;
    if (!this._head) {
      this._tail = undefined;
    }
    this._size--;
    return head.value;
  }

  public clear(): void {
    this._head = undefined;
    this._tail = undefined;
    this._size = 0;
  }

  public toArray(): T[] {
    const result: T[] = [];
    for (let cur = this._head; cur; cur = cur.next) {
      result.push(cur.value);
    }
    return result;
  }
}

/**
 * Options for {@link PauseableEmitter}.
 */
export interface PauseableEmitterOptions<T = any> extends EmitterOptions<T> {
  /**
   * Optional reducer invoked on {@link PauseableEmitter.resume} to collapse all events queued while
   * paused into a single composite payload. When omitted, queued events are replayed individually
   * in FIFO order.
   */
  merge?: (input: T[]) => T;
}

/**
 * An {@link Emitter} whose delivery can be temporarily suspended via nestable {@link pause} /
 * {@link resume} pairs.
 *
 * Semantics & edge cases:
 * - **Nestable pause counter**: Calling `pause()` twice requires two matching `resume()` calls
 *   before queued events flush. Calling `resume()` when not paused is a safe no-op.
 * - **No-listener fast path**: Events fired while `hasListeners()` is `false` are dropped
 *   immediately even when paused, avoiding unbounded queue growth on unobserved emitters.
 * - **Re-pausing during replay**: Without `merge`, queued events flush one by one on `resume()`; if
 *   a listener calls `pause()` mid-flush, remaining queued events stay buffered until the next
 *   matching `resume()`. With `merge`, the queue is drained and snapshot-merged up front into one
 *   `super.fire(merge(events))` call.
 *
 * @example
 * ```ts
 * const onDidChange = new PauseableEmitter<Change[]>({
 *   merge: (batches) => batches.flat(),
 * });
 *
 * onDidChange.pause();
 * try {
 *   onDidChange.fire([changeA]);
 *   onDidChange.fire([changeB]);
 * } finally {
 *   onDidChange.resume(); // Fires once with `[changeA, changeB]`
 * }
 * ```
 */
export class PauseableEmitter<T> extends Emitter<T> {
  private _isPaused = 0;
  protected readonly _eventQueue = new EventQueue<T>();
  private readonly _mergeFn?: (input: T[]) => T;

  public get isPaused(): boolean {
    return this._isPaused !== 0;
  }

  public constructor(options?: PauseableEmitterOptions<T>) {
    super(options);
    this._mergeFn = options?.merge;
  }

  /**
   * Increments the pause depth. Subsequent {@link fire} calls buffer events until a matching
   * number of {@link resume} calls occur.
   */
  public pause(): void {
    this._isPaused++;
  }

  /**
   * Decrements the pause depth and, when reaching `0`, flushes buffered events in FIFO order
   * (or as a single merged event if `options.merge` was configured).
   */
  public resume(): void {
    if (this._isPaused !== 0 && --this._isPaused === 0) {
      if (this._mergeFn) {
        if (this._eventQueue.size > 0) {
          const events = this._eventQueue.toArray();
          this._eventQueue.clear();
          super.fire(this._mergeFn(events));
        }
      } else {
        while (!this._isPaused && this._eventQueue.size !== 0) {
          super.fire(this._eventQueue.shift()!);
        }
      }
    }
  }

  public override fire(event: T): void {
    if (this._size) {
      if (this._isPaused !== 0) {
        this._eventQueue.push(event);
      } else {
        super.fire(event);
      }
    }
  }

  public override dispose(): void {
    this._eventQueue.clear();
    super.dispose();
  }
}

/**
 * Options for {@link DebounceEmitter}.
 */
export interface DebounceEmitterOptions<T = any> extends EmitterOptions<T> {
  /**
   * Combines all events fired within one debounce window into a single emitted value.
   */
  merge: (input: T[]) => T;

  /**
   * Window duration in milliseconds (defaults to `100`).
   * Note: Unlike `Event.debounce`, `DebounceEmitter` uses a fixed window starting from the first
   * `fire()` in a burst (pausing immediately and resuming once `delay` ms elapse) rather than
   * resetting the timer on each subsequent `fire()`.
   */
  delay?: number;
}

/**
 * Producer-side batching emitter built on {@link PauseableEmitter}: the first {@link fire} in an
 * idle state pauses delivery for `delay` ms (default `100`), accumulating all `fire()` payloads
 * during that window and emitting `merge(events)` once when the timer expires.
 *
 * Choose `DebounceEmitter` over `Event.debounce` when **every** subscriber of an event should share
 * the same coalesced source batch rather than each consumer wrapping the event independently.
 */
export class DebounceEmitter<T> extends PauseableEmitter<T> {
  private readonly _delay: number;
  private _handle: ReturnType<typeof setTimeout> | undefined;

  public constructor(options: DebounceEmitterOptions<T>) {
    super(options);
    this._delay = options.delay ?? 100;
  }

  public override fire(event: T): void {
    if (!this._handle) {
      this.pause();
      this._handle = setTimeout(() => {
        this._handle = undefined;
        this.resume();
      }, this._delay);
    }
    super.fire(event);
  }

  public override dispose(): void {
    if (this._handle !== undefined) {
      clearTimeout(this._handle);
      this._handle = undefined;
    }
    super.dispose();
  }
}

/**
 * Options for {@link MicrotaskEmitter}.
 */
export interface MicrotaskEmitterOptions<T = any> extends EmitterOptions<T> {
  /**
   * Optional reducer used to collapse all events queued within the same microtask turn into one
   * emission. When omitted, queued events are emitted sequentially inside the microtask.
   */
  merge?: (input: T[]) => T;
}

/**
 * Producer-side emitter that queues synchronous {@link fire} calls and flushes them in a single
 * `queueMicrotask` callback at the end of the current JavaScript turn.
 *
 * Useful when multiple synchronous mutations fire fine-grained notifications, and you want
 * subscribers to observe already-consistent state at the end of the turn without waiting for a
 * macrotask timer (`setTimeout`).
 *
 * Caveats:
 * - Events fired while `hasListeners()` is `false` are ignored without scheduling a microtask.
 * - Disposing the emitter before the scheduled microtask runs clears queued events so nothing is
 *   emitted after disposal.
 */
export class MicrotaskEmitter<T> extends Emitter<T> {
  private _queuedEvents: T[] = [];
  private readonly _mergeFn?: (input: T[]) => T;

  public constructor(options?: MicrotaskEmitterOptions<T>) {
    super(options);
    this._mergeFn = options?.merge;
  }

  public override fire(event: T): void {
    if (!this.hasListeners()) {
      return;
    }

    this._queuedEvents.push(event);
    if (this._queuedEvents.length === 1) {
      queueMicrotask(() => {
        if (this._queuedEvents.length === 0) {
          return;
        }
        const events = this._queuedEvents;
        this._queuedEvents = [];
        if (this._mergeFn) {
          super.fire(this._mergeFn(events));
        } else {
          for (const e of events) {
            super.fire(e);
          }
        }
      });
    }
  }

  public override dispose(): void {
    this._queuedEvents = [];
    super.dispose();
  }
}
