import { DisposableStore } from '@llvkagami/lifecycle';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Emitter, Event, MicrotaskDelay } from '../src/index.js';

describe('Event timed and buffered combinators', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces with timers, leading edge, and flushOnListenerRemove', () => {
    const source = new Emitter<number>();
    const store = new DisposableStore();
    const debounced = Event.debounce(
      source.event,
      (prev = 0, cur) => prev + cur,
      50,
      false,
      true,
      store
    );

    const results: number[] = [];
    const sub = debounced((v) => results.push(v));

    source.fire(1);
    source.fire(2);
    vi.advanceTimersByTime(30);
    source.fire(3);
    expect(results).toEqual([]);

    vi.advanceTimersByTime(50);
    expect(results).toEqual([6]);

    // Pending value flushes synchronously on listener removal when flushOnListenerRemove is true
    source.fire(10);
    sub.dispose();
    expect(results).toEqual([6, 10]);

    // Leading edge mode
    const leadingEvents: number[] = [];
    const leadingDebounced = Event.debounce(
      source.event,
      (prev = 0, cur) => prev + cur,
      50,
      true,
      false,
      store
    );
    const leadSub = leadingDebounced((v) => leadingEvents.push(v));

    source.fire(5);
    expect(leadingEvents).toEqual([5]);
    vi.advanceTimersByTime(50);
    // Only 1 call in burst -> no duplicate trailing fire
    expect(leadingEvents).toEqual([5]);

    source.fire(5);
    source.fire(7);
    expect(leadingEvents).toEqual([5, 5]);
    vi.advanceTimersByTime(50);
    expect(leadingEvents).toEqual([5, 5, 7]);

    leadSub.dispose();
    store.dispose();
  });

  it('supports MicrotaskDelay in debounce and accumulate, plus defer', async () => {
    const source = new Emitter<string>();
    const store = new DisposableStore();

    const batches: string[][] = [];
    const accumulated = Event.accumulate(source.event, MicrotaskDelay, true, store);
    accumulated((batch) => batches.push(batch), undefined, store);

    let deferredCount = 0;
    const deferred = Event.defer(source.event, false, store);
    deferred(() => deferredCount++, undefined, store);

    source.fire('a');
    source.fire('b');
    expect(batches).toEqual([]);
    expect(deferredCount).toBe(0);

    await Promise.resolve();
    expect(batches).toEqual([['a', 'b']]);

    vi.advanceTimersByTime(0);
    expect(deferredCount).toBe(1);

    store.dispose();
  });

  it('throttles with timers and MicrotaskDelay', async () => {
    const source = new Emitter<number>();
    const store = new DisposableStore();
    const throttled = Event.throttle(
      source.event,
      (_prev, latest) => latest,
      100,
      true,
      true,
      store
    );

    const seen: number[] = [];
    const sub = throttled((v) => seen.push(v));

    source.fire(1); // leading immediate
    source.fire(2);
    source.fire(3);
    expect(seen).toEqual([1]);

    vi.advanceTimersByTime(100); // trailing emits latest (3)
    expect(seen).toEqual([1, 3]);

    sub.dispose();

    const microSeen: number[] = [];
    const microThrottled = Event.throttle(
      source.event,
      (_prev, latest) => latest,
      MicrotaskDelay,
      true,
      true,
      store
    );
    const microSub = microThrottled((v) => microSeen.push(v));

    source.fire(10);
    source.fire(20);
    expect(microSeen).toEqual([10]);

    await Promise.resolve();
    expect(microSeen).toEqual([10, 20]);

    microSub.dispose();
    store.dispose();
  });

  it('buffers startup emissions with synchronous and timeout-deferred replay', () => {
    const source = new Emitter<string>();
    const store = new DisposableStore();

    const syncBuffered = Event.buffer(source.event, false, ['seed'], store);
    source.fire('early-1');
    source.fire('early-2');

    const firstOut: string[] = [];
    const s1 = syncBuffered((v) => firstOut.push(v));
    expect(firstOut).toEqual(['seed', 'early-1', 'early-2']);

    source.fire('live');
    expect(firstOut).toEqual(['seed', 'early-1', 'early-2', 'live']);
    s1.dispose();

    // Deferred flush allows multiple listeners attached in the same turn to receive the replay
    const asyncBuffered = Event.buffer(source.event, true, [], store);
    source.fire('queued');

    const aOut: string[] = [];
    const bOut: string[] = [];
    asyncBuffered((v) => aOut.push(v), undefined, store);
    asyncBuffered((v) => bOut.push(v), undefined, store);

    expect(aOut).toEqual([]);
    vi.advanceTimersByTime(0);
    expect(aOut).toEqual(['queued']);
    expect(bOut).toEqual(['queued']);

    store.dispose();
  });
});
