import { Emitter } from '@llvkagami/event';
import { DisposableStore } from '@llvkagami/lifecycle';
import { describe, expect, it, vi } from 'vitest';
import {
  ComputedValue,
  FromEventValue,
  Reaction,
  RESET_VALUE,
  Transaction,
  WritableValue,
} from '../src/index.js';

describe('traceChanges diagnostic logging (D1–D3) and owner naming', () => {
  it('[D3] logs which ancestor WritableValues and ComputedValues caused recomputation or manual run', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const a = new WritableValue(1, { name: 'a' });
    const double = new ComputedValue((reader) => a.read(reader) * 2, { name: 'double' });
    const quadruple = new ComputedValue(
      (reader) => {
        reader.traceChanges();
        return double.read(reader) * 2;
      },
      { name: 'quadruple' }
    );

    const sub = Reaction.autorun(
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

  it('derives OwnerClass.fieldName lazily from owner without repeating field name strings', () => {
    class CameraModel {
      public readonly zoom: WritableValue<number>;
      public constructor() {
        this.zoom = new WritableValue(1, { owner: this });
      }
    }

    const model = new CameraModel();
    expect(model.zoom.getName()).toBe('CameraModel.zoom');
  });
});

describe('@llvkagami/event and @llvkagami/lifecycle bridges', () => {
  it('FromEventValue subscribes only while observed, refreshes when unobserved, tracks diffs, and rolls back', () => {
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

    expect(listenerCount).toBe(0);
    expect(value.get()).toBe(1);

    // Unobserved refresh computes diff via computeDiff
    const epoch0 = value.getLastChangedEpoch();
    currentExternal = 4;
    expect(value.get()).toBe(4);
    expect(listenerCount).toBe(0);
    expect(value.getDiffSince(epoch0)).toEqual([3]);

    // Observed subscription uses getDiff directly from event payload
    const seen: number[] = [];
    const sub1 = Reaction.autorun((reader) => {
      seen.push(value.read(reader));
    });
    const sub2 = Reaction.autorun((reader) => {
      value.read(reader);
    });
    expect(listenerCount).toBe(1);
    expect(seen).toEqual([4]);

    const epoch1 = value.getLastChangedEpoch();
    emitter.fire(5);
    expect(seen).toEqual([4, 9]);
    expect(value.getDiffSince(epoch1)).toEqual([5]);

    // Aborted transaction restores FromEventValue and clears its history
    const tx = new Transaction();
    try {
      emitter.fire(10);
      expect(value.get()).toBe(19);
      tx.abort();
    } finally {
      tx.dispose();
    }
    currentExternal = 9;
    expect(value.get()).toBe(9);
    expect(value.getDiffSince(epoch1)).toEqual(RESET_VALUE);

    // Unsubscribing all reactions detaches from the Emitter
    sub1.dispose();
    expect(listenerCount).toBe(1);
    sub2.dispose();
    expect(listenerCount).toBe(0);

    value.dispose();
    emitter.dispose();
  });

  it('onDidChange, toEvent, and toEventLight emit only committed distinct changes and detach cleanly', () => {
    const source = new WritableValue(10);
    const store = new DisposableStore();
    const values: number[] = [];
    let lightFires = 0;

    const sharedEvent = source.toEvent(store);
    const subShared = sharedEvent((v) => values.push(v));
    const subDefault = source.onDidChange((v) => values.push(v * 10));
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
    const tx = new Transaction();
    try {
      source.set(99);
      tx.abort();
    } finally {
      tx.dispose();
    }
    expect(values).toEqual([12, 120]);
    expect(lightFires).toBe(1);

    subShared.dispose();
    subDefault.dispose();
    subLight.dispose();
    expect(source._children.isEmpty()).toBe(true);

    store.dispose();
  });

  it('keepObserved and recomputeInitiallyAndOnChange tie observation lifetime to DisposableStore', () => {
    const a = new WritableValue(2);
    const doubled = new ComputedValue((reader) => a.read(reader) * 2);
    const store = new DisposableStore();

    expect(doubled.isActivelyListening()).toBe(false);
    doubled.keepObserved(store);
    expect(doubled.isActivelyListening()).toBe(true);

    const observedValues: number[] = [];
    doubled.recomputeInitiallyAndOnChange(store, (val) => observedValues.push(val));
    expect(observedValues).toEqual([4]);

    a.set(5);
    expect(observedValues).toEqual([4, 10]);

    store.dispose();
    expect(doubled.isActivelyListening()).toBe(false);
    a.set(7);
    expect(observedValues).toEqual([4, 10]);
  });
});
