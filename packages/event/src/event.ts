import {
  AbstractDisposable,
  combinedDisposable,
  DisposableStore,
  type IDisposable,
} from '@llvkagami/lifecycle';
import { addAndReturnDisposable, Emitter } from './emitter.js';
import {
  createBufferedEvent,
  createDebouncedEvent,
  createThrottledEvent,
  MicrotaskDelay,
} from './timers.js';

/**
 * A typed, subscribable event stream carrying a single payload `T` (or `void` for payload-less signals).
 *
 * An `Event<T>` is a plain function: calling it registers `listener` and returns an {@link IDisposable}
 * handle that removes that specific registration when disposed.
 *
 * Conventions:
 * - Name public `Event` properties with `onDid*` (after state has changed) or `onWill*` (immediately
 *   before state changes).
 * - Prefer passing a `DisposableStore` (or `this._register(obj.onDidChange(...))`) at subscription
 *   time so listeners never outlive the subscriber.
 *
 * @param listener Callback invoked synchronously whenever the event fires.
 * @param thisArgs Optional `this` receiver bound to `listener`.
 * @param disposables Optional `DisposableStore` or `IDisposable[]` to automatically register the
 *   returned subscription handle into.
 */
export interface Event<T> {
  (
    listener: (e: T) => unknown,
    thisArgs?: any,
    disposables?: IDisposable[] | DisposableStore
  ): IDisposable;
}

function snapshot<T>(event: Event<T>, disposable: DisposableStore | undefined): Event<T> {
  let listener: IDisposable | undefined;

  const emitter = new Emitter<T>({
    onWillAddFirstListener() {
      listener = event(emitter.fire, emitter);
    },
    onDidRemoveLastListener() {
      listener?.dispose();
      listener = undefined;
    },
  });

  disposable?.add(emitter);

  return emitter.event;
}

/**
 * Companion combinators, host adapters, and scheduling utilities for {@link Event} streams.
 */
export namespace Event {
  /**
   * Minimal structural contract matching Node.js `EventEmitter`-style targets.
   */
  export interface NodeEventEmitter {
    on(event: string | symbol, listener: (...args: any[]) => void): unknown;
    removeListener(event: string | symbol, listener: (...args: any[]) => void): unknown;
  }

  /**
   * Minimal structural contract matching DOM `EventTarget`-style targets (`Window`, `Document`, `HTMLElement`, `AbortSignal`, etc.).
   */
  export interface DOMEventEmitter {
    addEventListener(event: string | symbol, listener: (...args: any[]) => void): void;
    removeEventListener(event: string | symbol, listener: (...args: any[]) => void): void;
  }

  /**
   * Shared inert event that never fires and returns `AbstractDisposable.None` on subscription.
   *
   * Useful as a default value for optional `Event` inputs (for example on inactive controllers or
   * unplugged `Relay` instances) without allocating an `Emitter`.
   */
  export const None: Event<any> = () => AbstractDisposable.None;

  /**
   * Returns an event that delivers at most the first emission per subscription and automatically
   * disposes its upstream subscription immediately afterward.
   *
   * Handles reentrant synchronous emissions safely: if the source event fires synchronously *inside*
   * the `event(...)` subscription call itself (before the subscription handle has even returned),
   * the upstream handle is disposed as soon as `event(...)` returns and later synchronous emissions
   * during the same call are ignored.
   *
   * Note: Each subscriber to the returned `Event` gets its own independent one-shot subscription.
   *
   * @example
   * ```ts
   * const firstResize = Event.once(window.onDidResize);
   * firstResize((size) => console.log('Initial resize:', size));
   * ```
   */
  export function once<T>(event: Event<T>): Event<T> {
    return (listener, thisArgs = null, disposables?) => {
      let didFire = false;
      let result: IDisposable | undefined = undefined;

      result = event(
        (e) => {
          if (didFire) {
            return;
          } else if (result) {
            result.dispose();
          } else {
            didFire = true;
          }

          return listener.call(thisArgs, e);
        },
        null,
        disposables
      );

      if (didFire) {
        result.dispose();
      }

      return result;
    };
  }

