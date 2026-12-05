import {
  AbstractDisposable,
  DisposableStore,
  toDisposable,
  type IDisposable,
} from '@llvkagami/lifecycle';
import type { Event } from './event.js';

/**
 * Attaches `disposable` to `store` (when provided) and returns `disposable`.
 *
 * @internal
 */
export function addAndReturnDisposable<T extends IDisposable>(
  disposable: T,
  store: DisposableStore | IDisposable[] | undefined
): T {
  if (Array.isArray(store)) {
    store.push(disposable);
  } else if (store) {
    store.add(disposable);
  }
  return disposable;
}

function reportListenerError(error: unknown): void {
  if (typeof globalThis.reportError === 'function') {
    globalThis.reportError(error);
  } else {
    setTimeout(() => {
      throw error;
    }, 0);
  }
}

/**
 * Wraps a listener callback so each subscription owns a unique object identity, even when the
 * same function reference is subscribed multiple times on one {@link Emitter}.
 */
class ListenerContainer<T> {
  public readonly value: (event: T) => unknown;

  public constructor(value: (event: T) => unknown) {
    this.value = value;
  }
}

type ListenerOrListeners<T> = ListenerContainer<T> | (ListenerContainer<T> | undefined)[];

const COMPACTION_THRESHOLD = 2;

/**
 * Opaque handle for an ordered dispatch cursor that can be shared across multiple {@link Emitter}
 * instances via {@link EmitterOptions.deliveryQueue}.
 *
 * By default, each `Emitter` manages reentrancy only against itself: if a listener on `emitterA`
 * synchronously calls `emitterA.fire(second)`, all remaining listeners for the first event run
 * before any listener sees `second`. However, if that listener instead calls `emitterB.fire(other)`,
 * `emitterB` would normally dispatch immediately inside the nested call stack—meaning a subscriber
 * listening to both `emitterA` and `emitterB` could observe `emitterB` before `emitterA` finished
 * broadcasting to later listeners.
 *
 * Passing the same `EventDeliveryQueue` (created via {@link createEventDeliveryQueue}) to related
 * emitters serializes nested `fire()` calls across all of them so the active emitter finishes its
 * current listener batch before the nested emitter begins dispatching.
 */
export interface EventDeliveryQueue {
  readonly _isEventDeliveryQueue: true;
}

/**
 * Internal mutable state backing an {@link EventDeliveryQueue}.
 *
 * @internal
 */
export class EventDeliveryQueuePrivate implements EventDeliveryQueue {
  declare public readonly _isEventDeliveryQueue: true;

  /** Next index to deliver in {@link current}'s listener array. */
  public i = -1;

  /** Exclusive upper bound of {@link current}'s listener snapshot for the active `fire()`. */
  public end = 0;

  /** The emitter currently mid-dispatch (always backed by a listener array). */
  public current?: Emitter<any>;

  /** Event payload being dispatched on {@link current}. */
  public value?: unknown;

  public enqueue<T>(emitter: Emitter<T>, value: T, end: number): void {
    this.i = 0;
    this.end = end;
    this.current = emitter;
    this.value = value;
  }

  public reset(): void {
    // Setting `i = end` terminates any active `_deliverQueue` while-loop immediately (e.g. on dispose).
    this.i = this.end;
    this.current = undefined;
    this.value = undefined;
  }
}

/**
 * Creates an {@link EventDeliveryQueue} to coordinate in-order event delivery across multiple
 * related {@link Emitter} instances.
 *
 * @example
 * ```ts
 * const queue = createEventDeliveryQueue();
 * const onDidChangeModel = new Emitter<Model>({ deliveryQueue: queue });
 * const onDidChangeSelection = new Emitter<Selection>({ deliveryQueue: queue });
 * ```
 */
export function createEventDeliveryQueue(): EventDeliveryQueue {
  return new EventDeliveryQueuePrivate();
}

/**
 * Lifecycle hooks, error-handling overrides, and dispatch coordination options for an {@link Emitter}.
 *
 * The listener lifecycle hooks (`onWillAddFirstListener`, `onDidAddFirstListener`, `onDidRemoveLastListener`)
 * enable lazy resource binding: an emitter wrapping a DOM target, IPC channel, or upstream event
 * does zero work while unobserved, attaches when the first subscriber arrives, and detaches as soon
 * as the last subscriber disposes its subscription (or when the emitter itself is disposed).
 */
