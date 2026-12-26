import { Emitter } from '@llvkagami/event';
import { DisposableStore } from '@llvkagami/lifecycle';
import { describe, expect, it, vi } from 'vitest';
import {
  Autorun,
  ComputedValue,
  ConstantValue,
  FromEventValue,
  IncrementalContext,
  Reaction,
  RESET_VALUE,
  WritableValue,
} from '../src/index.js';

describe('traceChanges diagnostic logging (D1–D3) and naming', () => {
  it('[D3] logs which ancestor WritableValues and ComputedValues caused recomputation or manual run', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const context = new IncrementalContext();

    const a = new WritableValue(context, 1, { name: 'a' });
    const double = new ComputedValue(context, (reader) => a.read(reader) * 2, { name: 'double' });
    const quadruple = new ComputedValue(
      context,
      (reader) => {
        reader.traceChanges();
        return double.read(reader) * 2;
      },
      { name: 'quadruple' }
    );

    const sub = new Autorun(
      context,
      (reader) => {
        reader.traceChanges();
        quadruple.read(reader);
      },
      { name: 'watcher' }
    );

    expect(log).not.toHaveBeenCalled();

    a.set(2);

    expect(log).toHaveBeenCalledTimes(2);
    const allLogs = log.mock.calls.map((call) => String(call[0])).join('\n');
    expect(allLogs).toContain('ComputedValue(quadruple) is recomputing because:');
    expect(allLogs).toContain('ComputedValue(double) changed');
    expect(allLogs).toContain('WritableValue(a) changed');
    expect(allLogs).toContain('Reaction(watcher) is executing because:');

    sub.dispose();

    // Manual execution log
    log.mockClear();
    const manual = new Reaction(
      context,
      (reader) => {
        reader.traceChanges();
        a.read(reader);
      },
      { name: 'manual' }
    );
    manual.start();
    manual.stop();
    manual.start({ force: true });

    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('Reaction(manual) was executed manually.');

    manual.dispose();
    log.mockRestore();
  });

  it('uses explicit name or defaults cleanly without allocating debug wrappers', () => {
    const context = new IncrementalContext();
    const unnamedWritable = new WritableValue(context, 1);
    const namedWritable = new WritableValue(context, 1, { name: 'zoom' });
    const unnamedComputed = new ComputedValue(context, (reader) => unnamedWritable.read(reader));

    expect(unnamedWritable.getName()).toBe('WritableValue');
    expect(namedWritable.getName()).toBe('zoom');
    expect(unnamedComputed.getName()).toBe('ComputedValue');
  });
});

