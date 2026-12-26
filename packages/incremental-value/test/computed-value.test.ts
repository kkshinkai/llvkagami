import { describe, expect, it, vi } from 'vitest';
import {
  Autorun,
  ComputedValue,
  ConstantValue,
  IncrementalContext,
  WritableValue,
  type IIncrementalValue,
  type IReader,
} from '../src/index.js';

function getLastCheckedEpoch(derivation: ComputedValue<any>): number {
  return (derivation as any)._lastCheckedEpoch;
}

describe('ComputedValue (C)', () => {
  it('[C1] is lazy: compute does not run until the first get or read', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1, { name: 'a' });
    const double = vi.fn((reader: IReader) => a.read(reader) * 2);
    const derivation = new ComputedValue(context, double, { name: 'double' });

    expect(double).toHaveBeenCalledTimes(0);

    a.set(2);
    expect(double).toHaveBeenCalledTimes(0);

    expect(derivation.read(undefined)).toBe(4);
    expect(double).toHaveBeenCalledTimes(1);
  });

  it('[C2] recomputes only when a parent has changed', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    const double = vi.fn((reader: IReader) => a.read(reader) * 2);
    const derivation = new ComputedValue(context, double);
    const startRev = context.getRevision();

    expect(derivation.read(undefined)).toBe(2);
    expect(double).toHaveBeenCalledTimes(1);
    expect(derivation.getLastChangedRevision().equals(startRev)).toBe(true);

    expect(derivation.read(undefined)).toBe(2);
    expect(derivation.read(undefined)).toBe(2);
    expect(double).toHaveBeenCalledTimes(1);
    expect(derivation.getLastChangedRevision().equals(startRev)).toBe(true);

    a.set(2);
    const nextRev = context.getRevision();
    expect(nextRev.compareTo(startRev)).toBe(1);

    expect(double).toHaveBeenCalledTimes(1);
    expect(derivation.getLastChangedRevision().equals(startRev)).toBe(true);
    expect(derivation.read(undefined)).toBe(4);

    expect(double).toHaveBeenCalledTimes(2);
    expect(derivation.getLastChangedRevision().equals(nextRev)).toBe(true);

    const unrelated = new WritableValue(context, 1);
    unrelated.set(2);
    unrelated.set(3);

    expect(derivation.read(undefined)).toBe(4);
    expect(double).toHaveBeenCalledTimes(2);
    expect(derivation.getLastChangedRevision().equals(nextRev)).toBe(true);
  });

  it('[C2] updates lastCheckedEpoch without recomputing when epoch advances for unrelated reasons', () => {
    const context = new IncrementalContext();
    const startEpoch = context._epoch;
    const a = new WritableValue(context, 1);
    const double = vi.fn((reader: IReader) => a.read(reader) * 2);
    const derivation = new ComputedValue(context, double);

    derivation.read(undefined);
    expect(getLastCheckedEpoch(derivation)).toEqual(startEpoch);

    context._advanceEpoch();
    derivation.read(undefined);

    expect(getLastCheckedEpoch(derivation)).toBeGreaterThan(startEpoch);
    expect(double).toHaveBeenCalledTimes(1);
  });

  it('[C3] never recomputes if the first execution captured no parents', () => {
    const context = new IncrementalContext();
    const derive = vi.fn(() => 1);
    const startRev = context.getRevision();
    const derivation = new ComputedValue(context, derive);

    expect(derive).toHaveBeenCalledTimes(0);

    expect(derivation.read(undefined)).toBe(1);
    expect(derivation.read(undefined)).toBe(1);
    expect(derive).toHaveBeenCalledTimes(1);

    context._advanceEpoch();
    context._advanceEpoch();

    expect(derivation.read(undefined)).toBe(1);
    expect(derivation.read(undefined)).toBe(1);
    expect(derive).toHaveBeenCalledTimes(1);
    expect(derivation._parents.length).toBe(0);
    expect(derivation.getLastChangedRevision().equals(startRev)).toBe(true);
  });

  it('[C4] passes previousValue without leaking raw epoch numbers', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1, { name: 'a' });
    const calls: Array<{ readonly prev: unknown; readonly argCount: number }> = [];
    const derivation = new ComputedValue(context, function computeDouble(reader, prev) {
      calls.push({ prev, argCount: arguments.length });
      return a.read(reader) * 2;
    });

    expect(derivation.getName()).toBe('computeDouble');
    expect(derivation.read(undefined)).toBe(2);
    expect(ComputedValue.isUninitialized(calls[0].prev)).toBe(true);
    expect(calls[0].argCount).toBe(2);

    a.set(2);

    expect(derivation.read(undefined)).toBe(4);
    expect(ComputedValue.isUninitialized(calls[1].prev)).toBe(false);
    expect(calls[1].prev).toBe(2);
    expect(calls[1].argCount).toBe(2);
  });

  it('[C5] keeps previous value reference and revision when recomputation yields an equal value', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1.2, { name: 'a' });
    const floored = new ComputedValue(
      context,
      (reader) => ({ v: Math.floor(a.read(reader)) }),
      {
        name: 'floored',
        isEqual: (left, right) => left.v === right.v,
      }
    );

    const firstObj = floored.read(undefined);
    expect(firstObj).toEqual({ v: 1 });
    const changedRev = floored.getLastChangedRevision();

    a.set(1.9);

    expect(floored.read(undefined)).toBe(firstObj);
    expect(floored.getLastChangedRevision().equals(changedRev)).toBe(true);

    a.set(2.3);

    expect(floored.read(undefined)).toEqual({ v: 2 });
    expect(floored.getLastChangedRevision().compareTo(changedRev)).toBe(1);
  });

  it('[C5] never invokes isEqual for the first computation', () => {
    const context = new IncrementalContext();
    const isEqual = vi.fn((left: number, right: number) => left === right);

    const a = new WritableValue(context, 1, { name: 'a' });
    const b = new ComputedValue(context, (reader) => a.read(reader) * 2, { name: 'b', isEqual });

    expect(b.read(undefined)).toBe(2);
    expect(isEqual).not.toHaveBeenCalled();
    expect(b.read(undefined)).toBe(2);
    expect(isEqual).not.toHaveBeenCalled();

    a.set(2);

    expect(b.read(undefined)).toBe(4);
    expect(isEqual).toHaveBeenCalledTimes(1);
    expect(b.read(undefined)).toBe(4);
    expect(isEqual).toHaveBeenCalledTimes(1);
  });

  it('[C6] stops propagation early in chains when an intermediate value does not change', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1.2, { name: 'a' });
    const floored = new ComputedValue(context, (reader) => Math.floor(a.read(reader)), {
      name: 'floored',
    });
    const tens = vi.fn((reader: IReader) => floored.read(reader) * 10);
    const derivation = new ComputedValue(context, tens, { name: 'tens' });

    expect(derivation.read(undefined)).toBe(10);
    expect(tens).toHaveBeenCalledTimes(1);

    a.set(1.5);
    expect(derivation.read(undefined)).toBe(10);
    expect(tens).toHaveBeenCalledTimes(1);

    a.set(2.5);
    expect(derivation.read(undefined)).toBe(20);
    expect(tens).toHaveBeenCalledTimes(2);
  });

  it('[C7] isActivelyListening() is true exactly when something is listening downstream', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1, { name: 'a' });
    const c = new ComputedValue(context, (reader) => a.read(reader), { name: 'c' });

    expect(c.isActivelyListening()).toBe(false);

    c.read(undefined);
    expect(c.isActivelyListening()).toBe(false);

    const sub = new Autorun(context, (reader) => {
      c.read(reader);
    });
    expect(c.isActivelyListening()).toBe(true);

    sub.dispose();
    expect(c.isActivelyListening()).toBe(false);
  });

  it('supports map, flatten, and context-free ConstantValue combinators', () => {
    const context = new IncrementalContext();
    const left = new WritableValue(context, 10);
    const right = new ConstantValue(20, 'twenty');
    const active = new WritableValue<IIncrementalValue<number>>(context, left);

    const flattened = active.flatten();
    const mapped = flattened.map((value) => value + 5);

    expect(mapped.getContext()).toBe(context);
    expect(mapped.read(undefined)).toBe(15);

    left.set(12);
    expect(mapped.read(undefined)).toBe(17);

    active.set(right);
    expect(mapped.read(undefined)).toBe(25);
    expect(right.getName()).toBe('twenty');
    expect(right.getContext()).toBeUndefined();

    const mappedConst = right.map((v) => v * 2);
    expect(ConstantValue.is(mappedConst)).toBe(true);
    expect(mappedConst.read(undefined)).toBe(40);

    const wrappedConst = new ConstantValue<IIncrementalValue<number>>(left);
    expect(wrappedConst.flatten()).toBe(left);
  });
});