export interface EmitterOptions<T = any> {
  /**
   * Invoked synchronously *before* the first listener is stored (`hasListeners()` is still `false`).
   *
   * Prefer this over {@link onDidAddFirstListener} when setting up the backing source so the source
   * is ready before the first listener is considered active.
   */
  onWillAddFirstListener?: (emitter: Emitter<T>) => void;

  /**
   * Invoked synchronously *after* the first listener has been stored (`hasListeners()` is now `true`).
   *
   * Useful when attaching triggers immediate synchronous replay (such as `Event.buffer`) that needs
   * the newly added first listener to already be registered and ready to receive events.
   */
  onDidAddFirstListener?: (emitter: Emitter<T>) => void;

  /**
   * Invoked synchronously after *every* listener registration (including the first).
   */
  onDidAddListener?: (emitter: Emitter<T>) => void;

  /**
   * Invoked synchronously *before* a listener subscription is removed (`hasListeners()` is still `true`).
   */
  onWillRemoveListener?: (emitter: Emitter<T>) => void;

  /**
   * Invoked synchronously *after* the final active listener unsubscribes (`hasListeners()` is now
   * `false`), and also when {@link Emitter.dispose} is called.
   *
   * Caveat: Because `dispose()` invokes this hook unconditionally even if no listener was ever added
   * (or after the last listener already unsubscribed), hook implementations must be idempotent
   * (for example, `upstreamSubscription?.dispose(); upstreamSubscription = undefined;`).
   */
  onDidRemoveLastListener?: (emitter: Emitter<T>) => void;

  /**
   * Custom handler invoked whenever a listener throws synchronously during {@link Emitter.fire}.
   *
   * Defaults to `globalThis.reportError` (falling back to throwing inside `setTimeout(..., 0)` when
   * `reportError` is unavailable) so one failing listener never aborts delivery to remaining listeners.
   */
  onListenerError?: (error: unknown) => void;

  /**
   * Shared delivery queue used to preserve dispatch order when listeners on one emitter synchronously
   * call `fire()` on another related emitter. See {@link createEventDeliveryQueue}.
   */
  deliveryQueue?: EventDeliveryQueue;
}

/**
 * Synchronous publish/subscribe controller that owns the write side (`fire`) of an {@link Event}.
 *
 * Architectural role:
 * Keep the `Emitter` instance `private` (or `protected`) on the owning class and register it with
 * `this._register(...)`, exposing only its read-only {@link event} property (`onDid*` / `onWill*`)
 * to external consumers so outsiders can subscribe without being able to fire or dispose the emitter.
 *
 * Delivery guarantees:
 * - **Registration order**: Listeners run synchronously in the exact order they subscribed.
 * - **Snapshot semantics on `fire()`**: Listeners added *during* an active `fire()` do not receive the
 *   event currently being dispatched; listeners disposed *during* `fire()` are skipped if they have
 *   not yet been invoked.
 * - **Reentrant `fire()`**: Calling `fire(b)` from inside a listener handling `fire(a)` finishes
 *   delivering `a` to all remaining snapshotted listeners before `b` is delivered.
 * - **Error isolation**: A listener that throws does not interrupt `fire()` or prevent subsequent
 *   listeners from receiving the event; the error is forwarded to {@link EmitterOptions.onListenerError}
 *   (or `globalThis.reportError` by default).
 * - **Low allocation overhead**: Single-listener emitters store the listener directly without
 *   allocating an array; multi-listener arrays use tombstones on removal and compact in place only
 *   once half the slots are empty.
 *
 * @example
 * ```ts
 * class DocumentModel extends AbstractDisposable {
 *   private readonly _onDidSave = this._register(new Emitter<void>());
 *   public readonly onDidSave: Event<void> = this._onDidSave.event;
 *
 *   public save(): void {
 *     // ...persist changes...
 *     this._onDidSave.fire();
 *   }
 * }
 * ```
 */
export class Emitter<T> implements IDisposable {
  private readonly _options?: EmitterOptions<T>;
  private _disposed = false;
  private _event?: Event<T>;
  protected _listeners?: ListenerOrListeners<T>;
  private _deliveryQueue?: EventDeliveryQueuePrivate;
  protected _size = 0;

  public constructor(options?: EmitterOptions<T>) {
    this._options = options;
    this._deliveryQueue = options?.deliveryQueue as EventDeliveryQueuePrivate | undefined;
  }