describe('@llvkagami/event and @llvkagami/lifecycle bridges', () => {
  it('FromEventValue subscribes only while observed, refreshes when unobserved, tracks diffs, and rolls back', () => {
    const context = new IncrementalContext();
    let listenerCount = 0;
    let currentExternal = 1;
    const emitter = new Emitter<number>({
      onWillAddFirstListener: () => {
        listenerCount++;
      },
      onDidRemoveLastListener: () => {
        listenerCount--;
      },
    });

    const value = new FromEventValue<number, number, number>(
      context,
      emitter.event,
      (delta) => {
        if (delta !== undefined) {
          currentExternal += delta;
        }
        return currentExternal;
      },
      {
        name: 'externalCounter',
        historyLength: 4,
        getDiff: (delta) => delta,
        computeDiff: (prev, next) => next - prev,
      }
    );

    expect(value.getContext()).toBe(context);
    expect(listenerCount).toBe(0);
    expect(value.read(undefined)).toBe(1);

    // Unobserved refresh computes diff via computeDiff
    const rev0 = value.getLastChangedRevision();
    currentExternal = 4;
    expect(value.read(undefined)).toBe(4);
    expect(listenerCount).toBe(0);
    expect(value.getDiffSince(rev0)).toEqual([3]);

    // Observed subscription uses getDiff directly from event payload
    const seen: number[] = [];
    const sub1 = new Autorun(context, (reader) => {
      seen.push(value.read(reader));
    });
    const sub2 = new Autorun(context, (reader) => {
      value.read(reader);
    });
    expect(listenerCount).toBe(1);
    expect(seen).toEqual([4]);

    const rev1 = value.getLastChangedRevision();
    emitter.fire(5);
    expect(seen).toEqual([4, 9]);
    expect(value.getDiffSince(rev1)).toEqual([5]);

    // Aborted transaction restores FromEventValue and clears its history
    const tx = context.beginTransaction();
    try {
      emitter.fire(10);
      expect(value.read(undefined)).toBe(19);
      tx.abort();
    } finally {
      tx.dispose();
    }
    currentExternal = 9;
    expect(value.read(undefined)).toBe(9);
    expect(value.getDiffSince(rev1)).toEqual(RESET_VALUE);

    // Unsubscribing all reactions detaches from the Emitter
    sub1.dispose();
    expect(listenerCount).toBe(1);
    sub2.dispose();
    expect(listenerCount).toBe(0);

    // Synchronizes unobserved external change when keepObserved attaches
    currentExternal = 25;
    const store = new DisposableStore();
    value.keepObserved(store);
    expect(listenerCount).toBe(1);
    expect(value.read(undefined)).toBe(25);
    store.dispose();
    expect(listenerCount).toBe(0);

    value.dispose();
    expect(value.isDisposed()).toBe(true);
    emitter.dispose();
  });

  it('toEvent and toEventLight emit only committed distinct changes and detach cleanly', () => {
    const context = new IncrementalContext();
    const source = new WritableValue(context, 10);
    const store = new DisposableStore();
    const values: number[] = [];
    let lightFires = 0;

    const sharedEvent = source.toEvent(store);
    const subShared1 = sharedEvent((v) => values.push(v));
    const subShared2 = sharedEvent((v) => values.push(v * 10));
    const subLight = source.toEventLight()(() => {
      lightFires++;
    });

    expect(source._children.isEmpty()).toBe(false);
    expect(values).toEqual([]);
    expect(lightFires).toBe(0);

    source.set(10);
    expect(values).toEqual([]);

    source.set(12);
    expect(values).toEqual([12, 120]);
    expect(lightFires).toBe(1);

    // Aborted transaction changing 12 -> 99 -> 12 must NOT emit a spurious event
    const tx = context.beginTransaction();
    try {
      source.set(99);
      tx.abort();
    } finally {
      tx.dispose();
    }
    expect(values).toEqual([12, 120]);
    expect(lightFires).toBe(1);

    subShared1.dispose();
    subShared2.dispose();
    subLight.dispose();
    expect(source._children.isEmpty()).toBe(true);

    store.dispose();
  });

  it('keepObserved keeps caches and subscriptions live lazily without serving stale values after unobserved writes', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 2);
    let computeCount = 0;
    const doubled = new ComputedValue(context, (reader) => {
      computeCount++;
      return a.read(reader) * 2;
    });
    const store = new DisposableStore();

    // Attaching keepObserved before first evaluation stays lazy.
    expect(doubled.isActivelyListening()).toBe(false);
    const keepSub = doubled.keepObserved();
    expect(doubled.isActivelyListening()).toBe(true);
    expect(computeCount).toBe(0);
    expect(doubled.read(undefined)).toBe(4);
    expect(computeCount).toBe(1);
    keepSub.dispose();
    expect(doubled.isActivelyListening()).toBe(false);

    // Mutate `a` while `doubled` is unobserved, then re-attach `keepObserved`: next `get()` must not be stale!
    a.set(3);
    doubled.keepObserved(store);
    expect(doubled.isActivelyListening()).toBe(true);
    expect(computeCount).toBe(1);
    expect(doubled.read(undefined)).toBe(6);
    expect(computeCount).toBe(2);

    const observedValues: number[] = [];
    doubled.recomputeInitiallyAndOnChange(store, (val) => observedValues.push(val));
    expect(observedValues).toEqual([6]);

    a.set(5);
    expect(observedValues).toEqual([6, 10]);

    store.dispose();
    expect(doubled.isActivelyListening()).toBe(false);
    a.set(7);
    expect(observedValues).toEqual([6, 10]);

    // ConstantValue bridges allocate no reactions or emitters.
    const constant = new ConstantValue(42);
    const constStore = new DisposableStore();
    const constSeen: number[] = [];
    constant.keepObserved(constStore);
    constant.recomputeInitiallyAndOnChange(constStore, (v) => constSeen.push(v));
    expect(constSeen).toEqual([42]);
    constStore.dispose();
  });
});
