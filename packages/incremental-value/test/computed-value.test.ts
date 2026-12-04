import { describe, expect, it, vi } from 'vitest';
import { GLOBAL_START_EPOCH } from '../src/constants.js';
import {
  ComputedValue,
  ConstantValue,
  Reaction,
  Transaction,
  WritableValue,
  type IIncrementalValue,
  type IReader,
} from '../src/index.js';
import { advanceGlobalEpoch } from '../src/transaction.js';

function getLastCheckedEpoch(derivation: ComputedValue<any>): number {
  return (derivation as any)._lastCheckedEpoch;
}

describe('ComputedValue (C)', () => {
  it('[C1] is lazy: compute does not run until the first get or read', () => {
    const a = new WritableValue(1, { name: 'a' });
    const double = vi.fn((reader: IReader) => a.read(reader) * 2);
    const derivation = new ComputedValue(double, { name: 'double' });

    expect(double).toHaveBeenCalledTimes(0);

    a.set(2);
    expect(double).toHaveBeenCalledTimes(0);

    expect(derivation.get()).toBe(4);
    expect(double).toHaveBeenCalledTimes(1);
  });

  it('[C2] recomputes only when a parent has changed', () => {
    const a = new WritableValue(1);
    const double = vi.fn((reader: IReader) => a.read(reader) * 2);
    const derivation = new ComputedValue(double);
    const startEpoch = Transaction.getCurrentEpoch();

    expect(derivation.get()).toBe(2);
    expect(double).toHaveBeenCalledTimes(1);
    expect(derivation.getLastChangedEpoch()).toBe(startEpoch);

    expect(derivation.get()).toBe(2);
    expect(derivation.get()).toBe(2);
    expect(double).toHaveBeenCalledTimes(1);
    expect(derivation.getLastChangedEpoch()).toBe(startEpoch);

    a.set(2);
    const nextEpoch = Transaction.getCurrentEpoch();
    expect(nextEpoch > startEpoch).toBe(true);

    expect(double).toHaveBeenCalledTimes(1);
    expect(derivation.getLastChangedEpoch()).toBe(startEpoch);
    expect(derivation.get()).toBe(4);

    expect(double).toHaveBeenCalledTimes(2);
    expect(derivation.getLastChangedEpoch()).toBe(nextEpoch);

    const unrelated = new WritableValue(1);
    unrelated.set(2);
    unrelated.set(3);

    expect(derivation.get()).toBe(4);
    expect(double).toHaveBeenCalledTimes(2);
    expect(derivation.getLastChangedEpoch()).toBe(nextEpoch);
  });

  it('[C2] updates lastCheckedEpoch without recomputing when epoch advances for unrelated reasons', () => {
    const startEpoch = Transaction.getCurrentEpoch();
    const a = new WritableValue(1);
    const double = vi.fn((reader: IReader) => a.read(reader) * 2);
    const derivation = new ComputedValue(double);

    derivation.get();
    expect(getLastCheckedEpoch(derivation)).toEqual(startEpoch);

    advanceGlobalEpoch();
    derivation.get();

    expect(getLastCheckedEpoch(derivation)).toBeGreaterThan(startEpoch);
    expect(double).toHaveBeenCalledTimes(1);
  });

  it('[C3] never recomputes if the first execution captured no parents', () => {
    const derive = vi.fn(() => 1);
    const startEpoch = Transaction.getCurrentEpoch();
    const derivation = new ComputedValue(derive);

    expect(derive).toHaveBeenCalledTimes(0);

    expect(derivation.get()).toBe(1);
    expect(derivation.get()).toBe(1);
    expect(derive).toHaveBeenCalledTimes(1);

    advanceGlobalEpoch();
    advanceGlobalEpoch();

    expect(derivation.get()).toBe(1);
    expect(derivation.get()).toBe(1);
    expect(derive).toHaveBeenCalledTimes(1);
    expect(derivation._parents.length).toBe(0);
    expect(derivation.getLastChangedEpoch()).toBe(startEpoch);
  });

  it('[C4] passes previousValue and lastComputedEpoch to compute', () => {
    const a = new WritableValue(1, { name: 'a' });
    const calls: Array<[unknown, number]> = [];
    const derivation = new ComputedValue((reader, prev, lastComputedEpoch) => {
      calls.push([prev, lastComputedEpoch]);
      return a.read(reader) * 2;
    });

    expect(derivation.get()).toBe(2);
    expect(ComputedValue.isUninitialized(calls[0][0])).toBe(true);
    expect(calls[0][1]).toBe(GLOBAL_START_EPOCH);

    const firstComputedEpoch = Transaction.getCurrentEpoch();

    a.set(2);

    expect(derivation.get()).toBe(4);
    expect(ComputedValue.isUninitialized(calls[1][0])).toBe(false);
    expect(calls[1][0]).toBe(2);
    expect(calls[1][1]).toBe(firstComputedEpoch);
  });

  it('[C5] keeps previous value reference and epoch when recomputation yields an equal value', () => {
    const a = new WritableValue(1.2, { name: 'a' });
    const floored = new ComputedValue(
      (reader) => ({ v: Math.floor(a.read(reader)) }),
      {
        name: 'floored',
        isEqual: (left, right) => left.v === right.v,
      }
    );

    const firstObj = floored.get();
    expect(firstObj).toEqual({ v: 1 });
    const changedEpoch = floored.getLastChangedEpoch();

    a.set(1.9);

    expect(floored.get()).toBe(firstObj);
    expect(floored.getLastChangedEpoch()).toBe(changedEpoch);

    a.set(2.3);

    expect(floored.get()).toEqual({ v: 2 });
    expect(floored.getLastChangedEpoch()).toBeGreaterThan(changedEpoch);
  });

  it('[C5] never invokes isEqual for the first computation', () => {
    const isEqual = vi.fn((left: number, right: number) => left === right);

    const a = new WritableValue(1, { name: 'a' });
    const b = new ComputedValue((reader) => a.read(reader) * 2, { name: 'b', isEqual });

    expect(b.get()).toBe(2);
    expect(isEqual).not.toHaveBeenCalled();
    expect(b.get()).toBe(2);
    expect(isEqual).not.toHaveBeenCalled();

    a.set(2);

    expect(b.get()).toBe(4);
    expect(isEqual).toHaveBeenCalledTimes(1);
    expect(b.get()).toBe(4);
    expect(isEqual).toHaveBeenCalledTimes(1);
  });

  it('[C6] stops propagation early in chains when an intermediate value does not change', () => {
    const a = new WritableValue(1.2, { name: 'a' });
    const floored = new ComputedValue((reader) => Math.floor(a.read(reader)), { name: 'floored' });
    const tens = vi.fn((reader: IReader) => floored.read(reader) * 10);
    const derivation = new ComputedValue(tens, { name: 'tens' });

    expect(derivation.get()).toBe(10);
    expect(tens).toHaveBeenCalledTimes(1);

    a.set(1.5);
    expect(derivation.get()).toBe(10);
    expect(tens).toHaveBeenCalledTimes(1);

    a.set(2.5);
    expect(derivation.get()).toBe(20);
    expect(tens).toHaveBeenCalledTimes(2);
  });

  it('[C7] isActivelyListening() is true exactly when something is listening downstream', () => {
    const a = new WritableValue(1, { name: 'a' });
    const c = new ComputedValue((reader) => a.read(reader), { name: 'c' });

    expect(c.isActivelyListening()).toBe(false);

    c.get();
    expect(c.isActivelyListening()).toBe(false);

    const sub = Reaction.autorun((reader) => {
      c.read(reader);
    });
    expect(c.isActivelyListening()).toBe(true);

    sub.dispose();
    expect(c.isActivelyListening()).toBe(false);
  });

  it('supports map, flatten, and ConstantValue combinators', () => {
    const left = new WritableValue(10);
    const right = new ConstantValue(20, 'twenty');
    const active = new WritableValue<IIncrementalValue<number>>(left);

    const flattened = active.flatten();
    const mapped = flattened.map((value) => value + 5);

    expect(mapped.get()).toBe(15);

    left.set(12);
    expect(mapped.get()).toBe(17);

    active.set(right);
    expect(mapped.get()).toBe(25);
    expect(right.getName()).toBe('twenty');
  });
});