  /**
   * Returns an event that delivers only the first emission satisfying `condition`, then automatically
   * disposes its upstream subscription.
   *
   * Equivalent to `Event.once(Event.filter(event, condition))`.
   *
   * @example
   * ```ts
   * const onReady = Event.onceIf(worker.onDidChangeState, (state) => state === 'ready');
   * ```
   */
  export function onceIf<T>(event: Event<T>, condition: (e: T) => boolean): Event<T> {
    return once(filter(event, condition));
  }

  /**
   * Transforms each emitted payload of `event` using `project`.
   *
   * Lazily subscribes to `event` while at least one listener is attached, and runs `project` once per
   * upstream emission (sharing the projected value across all current downstream listeners).
   *
   * Ownership rule for `disposable`:
   * Always pass a `DisposableStore` when exposing the returned `Event` on a public property so that
   * disposing your owning object severs the upstream connection even if external subscribers leaked
   * their listener handles.
   *
   * @example
   * ```ts
   * const onDidChangeWidth = Event.map(viewport.onDidResize, (rect) => rect.width, this._store);
   * ```
   */
  export function map<I, O>(
    event: Event<I>,
    project: (i: I) => O,
    disposable?: DisposableStore
  ): Event<O> {
    return snapshot(
      (listener, thisArgs = null, disposables?) =>
        event((i) => listener.call(thisArgs, project(i)), null, disposables),
      disposable
    );
  }

  /**
   * Runs a side-effect callback `each` before forwarding each payload unchanged to downstream listeners.
   *
   * Because it wraps the source via a shared lazy emitter, `each` runs once per upstream emission
   * (as long as at least one downstream listener is attached), rather than once per downstream listener.
   * Pass `disposable` whenever the returned `Event` is exposed publicly.
   */
  export function forEach<I>(
    event: Event<I>,
    each: (i: I) => void,
    disposable?: DisposableStore
  ): Event<I> {
    return snapshot(
      (listener, thisArgs = null, disposables?) =>
        event(
          (i) => {
            each(i);
            listener.call(thisArgs, i);
          },
          null,
          disposables
        ),
      disposable
    );
  }

  /**
   * Forwards only emissions that satisfy `predicate` (supports TypeScript type predicates to narrow
   * union event payloads).
   *
   * Lazily subscribes to `event` only while downstream listeners are present. Pass `disposable`
   * whenever the returned `Event` is exposed to external callers.
   *
   * @example
   * ```ts
   * const onKeyEnter = Event.filter(input.onKeyDown, (e) => e.key === 'Enter', this._store);
   * ```
   */
  export function filter<T, U>(
    event: Event<T | U>,
    predicate: (e: T | U) => e is T,
    disposable?: DisposableStore
  ): Event<T>;
  export function filter<T>(
    event: Event<T>,
    predicate: (e: T) => boolean,
    disposable?: DisposableStore
  ): Event<T>;
  export function filter<T, R>(
    event: Event<T | R>,
    predicate: (e: T | R) => e is R,
    disposable?: DisposableStore
  ): Event<R>;
  export function filter<T>(
    event: Event<T>,
    predicate: (e: T) => boolean,
    disposable?: DisposableStore
  ): Event<T> {
    return snapshot(
      (listener, thisArgs = null, disposables?) =>
        event((e) => predicate(e) && listener.call(thisArgs, e), null, disposables),
      disposable
    );
  }

  /**
   * Reinterprets `event` as `Event<void>` with zero wrapper allocation.
   *
   * Caveat: This is a compile-time type cast only—the underlying payload is still passed as the first
   * runtime argument to listeners, so listeners expecting `arguments.length === 0` at runtime should
   * ignore parameters rather than branching on `arguments.length`.
   */
  export function signal<T>(event: Event<T>): Event<void> {
    return event as Event<any> as Event<void>;
  }

  /**
   * Merges a fixed list of events into a single event that fires whenever any source event fires.
   *
   * For a dynamic set of source events that are added and removed over time, use `EventMultiplexer` instead.
   *
   * @example
   * ```ts
   * const onDidInvalidate = Event.any(model.onDidInsert, model.onDidDelete);
   * ```
   */
  export function any<T>(...events: Event<T>[]): Event<T>;
  export function any(...events: Event<any>[]): Event<void>;
  export function any<T>(...events: Event<T>[]): Event<T> {
    return (listener, thisArgs = null, disposables?) => {
      const combined = combinedDisposable(
        ...events.map((event) => event((e) => listener.call(thisArgs, e)))
      );
      return addAndReturnDisposable(combined, disposables);
    };
  }

