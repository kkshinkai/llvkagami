import type { IDisposable } from '@llvkagami/lifecycle';
import { describe, expect, it, vi } from 'vitest';
import {
  Autorun,
  ComputedValue,
  DisposableWritableValue,
  EqualityComparer,
  IncrementalContext,
  WritableValue,
  type IEquatable,
} from '../src/index.js';

describe('the revision clock (EP)', () => {
  it('[EP1] is shared by all WritableValues within the same IncrementalContext', () => {
    const context = new IncrementalContext();
    const startRev = context.getRevision();
    const a = new WritableValue(context, 1, { name: 'a' });
    const b = new WritableValue(context, 1, { name: 'b' });

    a.set(2);
    const rev1 = context.getRevision();
    expect(rev1.compareTo(startRev)).toBe(1);
    expect(context._epoch - startRev._epoch).toBe(1);

    b.set(2);
    const rev2 = context.getRevision();
    expect(rev2.compareTo(rev1)).toBe(1);
    expect(context._epoch - startRev._epoch).toBe(2);
  });

  it('[EP2] does not advance when values are created', () => {
    const context = new IncrementalContext();
    const startRev = context.getRevision();
    new WritableValue(context, 3, { name: 'a' });
    new ComputedValue(context, () => 1, { name: 'c' });
    expect(context.getRevision().equals(startRev)).toBe(true);
  });

  it('[EP3] advances by exactly one when a WritableValue is set to a new value', () => {
    const context = new IncrementalContext();
    const startEpoch = context._epoch;
    const a = new WritableValue(context, 3, { name: 'a' });
    a.set(4);
    expect(context._epoch).toBe(startEpoch + 1);
  });

  it('[EP4] does not advance when a WritableValue is set to an equal value', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 3, { name: 'a' });
    const startRev = context.getRevision();
    a.set(3);
    expect(context.getRevision().equals(startRev)).toBe(true);
  });

  it('[EP5] records getLastChangedRevision() when the value changes', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1, { name: 'a' });

    a.set(2);
    const changedRev = context.getRevision();
    expect(a.getLastChangedRevision().equals(changedRev)).toBe(true);

    const b = new WritableValue(context, 1, { name: 'b' });
    b.set(2);
    expect(a.getLastChangedRevision().equals(changedRev)).toBe(true);
  });
});

