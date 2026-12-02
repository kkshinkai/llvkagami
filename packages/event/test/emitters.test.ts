import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DebounceEmitter, MicrotaskEmitter, PauseableEmitter } from '../src/index.js';

describe('PauseableEmitter', () => {
  it('supports nested pause/resume, mid-flush re-pausing, and unobserved drop', () => {
    const emitter = new PauseableEmitter<number>();
    const received: number[] = [];

    // Unobserved while paused -> dropped rather than queued forever
    emitter.pause();
    emitter.fire(999);
    emitter.resume();

    emitter.event((n) => {
      received.push(n);
      if (n === 2) {
        emitter.pause();
      }
    });

    emitter.pause();
    emitter.pause();
    expect(emitter.isPaused).toBe(true);

    emitter.fire(1);
    emitter.fire(2);
    emitter.fire(3);

    emitter.resume();
    expect(emitter.isPaused).toBe(true);
    expect(received).toEqual([]);

    // Outer resume flushes 1 and 2, then listener re-pauses before 3
    emitter.resume();
    expect(emitter.isPaused).toBe(true);
    expect(received).toEqual([1, 2]);

    emitter.resume();
    expect(emitter.isPaused).toBe(false);
    expect(received).toEqual([1, 2, 3]);

    emitter.dispose();
  });

  it('merges queued events into one emission when merge is configured', () => {
    const emitter = new PauseableEmitter<number[]>({
      merge: (batches) => batches.flat(),
    });
    const received: number[][] = [];
    emitter.event((batch) => received.push(batch));

    emitter.pause();
    emitter.fire([1, 2]);
    emitter.fire([3]);
    emitter.resume();

    expect(received).toEqual([[1, 2, 3]]);
    emitter.dispose();
  });
});

describe('DebounceEmitter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('batches producer emissions within the delay window and cancels on dispose', () => {
    const emitter = new DebounceEmitter<number>({
      delay: 40,
      merge: (values) => values.reduce((a, b) => a + b, 0),
    });
    const out: number[] = [];
    emitter.event((v) => out.push(v));

    emitter.fire(2);
    emitter.fire(3);
    expect(out).toEqual([]);

    vi.advanceTimersByTime(40);
    expect(out).toEqual([5]);

    emitter.fire(10);
    emitter.dispose();
    vi.advanceTimersByTime(40);
    expect(out).toEqual([5]);
  });
});

describe('MicrotaskEmitter', () => {
  it('flushes queued events sequentially or merged in a microtask and clears on dispose', async () => {
    const sequential = new MicrotaskEmitter<string>();
    const seqOut: string[] = [];
    sequential.event((v) => seqOut.push(v));

    sequential.fire('a');
    sequential.fire('b');
    expect(seqOut).toEqual([]);

    await Promise.resolve();
    expect(seqOut).toEqual(['a', 'b']);

    const merged = new MicrotaskEmitter<string>({
      merge: (items) => items.join(','),
    });
    const mergedOut: string[] = [];
    merged.event((v) => mergedOut.push(v));

    merged.fire('x');
    merged.fire('y');
    await Promise.resolve();
    expect(mergedOut).toEqual(['x,y']);

    merged.fire('cancelled');
    merged.dispose();
    await Promise.resolve();
    expect(mergedOut).toEqual(['x,y']);

    sequential.dispose();
  });
});