  /**
   * Stateful accumulator over `event` (the event-stream counterpart to `Array.prototype.reduce`).
   *
   * Caveat on state lifetime: `output` lives in the closure created by `reduce(...)`, **not** per
   * subscriber. All concurrent subscribers observe the same accumulated sequence, and if all
   * subscribers detach and later re-subscribe, accumulation resumes from the last `output` rather
   * than resetting to `initial`. Pass `disposable` if the returned `Event` is exposed publicly.
   */
  export function reduce<I, O>(
    event: Event<I>,
    merge: (last: O | undefined, event: I) => O,
    initial?: O,
    disposable?: DisposableStore
  ): Event<O> {
    let output: O | undefined = initial;

    return map<I, O>(
      event,
      (e) => {
        output = merge(output, e);
        return output;
      },
      disposable
    );
  }

  /**
   * Suppresses consecutive duplicate payloads according to `equals` (defaults to `===`), emitting
   * only on the very first event and whenever a subsequent event differs from the previously emitted one.
   *
   * Useful when merging multiple upstream events (via {@link any}) that might redundantly announce
   * the same state transition back-to-back.
   *
   * Caveat: Like {@link reduce}, the cached previous value is shared across listeners of the returned
   * `Event` and persists across unsubscribe/resubscribe cycles on the same latched `Event`. Pass
   * `disposable` whenever exposing the returned `Event` publicly.
   *
   * @example
   * ```ts
   * const onDidChangeFocus = Event.latch(Event.any(onFocusIn, onFocusOut), Object.is, this._store);
   * ```
   */
  export function latch<T>(
    event: Event<T>,
    equals: (a: T, b: T) => boolean = (a, b) => a === b,
    disposable?: DisposableStore
  ): Event<T> {
    let firstCall = true;
    let cache: T;

    return filter(
      event,
      (value) => {
        const shouldEmit = firstCall || !equals(value, cache);
        firstCall = false;
        cache = value;
        return shouldEmit;
      },
      disposable
    );
  }

  /**
   * Partitions an event of a union type into a tuple of two narrowed events using type guard `isT`.
   *
   * Pass `disposable` whenever either returned `Event` is exposed publicly.
   *
   * @example
   * ```ts
   * const [onSuccess, onFailure] = Event.split(
   *   job.onDidFinish,
   *   (res): res is JobSuccess => res.ok,
   *   this._store
   * );
   * ```
   */
  export function split<TInput, TNarrowed extends TInput>(
    event: Event<TInput>,
    isT: (e: TInput) => e is TNarrowed,
    disposable?: DisposableStore
  ): [Event<TNarrowed>, Event<Exclude<TInput, TNarrowed>>];
  export function split<T, U>(
    event: Event<T | U>,
    isT: (e: T | U) => e is T,
    disposable?: DisposableStore
  ): [Event<T>, Event<U>];
  export function split<T, U>(
    event: Event<T | U>,
    isT: (e: T | U) => e is T,
    disposable?: DisposableStore
  ): [Event<T>, Event<U>] {
    return [
      filter(event, isT, disposable),
      filter(event, (e) => !isT(e), disposable) as Event<U>,
    ];
  }

  /**
   * Bridges a Node.js-style `EventEmitter` (`on` / `removeListener`) into a lazy {@link Event}.
   *
   * The underlying `emitter.on(eventName, ...)` listener is attached only when the first subscriber
   * subscribes to the returned `Event`, and removed via `emitter.removeListener` as soon as the last
   * subscriber disposes its subscription.
   *
   * By default `project` forwards the first argument (`id => id`); provide a custom `project` when
   * the Node event emits multiple positional arguments that need to be packed into a single value `T`.
   */
  export function fromNodeEventEmitter<T>(
    emitter: NodeEventEmitter,
    eventName: string,
    project: (...args: any[]) => T = (id) => id
  ): Event<T> {
    const fn = (...args: unknown[]): void => result.fire(project(...args));
    const onFirstListenerAdd = (): unknown => emitter.on(eventName, fn);
    const onLastListenerRemove = (): unknown => emitter.removeListener(eventName, fn);
    const result = new Emitter<T>({
      onWillAddFirstListener: onFirstListenerAdd,
      onDidRemoveLastListener: onLastListenerRemove,
    });

    return result.event;
  }