describe('equality (EQ)', () => {
  it('[EQ1] treats === and Object.is values as equal by default', () => {
    const context = new IncrementalContext();
    const value = { hello: true };
    const a = new WritableValue(context, value, { name: 'a' });
    const startRev = context.getRevision();

    a.set(value);
    expect(context.getRevision().equals(startRev)).toBe(true);

    const n = new WritableValue(context, NaN, { name: 'n' });
    n.set(NaN);
    expect(context.getRevision().equals(startRev)).toBe(true);
  });

  it('[EQ1] does not implicitly invoke .equals() unless EqualityComparer.forEquatable is configured', () => {
    class Box implements IEquatable<Box> {
      public readonly value: number;
      public constructor(value: number) {
        this.value = value;
      }
      public equals(other: Box): boolean {
        return other.value === this.value;
      }
    }

    const context = new IncrementalContext();
    const original = new Box(1);
    const defaultBox = new WritableValue(context, original, { name: 'defaultBox' });
    const replacementSameValue = new Box(1);
    defaultBox.set(replacementSameValue);
    expect(defaultBox.read(undefined)).toBe(replacementSameValue);

    const equatableBox = new WritableValue(context, original, {
      name: 'equatableBox',
      isEqual: EqualityComparer.forEquatable(),
    });
    equatableBox.set(new Box(1));
    expect(equatableBox.read(undefined)).toBe(original);

    const different = new Box(2);
    equatableBox.set(different);
    expect(equatableBox.read(undefined)).toBe(different);
  });

  it('[EQ2] supports EqualityComparer.forNullable for nullable equatable values', () => {
    class Box implements IEquatable<Box> {
      public readonly value: number;
      public constructor(value: number) {
        this.value = value;
      }
      public equals(other: Box): boolean {
        return other.value === this.value;
      }
    }

    const context = new IncrementalContext();
    const initial = new Box(1);
    const a = new WritableValue<Box | null>(context, initial, {
      name: 'a',
      isEqual: EqualityComparer.forNullable(EqualityComparer.forEquatable()),
    });

    a.set(new Box(1));
    expect(a.read(undefined)).toBe(initial);

    a.set(null);
    expect(a.read(undefined)).toBeNull();
  });

  it('[EQ3] uses custom isEqual instead of default equality when provided', () => {
    const context = new IncrementalContext();
    const foo = { hello: true };
    const bar = { hello: true };

    const a = new WritableValue(context, foo, { name: 'a' });
    a.set(bar);
    expect(a.read(undefined)).toBe(bar);

    const b = new WritableValue(context, foo, {
      name: 'b',
      isEqual: (left, right) => left.hello === right.hello,
    });
    b.set(bar);
    expect(b.read(undefined)).toBe(foo);
  });

  it('[EQ4] makes setting an equal value a complete no-op', () => {
    const context = new IncrementalContext();
    const initial = { x: 1 };
    const a = new WritableValue<typeof initial, string>(context, initial, {
      name: 'a',
      isEqual: (left, right) => left.x === right.x,
      historyLength: 5,
      computeDiff: () => 'diff',
    });

    const effect = vi.fn((reader) => {
      a.read(reader);
    });
    const sub = new Autorun(context, effect, { name: 'r' });
    expect(effect).toHaveBeenCalledTimes(1);

    const startRev = context.getRevision();
    const lastChanged = a.getLastChangedRevision();

    a.set({ x: 1 });

    expect(context.getRevision().equals(startRev)).toBe(true);
    expect(a.getLastChangedRevision().equals(lastChanged)).toBe(true);
    expect(a.read(undefined)).toBe(initial);
    expect(a.getDiffSince(startRev)).toEqual([]);
    expect(effect).toHaveBeenCalledTimes(1);

    sub.dispose();
  });
});

describe('WritableValue (A)', () => {
  it('[A1] contains initial data', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    expect(a.read(undefined)).toBe(1);
    expect(a.getContext()).toBe(context);
  });

  it('[A2] updates with set', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    a.set(2);
    expect(a.read(undefined)).toBe(2);
  });

  it('[A3] set returns the value after the call', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    expect(a.set(2)).toBe(2);
    expect(a.set(2)).toBe(2);
  });

  it('[A4] update(fn) sets the value to fn(currentValue)', () => {
    const context = new IncrementalContext();
    const startEpoch = context._epoch;
    const a = new WritableValue(context, 1);

    a.update((value) => value + 1);

    expect(a.read(undefined)).toBe(2);
    expect(context._epoch).toBe(startEpoch + 1);
  });

  it('[A5] read(undefined) returns the value without capturing a dependency', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1, { name: 'a' });
    const effect = vi.fn(() => {
      expect(a.read(undefined)).toBe(1);
    });
    const sub = new Autorun(context, effect, { name: 'r' });

    expect(effect).toHaveBeenCalledTimes(1);

    a.set(2);

    expect(effect).toHaveBeenCalledTimes(1);
    sub.dispose();
  });

  it('[A6] instances are independent of each other', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1, { name: 'a' });
    const b = new WritableValue(context, 10, { name: 'b' });

    a.set(2);

    expect(b.read(undefined)).toBe(10);
    expect(b.getLastChangedRevision().compareTo(a.getLastChangedRevision())).toBe(-1);
  });
});

describe('DisposableWritableValue', () => {
  it('disposes replaced values and disposes the active value on container dispose', () => {
    class Resource implements IDisposable {
      public disposedCount = 0;
      public dispose(): void {
        this.disposedCount++;
      }
    }

    const context = new IncrementalContext();
    const first = new Resource();
    const second = new Resource();
    const cell = new DisposableWritableValue<Resource | undefined>(context, first);

    cell.set(first);
    expect(first.disposedCount).toBe(0);

    cell.set(second);
    expect(first.disposedCount).toBe(1);
    expect(second.disposedCount).toBe(0);

    cell.dispose();
    cell.dispose();
    expect(cell.isDisposed()).toBe(true);
    expect(second.disposedCount).toBe(1);
  });
});
