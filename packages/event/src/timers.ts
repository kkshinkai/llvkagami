import { AbstractDisposable, DisposableStore, type IDisposable } from '@llvkagami/lifecycle';
import { Emitter } from './emitter.js';
import type { Event } from './event.js';

/**
 * Sentinel symbol passed as the `delay` argument to `Event.debounce`, `Event.throttle`, or
 * `Event.accumulate` to coalesce synchronous bursts via `queueMicrotask` instead of `setTimeout`.
 *
 * Use `MicrotaskDelay` when you want multiple synchronous mutations within the same JavaScript turn
 * to collapse into one emission *before* the browser yields to rendering or macrotasks.
 */
export const MicrotaskDelay: unique symbol = Symbol('MicrotaskDelay');

/**
 * Stateful implementation backing `Event.debounce` (`setTimeout` and `MicrotaskDelay` modes).
 *
 * @internal
 */
export function createDebouncedEvent<I, O>(
  event: Event<I>,
  merge: (last: O | undefined, event: I) => O,
  delay: number | typeof MicrotaskDelay = 100,
  leading = false,
  flushOnListenerRemove = false,
  disposable?: DisposableStore
): Event<O> {
  let subscription: IDisposable = AbstractDisposable.None;
  let output: O | undefined = undefined;
  let handle: ReturnType<typeof setTimeout> | null | undefined = undefined;
  let numDebouncedCalls = 0;
  let doFire: (() => void) | undefined;

  const emitter = new Emitter<O>({
    onWillAddFirstListener() {
      subscription = event((cur) => {
        numDebouncedCalls++;
        output = merge(output, cur);

        if (leading && !handle) {
          emitter.fire(output);
          output = undefined;
        }

        doFire = () => {
          const _output = output;
          output = undefined;
          handle = undefined;
          if (!leading || numDebouncedCalls > 1) {
            emitter.fire(_output!);
          }
          numDebouncedCalls = 0;
        };

        if (typeof delay === 'number') {
          if (handle) {
            clearTimeout(handle);
          }
          handle = setTimeout(doFire, delay);
        } else {
          if (handle === undefined) {
            handle = null;
            queueMicrotask(() => {
              doFire?.();
            });
          }
        }
      });
    },
    onWillRemoveListener() {
      if (flushOnListenerRemove && numDebouncedCalls > 0) {
        doFire?.();
      }
    },
    onDidRemoveLastListener() {
      if (handle) {
        clearTimeout(handle);
      }
      handle = undefined;
      output = undefined;
      numDebouncedCalls = 0;
      doFire = undefined;
      subscription.dispose();
    },
  });

  disposable?.add(emitter);

  return emitter.event;
}

/**
 * Stateful implementation backing `Event.throttle` (`setTimeout` and `MicrotaskDelay` modes).
 *
 * @internal
 */
export function createThrottledEvent<I, O>(
  event: Event<I>,
  merge: (last: O | undefined, event: I) => O,
  delay: number | typeof MicrotaskDelay = 100,
  leading = true,
  trailing = true,
  disposable?: DisposableStore
): Event<O> {
  let subscription: IDisposable = AbstractDisposable.None;
  let output: O | undefined = undefined;
  let handle: ReturnType<typeof setTimeout> | null | undefined = undefined;
  let numThrottledCalls = 0;

  const emitter = new Emitter<O>({
    onWillAddFirstListener() {
      subscription = event((cur) => {
        numThrottledCalls++;
        output = merge(output, cur);

        if (handle === undefined) {
          if (leading) {
            emitter.fire(output);
            output = undefined;
            numThrottledCalls = 0;
          }

          if (typeof delay === 'number') {
            handle = setTimeout(() => {
              if (trailing && numThrottledCalls > 0) {
                emitter.fire(output!);
              }
              output = undefined;
              handle = undefined;
              numThrottledCalls = 0;
            }, delay);
          } else {
            handle = null;
            queueMicrotask(() => {
              if (handle === null && trailing && numThrottledCalls > 0) {
                emitter.fire(output!);
              }
              output = undefined;
              handle = undefined;
              numThrottledCalls = 0;
            });
          }
        }
      });
    },
    onDidRemoveLastListener() {
      if (handle) {
        clearTimeout(handle);
      }
      handle = undefined;
      output = undefined;
      numThrottledCalls = 0;
      subscription.dispose();
    },
  });

  disposable?.add(emitter);

  return emitter.event;
}

/**
 * Stateful implementation backing `Event.buffer`.
 *
 * @internal
 */
export function createBufferedEvent<T>(
  event: Event<T>,
  flushAfterTimeout = false,
  initialBuffer: readonly T[] = [],
  disposable?: DisposableStore
): Event<T> {
  let buffered: T[] | null = initialBuffer.slice();

  let listener: IDisposable | null = event((e) => {
    if (buffered) {
      buffered.push(e);
    } else {
      emitter.fire(e);
    }
  });

  if (disposable) {
    disposable.add(listener);
  }

  const flush = (): void => {
    buffered?.forEach((e) => emitter.fire(e));
    buffered = null;
  };

  const emitter = new Emitter<T>({
    onWillAddFirstListener() {
      if (!listener) {
        listener = event((e) => emitter.fire(e));
        if (disposable) {
          disposable.add(listener);
        }
      }
    },
    onDidAddFirstListener() {
      if (buffered) {
        if (flushAfterTimeout) {
          setTimeout(flush, 0);
        } else {
          flush();
        }
      }
    },
    onDidRemoveLastListener() {
      if (listener) {
        listener.dispose();
      }
      listener = null;
    },
  });

  if (disposable) {
    disposable.add(emitter);
  }

  return emitter.event;
}