  /**
   * Bridges a DOM `EventTarget` (`addEventListener` / `removeEventListener`) into a lazy {@link Event}.
   *
   * No DOM listener is registered until the first subscriber attaches, and the DOM listener is
   * automatically removed when the last subscriber disposes its subscription.
   *
   * @example
   * ```ts
   * const onPointerMove = Event.fromDOMEventEmitter(
   *   canvasElement,
   *   'pointermove',
   *   (e: PointerEvent) => ({ x: e.clientX, y: e.clientY })
   * );
   * ```
   */
  export function fromDOMEventEmitter<T>(
    emitter: DOMEventEmitter,
    eventName: string,
    project: (...args: any[]) => T = (id) => id
  ): Event<T> {
    const fn = (...args: unknown[]): void => result.fire(project(...args));
    const onFirstListenerAdd = (): void => emitter.addEventListener(eventName, fn);
    const onLastListenerRemove = (): void => emitter.removeEventListener(eventName, fn);
    const result = new Emitter<T>({
      onWillAddFirstListener: onFirstListenerAdd,
      onDidRemoveLastListener: onLastListenerRemove,
    });

    return result.event;
  }

  /**
   * Returns a `Promise` that resolves with the payload of the next emission of `event`.
   *
   * Lifecycle & caveats:
   * - Subscribes via {@link once}, so the listener automatically detaches as soon as `event` fires.
   * - Pass `disposables` (a `DisposableStore` or `IDisposable[]`) to avoid leaking the subscription
   *   if the surrounding owner is disposed before `event` ever fires. Once the promise resolves, the
   *   internal listener is automatically removed from `disposables` so long-lived stores do not
   *   accumulate resolved handles.
   * - If `disposables` is disposed before `event` fires, the listener is detached and the returned
   *   `Promise` remains permanently pending (matching standard disposal semantics without throwing an
   *   unhandled rejection).
   */
  export function toPromise<T>(
    event: Event<T>,
    disposables?: IDisposable[] | DisposableStore
  ): Promise<T> {
    let listener!: IDisposable;
    const promise = new Promise<T>((resolve) => {
      listener = once(event)(resolve);
      addAndReturnDisposable(listener, disposables);
    });

    if (disposables) {
      void promise.finally(() => {
        if (Array.isArray(disposables)) {
          const index = disposables.indexOf(listener);
          if (index !== -1) {
            disposables.splice(index, 1);
          }
          listener.dispose();
        } else {
          disposables.delete(listener);
        }
      });
    }

    return promise;
  }

  /**
   * Subscribes to `from` and forwards every emission straight into `to.fire(...)`, returning the
   * subscription {@link IDisposable}.
   *
   * Compare with `Relay`:
   * - Use `Event.forward(from, to)` for a fixed one-line pipe (or to pipe multiple sources into one
   *   `Emitter` you already own).
   * - Use `Relay` when you need a dedicated repluggable pipe whose single upstream `input` swaps
   *   dynamically over time and lazily unhooks when downstream has zero listeners.
   */
  export function forward<T>(from: Event<T>, to: Emitter<T>): IDisposable {
    return from((e) => to.fire(e));
  }

  /**
   * Invokes `handler` synchronously once right now (with `initial`, or `undefined` when omitted) and
   * subscribes `handler` to all subsequent emissions of `event`.
   *
   * Eliminates a common initialization bug where UI or derived state subscribes to `onDidChange` but
   * forgets to perform the initial sync—or duplicates the sync logic in two places.
   *
   * @example
   * ```ts
   * // Immediately renders current theme, then re-renders on every theme change:
   * this._register(
   *   Event.runAndSubscribe(
   *     themeService.onDidChangeTheme,
   *     (theme) => this.applyTheme(theme),
   *     themeService.getTheme()
   *   )
   * );
   * ```
   */
  export function runAndSubscribe<T>(
    event: Event<T>,
    handler: (e: T) => unknown,
    initial: T
  ): IDisposable;
  export function runAndSubscribe<T>(
    event: Event<T>,
    handler: (e: T | undefined) => unknown
  ): IDisposable;
  export function runAndSubscribe<T>(
    event: Event<T>,
    handler: (e: T | undefined) => unknown,
    initial?: T
  ): IDisposable {
    handler(initial);
    return event((e) => handler(e));
  }