  /**
   * Permanently closes this emitter, clears all current listeners, halts any in-progress delivery
   * belonging to this emitter, and invokes {@link EmitterOptions.onDidRemoveLastListener}.
   *
   * Subscribing to {@link event} after disposal is a safe no-op that returns `AbstractDisposable.None`.
   */
  public dispose(): void {
    if (this._disposed) {
      return;
    }
    this._disposed = true;

    if (this._deliveryQueue?.current === this) {
      this._deliveryQueue.reset();
    }
    if (this._listeners) {
      this._listeners = undefined;
      this._size = 0;
    }
    this._options?.onDidRemoveLastListener?.(this);
  }

  /**
   * The public subscribe function exposed to consumers.
   *
   * Lazily allocated on first access and cached thereafter so unsubscribed emitters allocate no
   * closure on construction, and repeated reads of `emitter.event` return the exact same function reference.
   */
  public get event(): Event<T> {
    this._event ??= (
      callback: (e: T) => unknown,
      thisArgs?: any,
      disposables?: IDisposable[] | DisposableStore
    ): IDisposable => {
      if (this._disposed) {
        return AbstractDisposable.None;
      }

      const bound = thisArgs ? callback.bind(thisArgs) : callback;
      const contained = new ListenerContainer(bound);

      if (!this._listeners) {
        this._options?.onWillAddFirstListener?.(this);
        this._listeners = contained;
        this._size++;
        this._options?.onDidAddFirstListener?.(this);
      } else if (this._listeners instanceof ListenerContainer) {
        this._deliveryQueue ??= new EventDeliveryQueuePrivate();
        this._listeners = [this._listeners, contained];
        this._size++;
      } else {
        this._listeners.push(contained);
        this._size++;
      }
      this._options?.onDidAddListener?.(this);

      const result = toDisposable(() => this._removeListener(contained));
      return addAndReturnDisposable(result, disposables);
    };

    return this._event;
  }

  private _removeListener(listener: ListenerContainer<T>): void {
    this._options?.onWillRemoveListener?.(this);

    if (!this._listeners) {
      return;
    }

    if (this._size === 1) {
      this._listeners = undefined;
      this._size = 0;
      this._options?.onDidRemoveLastListener?.(this);
      return;
    }

    const listeners = this._listeners as (ListenerContainer<T> | undefined)[];
    const index = listeners.indexOf(listener);
    if (index === -1) {
      throw new Error('Attempted to dispose unknown listener');
    }

    this._size--;
    listeners[index] = undefined;

    const adjustDeliveryQueue = this._deliveryQueue!.current === this;
    if (this._size * COMPACTION_THRESHOLD <= listeners.length) {
      let n = 0;
      for (let i = 0; i < listeners.length; i++) {
        if (listeners[i]) {
          listeners[n++] = listeners[i];
        } else if (adjustDeliveryQueue && n < this._deliveryQueue!.end) {
          this._deliveryQueue!.end--;
          if (n < this._deliveryQueue!.i) {
            this._deliveryQueue!.i--;
          }
        }
      }
      listeners.length = n;
    }
  }

  /** @internal */
  public _deliver(listener: ListenerContainer<T> | undefined, value: T): void {
    if (!listener) {
      return;
    }

    const errorHandler = this._options?.onListenerError ?? reportListenerError;
    try {
      listener.value(value);
    } catch (error) {
      errorHandler(error);
    }
  }

  private _deliverQueue(dq: EventDeliveryQueuePrivate): void {
    const target = dq.current!;
    const listeners = target._listeners as (ListenerContainer<unknown> | undefined)[];
    while (dq.i < dq.end) {
      // Increment `dq.i` before invoking `_deliver` because the listener may reenter `_deliverQueue`.
      target._deliver(listeners[dq.i++], dq.value);
    }
    dq.reset();
  }

  /**
   * Synchronously broadcasts `event` to all currently subscribed listeners before returning.
   */
  public fire(event: T): void {
    if (this._deliveryQueue?.current) {
      this._deliverQueue(this._deliveryQueue);
    }

    if (!this._listeners) {
      return;
    }

    if (this._listeners instanceof ListenerContainer) {
      this._deliver(this._listeners, event);
    } else {
      const dq = this._deliveryQueue!;
      dq.enqueue(this, event, this._listeners.length);
      this._deliverQueue(dq);
    }
  }

  /**
   * Returns `true` if at least one active listener is currently subscribed to {@link event}.
   */
  public hasListeners(): boolean {
    return this._size > 0;
  }
}