  /**
   * Coalesces rapid emissions of `event` over an idle window of `delay` ms (or a single microtask
   * turn when `delay` is {@link MicrotaskDelay}), folding intermediate payloads with `merge`.
   *
   * Compare with related utilities:
   * - **`Event.debounce` vs `DebounceEmitter`**: `Event.debounce` wraps a read-only `Event` on the
   *   consumer side (and detaches from upstream when unobserved); `DebounceEmitter` debounces at the
   *   source before any subscriber sees the event.
   * - **`Event.debounce` vs `Event.throttle`**: `debounce` resets its timer on every incoming event
   *   and waits for silence before firing (unless `leading` is `true`); `throttle` guarantees periodic
   *   progress at fixed `delay` intervals during continuous bursts.
   *
   * Parameters & edge cases:
   * - `leading = false`: When `true`, the first event in a burst fires synchronously right away;
   *   subsequent events within the burst are merged and fired once after silence (if at least one
   *   more event arrived after the leading one).
   * - `flushOnListenerRemove = false`: When `true`, removing a listener while debounced events are
   *   still pending flushes the accumulated value synchronously before the listener is detached so
   *   final updates are not silently dropped on teardown.
   * - Pass `disposable` whenever the returned `Event` is exposed publicly.
   *
   * @example
   * ```ts
   * const onDidStopTyping = Event.debounce(
   *   editor.onDidChangeText,
   *   (_prev, latest) => latest,
   *   250,
   *   false,
   *   false,
   *   this._store
   * );
   * ```
   */
  export function debounce<T>(
    event: Event<T>,
    merge: (last: T | undefined, event: T) => T,
    delay?: number | typeof MicrotaskDelay,
    leading?: boolean,
    flushOnListenerRemove?: boolean,
    disposable?: DisposableStore
  ): Event<T>;
  export function debounce<I, O>(
    event: Event<I>,
    merge: (last: O | undefined, event: I) => O,
    delay?: number | typeof MicrotaskDelay,
    leading?: boolean,
    flushOnListenerRemove?: boolean,
    disposable?: DisposableStore
  ): Event<O>;
  export function debounce<I, O>(
    event: Event<I>,
    merge: (last: O | undefined, event: I) => O,
    delay: number | typeof MicrotaskDelay = 100,
    leading = false,
    flushOnListenerRemove = false,
    disposable?: DisposableStore
  ): Event<O> {
    return createDebouncedEvent(event, merge, delay, leading, flushOnListenerRemove, disposable);
  }

  /**
   * Coalesces synchronous bursts of `event` into a single `Event<void>` emission scheduled on the
   * next macrotask (`setTimeout(..., 0)`).
   *
   * Useful for deferring non-critical UI refreshes so they do not block latency-sensitive input paths,
   * while converting payloads to `void` so callers read fresh authoritative state instead of acting on
   * potentially stale event payloads.
   *
   * Note: Unlike {@link debounce}'s default, `flushOnListenerRemove` defaults to `true` here so
   * pending notifications are flushed before a subscriber unsubscribes unless explicitly disabled.
   * Pass `disposable` whenever exposing the returned `Event` publicly.
   */
  export function defer(
    event: Event<unknown>,
    flushOnListenerRemove?: boolean,
    disposable?: DisposableStore
  ): Event<void> {
    return createDebouncedEvent<unknown, void>(
      event,
      () => undefined,
      0,
      false,
      flushOnListenerRemove ?? true,
      disposable
    );
  }

  /**
   * Batches all emissions of `event` occurring within `delay` ms (default `0`, or {@link MicrotaskDelay})
   * into an ordered `T[]` array and emits the batch once.
   *
   * `flushOnListenerRemove` defaults to `true` so buffered items are not silently lost when a
   * listener detaches before the timer fires. Pass `disposable` whenever exposing the returned
   * `Event` publicly.
   *
   * @example
   * ```ts
   * const onDidBatchRecords = Event.accumulate(store.onDidMutateId, MicrotaskDelay, true, this._store);
   * ```
   */
  export function accumulate<T>(
    event: Event<T>,
    delay: number | typeof MicrotaskDelay = 0,
    flushOnListenerRemove?: boolean,
    disposable?: DisposableStore
  ): Event<T[]> {
    return createDebouncedEvent<T, T[]>(
      event,
      (last, e) => {
        if (!last) {
          return [e];
        }
        last.push(e);
        return last;
      },
      delay,
      false,
      flushOnListenerRemove ?? true,
      disposable
    );
  }

  /**
   * Rate-limits `event` so it fires at most once per `delay` window (or microtask window when `delay`
   * is {@link MicrotaskDelay}), merging intermediate payloads via `merge`.
   *
   * Unlike {@link debounce}—which postpones emission indefinitely during a continuous stream—`throttle`
   * guarantees bounded latency:
   * - When `leading = true` (default), the first event in an idle state fires immediately.
   * - Any additional events arriving before the window expires are folded via `merge` and, when
   *   `trailing = true` (default), emitted once at the end of the window.
   *
   * Pass `disposable` whenever exposing the returned `Event` publicly.
   *
   * @example
   * ```ts
   * const onPointerSampled = Event.throttle(
   *   onPointerMove,
   *   (_prev, latest) => latest,
   *   16,
   *   true,
   *   true,
   *   this._store
   * );
   * ```
   */
  export function throttle<T>(
    event: Event<T>,
    merge: (last: T | undefined, event: T) => T,
    delay?: number | typeof MicrotaskDelay,
    leading?: boolean,
    trailing?: boolean,
    disposable?: DisposableStore
  ): Event<T>;
  export function throttle<I, O>(
    event: Event<I>,
    merge: (last: O | undefined, event: I) => O,
    delay?: number | typeof MicrotaskDelay,
    leading?: boolean,
    trailing?: boolean,
    disposable?: DisposableStore
  ): Event<O>;
  export function throttle<I, O>(
    event: Event<I>,
    merge: (last: O | undefined, event: I) => O,
    delay: number | typeof MicrotaskDelay = 100,
    leading = true,
    trailing = true,
    disposable?: DisposableStore
  ): Event<O> {
    return createThrottledEvent(event, merge, delay, leading, trailing, disposable);
  }

  /**
   * Eagerly subscribes to `event` right away and records every emission into an internal queue until
   * the first downstream listener subscribes, at which point all queued emissions are replayed in
   * order and the buffer switches to direct pass-through.
   *
   * Compare with `EventBufferer` and `PauseableEmitter`:
   * - `Event.buffer` solves **startup races** where a producer may emit before late-initializing
   *   consumers have had a chance to subscribe.
   * - `EventBufferer` / `PauseableEmitter` temporarily hold back delivery *during* a synchronous
   *   batch or paused phase when subscribers are already attached.
   *
   * Parameters & caveats:
   * - Because `Event.buffer` attaches to `event` **immediately** on creation (even with zero
   *   downstream listeners), you **must** pass `disposable` if there is any chance a listener is
   *   never attached—otherwise the upstream subscription stays alive forever.
   * - `flushAfterTimeout = false`: When `false`, queued items replay synchronously to the very first
   *   listener inside its subscription call (so a *second* listener subscribing on the next line
   *   misses the replay). Set `flushAfterTimeout = true` to replay on `setTimeout(..., 0)` so all
   *   listeners registered in the same synchronous setup block receive the buffered events.
   * - `initialBuffer`: Optional pre-seeded items replayed ahead of newly captured emissions (copied on entry).
   *
   * @example
   * ```ts
   * // Buffer startup messages; flush on next tick so multiple views registered together all receive them:
   * this.onDidReceiveInitMessage = Event.buffer(channel.onMessage, true, [], this._store);
   * ```
   */
  export function buffer<T>(
    event: Event<T>,
    flushAfterTimeout = false,
    initialBuffer: readonly T[] = [],
    disposable?: DisposableStore
  ): Event<T> {
    return createBufferedEvent(event, flushAfterTimeout, initialBuffer, disposable);
  }
}

export type DOMEventEmitter = Event.DOMEventEmitter;
export type NodeEventEmitter = Event.NodeEventEmitter;
